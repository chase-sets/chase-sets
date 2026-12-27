//! Work a fact's handler leaves for after its transaction, as the incumbent's
//! `deferUntilBackendReleased` does: it commits in steps, or calls on other
//! contexts, so it cannot run inside the transaction that applies the fact.
use super::{Error, Handler};
use crate::Fact;

/// What one pass was asked to run after a rollback, and what came of it. Each
/// fact's work runs at most once in a pass.
#[derive(Default)]
pub(super) struct Deferred {
    asked: Option<Fact>,
    /// The last fact whose work ran.
    ran: Option<(String, Result<(), Error>)>,
}

impl Deferred {
    /// `fact`'s handler asks for its work, which an earlier attempt in this pass
    /// may have had already.
    pub fn ask(&mut self, fact: &Fact) {
        if !matches!(&self.ran, Some((id, _)) if *id == fact.id) {
            self.asked = Some(fact.clone());
        }
    }

    /// The fact whose work is to run now that it has rolled back.
    pub fn take(&mut self) -> Option<Fact> {
        self.asked.take()
    }

    /// Keeps what came of `fact`'s work for its next attempt. There is none in a
    /// pass that lost its lease or a transaction's end, which must stop.
    pub fn settle(&mut self, fact: Fact, result: Result<(), Error>) -> Result<(), Error> {
        if let Err(stop @ (Error::Lease | Error::Drain)) = result {
            return Err(stop);
        }
        self.ran = Some((fact.id, result));
        Ok(())
    }

    /// Why `fact`'s work failed, if it did: its next attempt ends with that error
    /// without calling its handler, as the incumbent rethrows it.
    pub fn failure(&self, fact: &Fact) -> Option<Error> {
        match &self.ran {
            Some((id, Err(error))) if *id == fact.id => Some(*error),
            _ => None,
        }
    }
}

impl Handler<'_> {
    /// Asks for `Projection::after_rollback` once this fact has rolled back. The
    /// handler must end with the error this returns. When that work succeeds the
    /// fact is applied once more in the same pass, and a handler that still asks
    /// then has its fact retried by a later pass.
    pub fn defer(&mut self) -> Error {
        self.deferred = true;
        Error::State
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fact(id: &str) -> Fact {
        Fact {
            id: id.into(),
            stream: "identity.account-a".into(),
            version: 1,
            position: 1,
            kind: "identity.account.closed".into(),
            payload: serde_json::Value::Null,
            recorded_at: String::new(),
            occurred_at: String::new(),
            trace_id: None,
        }
    }

    #[test]
    fn a_facts_work_runs_once_in_a_pass_and_another_facts_still_runs() {
        let mut deferred = Deferred::default();
        assert!(deferred.take().is_none());
        deferred.ask(&fact("a"));
        let asked = deferred.take().unwrap();
        assert_eq!(asked.id, "a");
        assert_eq!(deferred.settle(asked, Ok(())), Ok(()));
        assert_eq!(deferred.failure(&fact("a")), None);
        deferred.ask(&fact("a"));
        assert!(deferred.take().is_none());
        deferred.ask(&fact("b"));
        assert_eq!(deferred.take().unwrap().id, "b");
        assert!(deferred.take().is_none());
    }

    #[test]
    fn failed_work_is_its_own_facts_verdict() {
        for error in [Error::Handler, Error::Database, Error::State] {
            let mut deferred = Deferred::default();
            assert_eq!(deferred.settle(fact("a"), Err(error)), Ok(()));
            assert_eq!(deferred.failure(&fact("a")), Some(error));
            assert_eq!(deferred.failure(&fact("b")), None);
        }
    }

    #[test]
    fn a_lost_lease_or_an_unconfirmed_end_stops_the_pass() {
        for stop in [Error::Lease, Error::Drain] {
            let mut deferred = Deferred::default();
            assert_eq!(deferred.settle(fact("a"), Err(stop)), Err(stop));
            assert_eq!(deferred.failure(&fact("a")), None);
        }
    }
}
