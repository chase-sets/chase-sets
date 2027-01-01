//! An answer that goes on: what is new is told as it happens, until there is no more to come.
//!
//! It is read step by step. Between two steps nothing is held but what the next one begins from: no
//! connection and no transaction. The host does all else that a stream needs: it counts the streams,
//! waits between two steps, says that the stream is alive when there is nothing to tell, looks whether
//! its caller may still read it, and ends it.

use crate::{Access, Answer, Failed};
use std::{
    fmt,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, PoisonError},
};

/// What comes after a step.
pub enum Next<S> {
    /// Nothing: the stream is over.
    End,
    /// Another step, at once.
    Now(S),
    /// Another step, after a wait: there was nothing more to tell.
    Later(S),
}

impl<S> Next<S> {
    fn map<T>(self, make: impl FnOnce(S) -> T) -> Next<T> {
        match self {
            Self::End => Next::End,
            Self::Now(from) => Next::Now(make(from)),
            Self::Later(from) => Next::Later(make(from)),
        }
    }
}

type Making = Pin<Box<dyn Future<Output = Result<(String, Next<Steps>), Failed>> + Send>>;

/// What of a stream is still to be read.
pub struct Steps(Box<dyn FnOnce() -> Making + Send>);

impl Steps {
    fn new<S, F, M>(from: S, make: F) -> Self
    where
        S: Send + 'static,
        F: Fn(S) -> M + Clone + Send + 'static,
        M: Future<Output = Result<(String, Next<S>), Failed>> + Send + 'static,
    {
        Self(Box::new(move || {
            Box::pin(async move {
                let (text, next) = make.clone()(from).await?;
                Ok((text, next.map(|from| Self::new(from, make))))
            })
        }))
    }

    /// What there is to tell now, which may be nothing, and what comes after it.
    pub async fn next(self) -> Result<(String, Next<Self>), Failed> {
        (self.0)().await
    }
}

/// What the caller of an open stream has to go on having.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Readers {
    /// What the rule of its route says.
    AsRuled,
    /// This instead, for a route whose handler refuses for itself.
    While(Access),
    /// The same session or grant, with all of these permissions.
    WithAll(Vec<&'static str>),
    /// Nothing: whoever they are now, they may read it.
    Anyone,
}

/// A stream of server-sent events, before it is counted and sent.
pub struct Feed {
    /// Whose stream it is. The streams of one key are counted together, on every host.
    pub key: String,
    pub readers: Readers,
    pub media: &'static str,
    pub cache_control: &'static str,
    /// What to answer when the key, or everybody together, has too many.
    pub full: Answer,
    /// Called when that is answered.
    pub on_full: Option<Box<dyn FnOnce() + Send>>,
    /// What to answer when they cannot be counted.
    pub uncounted: Answer,
    pub steps: Steps,
}

impl Feed {
    /// `make` answers a text and what comes after it. The text is whole events, or empty.
    pub fn new<S, F, M>(key: String, [full, uncounted]: [Answer; 2], from: S, make: F) -> Self
    where
        S: Send + 'static,
        F: Fn(S) -> M + Clone + Send + 'static,
        M: Future<Output = Result<(String, Next<S>), Failed>> + Send + 'static,
    {
        Self {
            key,
            readers: Readers::AsRuled,
            media: "text/event-stream; charset=utf-8",
            cache_control: "no-store",
            full,
            on_full: None,
            uncounted,
            steps: Steps::new(from, make),
        }
    }

    /// For a route whose handler refuses for itself.
    #[must_use]
    pub fn while_may(self, access: Access) -> Self {
        self.for_readers(Readers::While(access))
    }

    #[must_use]
    pub fn for_readers(self, readers: Readers) -> Self {
        Self { readers, ..self }
    }

    /// For a route that counts the streams it has no place for.
    #[must_use]
    pub fn when_full(self, tell: impl FnOnce() + Send + 'static) -> Self {
        Self {
            on_full: Some(Box::new(tell)),
            ..self
        }
    }

    /// With the two headers `streamSSE` of Hono sends.
    #[must_use]
    pub fn as_hono_sends(self) -> Self {
        Self {
            media: "text/event-stream",
            cache_control: "no-cache",
            ..self
        }
    }
}

/// A stream on an answer, which is sent once. Two are the same only when they are one.
#[derive(Clone)]
pub(crate) struct Attached(Arc<Mutex<Option<Feed>>>);

impl Attached {
    pub(crate) fn new(feed: Feed) -> Self {
        Self(Arc::new(Mutex::new(Some(feed))))
    }

    pub(crate) fn take(&self) -> Option<Feed> {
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
        f.write_str("a stream")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn counting(from: u8) -> Result<(String, Next<u8>), Failed> {
        Ok(match from {
            1 => ("one".into(), Next::Now(2)),
            2 => (String::new(), Next::Later(3)),
            3 => ("three".into(), Next::End),
            _ => return Err(Failed("four".into())),
        })
    }

    fn feed(from: u8) -> Feed {
        let refusals = [Answer::ok(1.into()), Answer::ok(2.into())];
        Feed::new("account:acc_1".into(), refusals, from, counting)
    }

    #[tokio::test]
    async fn a_step_says_what_comes_after_it() {
        let (text, next) = feed(1).steps.next().await.unwrap();
        assert_eq!(text, "one");
        let Next::Now(steps) = next else {
            panic!("another step comes at once")
        };
        let (text, next) = steps.next().await.unwrap();
        assert_eq!(text, "");
        let Next::Later(steps) = next else {
            panic!("another step comes later")
        };
        let (text, next) = steps.next().await.unwrap();
        assert_eq!(text, "three");
        assert!(matches!(next, Next::End));
        assert!(feed(4).steps.next().await.is_err());
    }

    #[test]
    fn a_stream_is_sent_once_and_is_no_other() {
        let answer = Answer::feed(feed(1));
        let same = answer.clone();
        assert_eq!(answer, same);
        assert_ne!(answer, Answer::feed(feed(1)));
        assert_eq!(answer.take_feed().unwrap().key, "account:acc_1");
        assert!(same.take_feed().is_none());
        assert!(Answer::ok(1.into()).take_feed().is_none());
    }
}
