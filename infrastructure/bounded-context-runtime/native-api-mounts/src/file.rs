//! A file as an answer: its bytes, or a first chunk and what makes the rest.
//!
//! A chunk is made when its reader has taken the one before. Between two of them nothing is held but
//! what the next one begins from: no connection, no transaction and none of the file. So however long
//! a file is and however slowly it is read, it takes one chunk of memory.

use crate::Failed;
use bytes::Bytes;
use std::{
    fmt,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

/// How long a chunk may take to make. A reader is told nothing while it waits for one.
const LONGEST: Duration = Duration::from_secs(30);

type Making = Pin<Box<dyn Future<Output = Result<(Bytes, Option<Rest>), Failed>> + Send>>;

/// What of a file is still to be made.
pub struct Rest(Box<dyn FnOnce() -> Making + Send>);

impl Rest {
    fn new<S, F, M>(from: S, make: F) -> Self
    where
        S: Send + 'static,
        F: Fn(S) -> M + Clone + Send + 'static,
        M: Future<Output = Result<(Bytes, Option<S>), Failed>> + Send + 'static,
    {
        Self(Box::new(move || {
            Box::pin(async move {
                let made = tokio::time::timeout(LONGEST, make.clone()(from)).await;
                let late = |_| Failed("a part of a file took too long".into());
                let (chunk, next) = made.map_err(late)??;
                Ok((chunk, next.map(|next| Self::new(next, make))))
            })
        }))
    }

    /// The next chunk, which may be empty, and what is left after it.
    pub async fn next(self) -> Result<(Bytes, Option<Self>), Failed> {
        (self.0)().await
    }
}

/// What a caller saves under a name, or looks at.
pub struct File {
    /// Its `Content-Type`.
    pub media: &'static str,
    /// As it stands between the quotes of `Content-Disposition`. None for one that is not to be saved,
    /// which goes out without that header.
    pub name: Option<String>,
    /// All of it when there is no `rest`.
    pub first: Bytes,
    /// What follows `first` and is there already. A file has this or a `rest`.
    pub more: Vec<Bytes>,
    pub rest: Option<Rest>,
    /// How many bytes `rest` holds from one chunk to the next.
    pub held: usize,
}

impl File {
    pub fn whole(media: &'static str, name: impl Into<String>, bytes: impl Into<Bytes>) -> Self {
        Self {
            name: Some(name.into()),
            ..Self::shown(media, bytes)
        }
    }

    /// One a page shows, such as a picture.
    pub fn shown(media: &'static str, bytes: impl Into<Bytes>) -> Self {
        Self {
            media,
            name: None,
            first: bytes.into(),
            more: Vec::new(),
            rest: None,
            held: 0,
        }
    }

    /// The same where its bytes are there in several parts, which are never put together.
    pub fn in_parts(media: &'static str, parts: impl IntoIterator<Item = Vec<u8>>) -> Self {
        let mut parts = parts.into_iter().map(Bytes::from);
        let first = parts.next().unwrap_or_default();
        Self {
            more: parts.collect(),
            ..Self::shown(media, first)
        }
    }

    /// A file made chunk by chunk. `make` answers a chunk and what the one after it begins from, or
    /// None behind the last. The first is made here, so what fails before any of the file is sent is
    /// told as any failure is. One that fails later ends the connection before the end of the file.
    pub async fn in_chunks<S, F, M>(
        media: &'static str,
        name: impl Into<String>,
        from: S,
        make: F,
    ) -> Result<Self, Failed>
    where
        S: Send + 'static,
        F: Fn(S) -> M + Clone + Send + 'static,
        M: Future<Output = Result<(Bytes, Option<S>), Failed>> + Send + 'static,
    {
        let (first, rest) = Rest::new(from, make).next().await?;
        Ok(Self {
            media,
            name: Some(name.into()),
            first,
            more: Vec::new(),
            rest,
            held: 0,
        })
    }

    /// Says that what is still to be made holds more than a few words, so that the host counts it.
    #[must_use]
    pub fn holding(self, bytes: usize) -> Self {
        Self {
            held: bytes,
            ..self
        }
    }
}

/// A file on an answer, which is sent once. Two are the same only when they are one.
#[derive(Clone)]
pub(crate) struct Attached(Arc<Mutex<Option<File>>>);

impl Attached {
    pub(crate) fn new(file: File) -> Self {
        Self(Arc::new(Mutex::new(Some(file))))
    }

    pub(crate) fn take(&self) -> Option<File> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).take()
    }
}

impl PartialEq for Attached {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl fmt::Debug for Attached {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a file")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Answer;

    async fn counting(from: u8) -> Result<(Bytes, Option<u8>), Failed> {
        match from {
            9 => Err(Failed("nine".into())),
            10 => std::future::pending().await,
            _ => Ok((vec![from].into(), (from != 3).then_some(from + 1))),
        }
    }

    #[tokio::test]
    async fn a_chunk_is_made_when_the_one_before_is_taken() {
        let file = File::in_chunks("text/plain", "a.txt", 1, counting).await;
        let file = file.unwrap();
        assert_eq!(file.first, [1][..]);
        let (second, rest) = file.rest.unwrap().next().await.unwrap();
        assert_eq!(second, [2][..]);
        let (third, rest) = rest.unwrap().next().await.unwrap();
        assert_eq!(third, [3][..]);
        assert!(rest.is_none());
        let only = File::in_chunks("text/plain", "a.txt", 3, counting).await;
        assert!(only.unwrap().rest.is_none());
    }

    #[tokio::test]
    async fn what_fails_first_is_no_file_and_what_fails_later_ends_one() {
        let failed = File::in_chunks("text/plain", "a.txt", 9, counting).await;
        assert_eq!(failed.err(), Some(Failed("nine".into())));
        let file = File::in_chunks("text/plain", "a.txt", 8, counting).await;
        let later = file.unwrap().rest.unwrap().next().await;
        assert_eq!(later.err(), Some(Failed("nine".into())));
    }

    #[tokio::test(start_paused = true)]
    async fn a_chunk_that_does_not_come_is_given_up() {
        let failed = File::in_chunks("text/plain", "a.txt", 10, counting).await;
        assert!(failed.is_err());
    }

    #[test]
    fn a_file_is_sent_once_and_is_no_other() {
        let answer = Answer::file(File::whole("text/plain", "a.txt", "a"));
        let same = answer.clone();
        assert_eq!(answer, same);
        assert_ne!(
            answer,
            Answer::file(File::whole("text/plain", "a.txt", "a"))
        );
        assert_eq!(answer.take_file().unwrap().first, "a");
        assert!(same.take_file().is_none());
        assert!(Answer::ok(1.into()).take_file().is_none());
    }
}
