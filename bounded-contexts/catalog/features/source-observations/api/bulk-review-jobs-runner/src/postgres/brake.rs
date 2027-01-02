//! What the lanes of one process know of how far a set's promotion is ahead of its readers.
//! `crate::wait` decides. The host reads, as search and the item pages are another context's.
use crate::wait::{self, Lag, READ_LIMIT, WAITING, Wait};
use chase_sets_projection_runner::notes;
use std::{
    fmt::Debug,
    future::Future,
    pin::Pin,
    sync::{Mutex, MutexGuard, PoisonError},
};
use tokio::time::{Instant, timeout};

/// An answer, or why there is none, in a fixed word or a server's code.
pub type Answer<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

pub trait Readers: Debug + Send + Sync {
    /// Each reader with its checkpoint, and then how far Catalog's events go, so that none is
    /// shown nearer than it is.
    fn lags(&self) -> Answer<'_, Vec<Lag>>;
    /// Whether a job of `WAITING` is queued or running.
    fn is_promotion_left(&self) -> Answer<'_, bool>;
}

/// One for all lanes of a process.
#[derive(Debug)]
pub struct Brake {
    readers: Box<dyn Readers>,
    began: Instant,
    wait: Mutex<Wait>,
    /// A lane that asks while another reads waits for that answer.
    reading: tokio::sync::Mutex<()>,
}

impl Brake {
    pub fn new(readers: Box<dyn Readers>) -> Self {
        Self {
            readers,
            began: Instant::now(),
            wait: Mutex::default(),
            reading: tokio::sync::Mutex::default(),
        }
    }

    /// A lane claimed a unit of a job of this kind.
    pub fn claimed(&self, kind: &str) {
        if WAITING.contains(&kind) {
            self.wait().claimed(self.began.elapsed());
        }
    }

    /// The kinds no lane claims a unit of now.
    pub async fn held_back(&self) -> &'static [&'static str] {
        let _one = self.reading.lock().await;
        let is_due = self.wait().is_due(self.began.elapsed());
        if is_due {
            self.read().await;
        }
        match self.wait().is_waiting() {
            true => WAITING,
            false => &[],
        }
    }

    async fn read(&self) {
        let lags = answer(self.readers.lags()).await;
        let told = lags.as_deref().map_err(String::as_str);
        let asks = self.wait().read(self.began.elapsed(), told);
        if let (true, Ok(lags)) = (asks, &lags) {
            let is_left = answer(self.readers.is_promotion_left()).await;
            self.wait().left(self.began.elapsed(), is_left.ok(), lags);
        }
        let lines = self.wait().lines();
        for wait::Line { is_warning, told } in lines {
            match is_warning {
                true => notes::warn(told),
                false => notes::info(told),
            }
        }
    }

    fn wait(&self) -> MutexGuard<'_, Wait> {
        self.wait.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

async fn answer<T>(asked: Answer<'_, T>) -> Result<T, String> {
    let late = |_| Err("timeout".into());
    timeout(READ_LIMIT, asked).await.unwrap_or_else(late)
}

#[cfg(test)]
#[path = "brake_tests.rs"]
mod tests;
