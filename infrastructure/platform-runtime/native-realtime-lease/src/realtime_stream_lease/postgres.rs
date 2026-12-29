//! Platform control-pool lease binding. No connector or pool is created here.

use std::borrow::Cow;

use super::{Command, CounterRow, LeaseSession, Reply, lifecycle::ControlPool};

#[derive(Debug, Eq, PartialEq)]
pub enum Parameter<'a> {
    Text(Cow<'a, str>),
    TextArray([&'a str; 2]),
}

fn parameters<'a>(command: &Command<'a>) -> Vec<Parameter<'a>> {
    use Parameter::{Text, TextArray};
    let text = |value| Text(Cow::Borrowed(value));
    let ttl = |value: std::num::NonZeroU32| Text(Cow::Owned(value.to_string()));
    match *command {
        Command::Begin | Command::CleanupExpired | Command::Commit | Command::Rollback => vec![],
        Command::LockCounters(keys)
        | Command::CountLeases(keys)
        | Command::StoreCounters(keys)
        | Command::DecrementCounters(keys) => vec![TextArray(keys)],
        Command::InsertLease {
            lease_id,
            connection_key,
            ttl_ms,
        } => {
            vec![text(lease_id), text(connection_key), ttl(ttl_ms)]
        }
        Command::Renew { lease_id, ttl_ms } => vec![text(lease_id), ttl(ttl_ms)],
        Command::Release(lease_id) => vec![text(lease_id)],
    }
}

/// The actual PostgreSQL ReadyForQuery status. Unknown includes an unfinished
/// exchange and a connection with no authoritative status.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Ready {
    Idle,
    Transaction,
    FailedTransaction,
    Unknown,
}

pub struct Completion {
    /// The actual server CommandComplete tag, not the name of the request.
    pub tag: String,
    pub counters: Vec<CounterRow>,
}

/// A single physical connection from the Platform control pool. Preserve the
/// server's ReadyForQuery after errors too, and never recycle an undrained handle.
pub trait Connection: Send {
    type Error: Send;

    fn ready(&self) -> Ready;

    /// Execute only the supplied command and its exact parameters. Decode rows
    /// only for CountLeases. Do not synthesize a tag or status from success.
    fn exchange(
        &mut self,
        command: &Command<'_>,
        parameters: &[Parameter<'_>],
    ) -> impl Future<Output = Result<Completion, Self::Error>> + Send;
}

pub trait Pool: Send {
    type Connection: Connection;

    fn checkout(
        &mut self,
    ) -> impl Future<Output = Result<Self::Connection, <Self::Connection as Connection>::Error>> + Send;
}

pub struct LeasePool<P>(pub P);

impl<P: Pool> ControlPool for LeasePool<P> {
    type Session = Session<P::Connection>;

    async fn checkout(&mut self) -> Result<Self::Session, <P::Connection as Connection>::Error> {
        self.0.checkout().await.map(Session)
    }
}

pub struct Session<C>(C);

impl<C: Connection> LeaseSession for Session<C> {
    type Error = C::Error;

    fn drained(&self) -> bool {
        self.0.ready() == Ready::Idle
    }

    async fn execute(&mut self, command: Command<'_>) -> Result<Reply, Self::Error> {
        use Ready::{FailedTransaction, Idle, Transaction};
        let ready = self.0.ready();
        let expected = match command {
            Command::Begin if ready == Idle => Transaction,
            Command::Commit if ready == Transaction => Idle,
            Command::Rollback if matches!(ready, Transaction | FailedTransaction) => Idle,
            Command::Renew { .. } | Command::Release(_) | Command::DecrementCounters(_)
                if ready == Idle =>
            {
                Idle
            }
            Command::LockCounters(_)
            | Command::CleanupExpired
            | Command::CountLeases(_)
            | Command::InsertLease { .. }
            | Command::StoreCounters(_)
                if ready == Transaction =>
            {
                Transaction
            }
            _ => return Ok(Reply::Unexpected),
        };
        let binds = parameters(&command);
        let completion = self.0.exchange(&command, &binds).await?;
        if self.0.ready() != expected {
            return Ok(Reply::Unexpected);
        }
        Ok(reply(command, completion))
    }
}

fn count(tag: &str, prefix: &str) -> Option<u64> {
    let digits = tag.strip_prefix(prefix)?;
    if !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn reply(command: Command<'_>, Completion { tag, counters }: Completion) -> Reply {
    if let Command::CountLeases(_) = command {
        return match count(&tag, "SELECT ") {
            Some(n) if usize::try_from(n) == Ok(counters.len()) => Reply::Counters(counters),
            _ => Reply::Unexpected,
        };
    }
    if !counters.is_empty() {
        return Reply::Unexpected;
    }
    let done = match command {
        Command::Begin => tag == "BEGIN",
        Command::Commit => tag == "COMMIT",
        Command::Rollback => tag == "ROLLBACK",
        // Its own two rows, and one for each account with an expired lease.
        Command::LockCounters(_) => count(&tag, "INSERT 0 ").is_some_and(|rows| rows >= 2),
        Command::StoreCounters(_) => count(&tag, "UPDATE ").is_some_and(|rows| rows >= 2),
        Command::CleanupExpired => count(&tag, "DELETE ").is_some(),
        Command::InsertLease { .. } => tag == "INSERT 0 1",
        Command::DecrementCounters(_) => count(&tag, "UPDATE ").is_some_and(|rows| rows <= 2),
        Command::Release(_) | Command::Renew { .. } => {
            let verb = if matches!(command, Command::Release(_)) {
                "DELETE "
            } else {
                "UPDATE "
            };
            return match count(&tag, verb) {
                Some(n @ 0..=1) => Reply::Affected(n),
                _ => Reply::Unexpected,
            };
        }
        Command::CountLeases(_) => unreachable!(),
    };
    if done { Reply::Done } else { Reply::Unexpected }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        num::NonZeroU32,
        pin::pin,
        task::{Context, Poll, Waker},
    };

    #[test]
    fn binds_the_incumbent_positional_text_and_array_types() {
        use Parameter::{Text, TextArray};
        let keys = ["global", "connection:fixture"];
        let ttl_ms = NonZeroU32::new(30_000).unwrap();
        let text = |value| Text(Cow::Borrowed(value));
        for op in [
            Command::Begin,
            Command::CleanupExpired,
            Command::Commit,
            Command::Rollback,
        ] {
            assert!(parameters(&op).is_empty());
        }
        for op in [
            Command::LockCounters(keys),
            Command::CountLeases(keys),
            Command::StoreCounters(keys),
            Command::DecrementCounters(keys),
        ] {
            assert_eq!(parameters(&op), [TextArray(keys)]);
        }
        assert_eq!(
            parameters(&Command::InsertLease {
                lease_id: "lease",
                connection_key: "fixture",
                ttl_ms
            }),
            [text("lease"), text("fixture"), text("30000")],
        );
        assert_eq!(
            parameters(&Command::Renew {
                lease_id: "lease",
                ttl_ms
            }),
            [text("lease"), text("30000")],
        );
        assert_eq!(parameters(&Command::Release("lease")), [text("lease")]);
    }

    struct Wire {
        state: Ready,
        next: Ready,
        tag: &'static str,
        calls: u8,
    }

    impl Connection for Wire {
        type Error = ();

        fn ready(&self) -> Ready {
            self.state
        }

        async fn exchange(
            &mut self,
            _: &Command<'_>,
            _: &[Parameter<'_>],
        ) -> Result<Completion, ()> {
            self.calls += 1;
            self.state = self.next;
            Ok(Completion {
                tag: self.tag.into(),
                counters: vec![],
            })
        }
    }

    fn once<T>(future: impl Future<Output = T>) -> T {
        match pin!(future)
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("fixture must complete in one poll"),
        }
    }

    #[test]
    fn checks_both_the_command_tag_and_postgres_ready_state() {
        for (tag, next, expected) in [
            ("COMMIT", Ready::Idle, Reply::Done),
            ("ROLLBACK", Ready::Idle, Reply::Unexpected),
            ("COMMIT", Ready::Unknown, Reply::Unexpected),
            ("COMMIT", Ready::Transaction, Reply::Unexpected),
        ] {
            let mut session = Session(Wire {
                state: Ready::Transaction,
                next,
                tag,
                calls: 0,
            });
            assert_eq!(once(session.execute(Command::Commit)), Ok(expected));
            assert_eq!(session.drained(), next == Ready::Idle);
            assert_eq!(session.0.calls, 1);
        }
    }

    #[test]
    fn permits_rollback_of_a_failed_transaction_but_no_other_exchange() {
        let mut session = Session(Wire {
            state: Ready::FailedTransaction,
            next: Ready::Idle,
            tag: "ROLLBACK",
            calls: 0,
        });
        assert_eq!(
            once(session.execute(Command::Commit)),
            Ok(Reply::Unexpected)
        );
        assert_eq!(
            once(session.execute(Command::Release("lease"))),
            Ok(Reply::Unexpected)
        );
        assert_eq!(session.0.calls, 0);
        assert_eq!(once(session.execute(Command::Rollback)), Ok(Reply::Done));
        assert_eq!(session.0.calls, 1);
        assert!(session.drained());
    }

    #[test]
    fn a_release_says_whether_it_deleted_and_an_acquire_writes_at_least_its_own_counters() {
        let keys = ["global", "connection:fixture"];
        for (command, tag, expected) in [
            (Command::Release("lease"), "DELETE 1", Reply::Affected(1)),
            (Command::Release("lease"), "DELETE 0", Reply::Affected(0)),
            (Command::Release("lease"), "DELETE 2", Reply::Unexpected),
            (Command::Release("lease"), "UPDATE 2", Reply::Unexpected),
            (Command::LockCounters(keys), "INSERT 0 3", Reply::Done),
            (Command::LockCounters(keys), "INSERT 0 1", Reply::Unexpected),
            (Command::StoreCounters(keys), "UPDATE 2", Reply::Done),
            (Command::StoreCounters(keys), "UPDATE 1", Reply::Unexpected),
            (Command::CleanupExpired, "DELETE 0", Reply::Done),
            (Command::CleanupExpired, "UPDATE 7", Reply::Unexpected),
            (Command::DecrementCounters(keys), "UPDATE 2", Reply::Done),
            (
                Command::DecrementCounters(keys),
                "UPDATE 3",
                Reply::Unexpected,
            ),
        ] {
            let completion = Completion {
                tag: tag.into(),
                counters: vec![],
            };
            assert_eq!(reply(command, completion), expected, "{tag}");
        }
    }

    #[test]
    fn rejects_unexpected_renewal_counts_and_missing_counter_rows() {
        let op = || Command::Renew {
            lease_id: "lease",
            ttl_ms: NonZeroU32::new(1).unwrap(),
        };
        let completion = |tag: &str| Completion {
            tag: tag.into(),
            counters: vec![],
        };
        assert_eq!(reply(op(), completion("UPDATE 0")), Reply::Affected(0));
        assert_eq!(reply(op(), completion("UPDATE 1")), Reply::Affected(1));
        for tag in ["UPDATE 2", "UPDATE +1", "UPDATE 1 trailing", "INSERT 0 1"] {
            assert_eq!(reply(op(), completion(tag)), Reply::Unexpected);
        }
        assert_eq!(
            reply(
                Command::CountLeases(["global", "connection:fixture"]),
                completion("SELECT 2")
            ),
            Reply::Unexpected,
        );
    }
}
