//! Which of the host's databases answer as their bindings say. Without a schedule the host
//! starts only when all of them do. With one only the control plane must, and each other
//! database is checked for itself: one that refuses holds back the groups and jobs that use
//! it, which answer `contended` until it is found answering again.
use chase_sets_projection_runner::postgres::{Endpoint, Error};
use chase_sets_projection_schedule::{
    Cause,
    admission::{Admission, Admitted, Leases},
    postgres::{Address, Reader, why_unreachable},
};
use std::{cell::Cell, future::Future, time::Duration};
use tokio::{
    sync::watch,
    time::{Instant, sleep_until, timeout, timeout_at},
};

/// One database's sessions open within 5 s; its answer comes at once.
const CHECK_LIMIT: Duration = Duration::from_secs(6);
/// How long one that refuses is left alone, twice as long each time.
const FIRST_WAIT: Duration = Duration::from_secs(1);
const LONGEST_WAIT: Duration = Duration::from_secs(60);

pub trait Database {
    /// `Refused` when it is not the one its binding says, or does not take its login, and
    /// `Connect` when it cannot be asked now.
    fn answers(&self) -> impl Future<Output = Result<(), Cause>>;
}

impl Database for Endpoint<'_> {
    async fn answers(&self) -> Result<(), Cause> {
        match self.verify().await {
            Ok(()) => Ok(()),
            Err(Error::Session) => Err(why_unreachable(self.url).await),
            Err(_) => Err(Cause::Refused),
        }
    }
}

/// A database as the schedule reaches it, through its pool.
impl Database for Address<'_> {
    async fn answers(&self) -> Result<(), Cause> {
        // Its connection asks where it is and as whom before anything else.
        let read = Reader::new(*self).rows("SELECT 1").await;
        read.map(drop).map_err(|failure| failure.cause)
    }
}

/// Each context that refuses, and why.
pub type Refused = Vec<(&'static str, Cause)>;

/// When one that refuses is asked again, and after how long the next time.
#[derive(Clone, Copy)]
struct Again {
    cause: Cause,
    at: Instant,
    wait: Duration,
}

struct Checked<D> {
    context: &'static str,
    database: D,
    refuses: Cell<Option<Again>>,
}

pub struct Reach<D> {
    databases: Vec<Checked<D>>,
    refused: watch::Sender<Refused>,
}

/// What a check is called in the admission's line.
const ASKER: &str = "database-check";

impl<D: Database> Reach<D> {
    /// None has been checked, so each refuses until it is.
    pub fn new(databases: impl IntoIterator<Item = (&'static str, D)>) -> Self {
        let now = Instant::now();
        let databases: Vec<_> = databases
            .into_iter()
            .map(|(context, database)| Checked {
                context,
                database,
                refuses: Cell::new(Some(Again {
                    cause: Cause::Connect,
                    at: now,
                    wait: FIRST_WAIT,
                })),
            })
            .collect();
        let reach = Self {
            databases,
            refused: watch::Sender::default(),
        };
        reach.refused.send_replace(reach.refusing());
        reach
    }

    fn refusing(&self) -> Refused {
        let refuses = |d: &Checked<D>| Some((d.context, d.refuses.get()?.cause));
        self.databases.iter().filter_map(refuses).collect()
    }

    /// The contexts that refuse, now and whenever that changes.
    pub fn refused(&self) -> watch::Receiver<Refused> {
        self.refused.subscribe()
    }

    /// Whether one of these is known to refuse.
    pub fn refuses(&self, used: &[&str]) -> bool {
        self.databases
            .iter()
            .any(|d| used.contains(&d.context) && d.refuses.get().is_some())
    }

    /// Checks these one after another until `limit`, and says whether one refuses. One the
    /// time did not reach is as it was.
    pub async fn check(&self, used: &[&str], limit: Instant) -> bool {
        for database in self.databases.iter().filter(|d| used.contains(&d.context)) {
            let asked = timeout(CHECK_LIMIT, database.database.answers());
            let Ok(answers) = timeout_at(limit, asked).await else {
                break;
            };
            self.found(database, answers.unwrap_or(Err(Cause::Connect)));
        }
        self.refuses(used)
    }

    /// Every one of them, as the host starts.
    pub async fn check_all(&self, limit: Instant) {
        let all: Vec<&str> = self.databases.iter().map(|d| d.context).collect();
        self.check(&all, limit).await;
    }

    fn found(&self, database: &Checked<D>, answers: Result<(), Cause>) {
        let refuses = answers.err().map(|cause| {
            let wait = match database.refuses.get() {
                Some(again) => again.wait,
                None => FIRST_WAIT,
            };
            Again {
                cause,
                at: Instant::now() + wait,
                wait: (2 * wait).min(LONGEST_WAIT),
            }
        });
        database.refuses.set(refuses);
        let refused = self.refusing();
        self.refused.send_if_modified(|known| {
            let changed = *known != refused;
            *known = refused;
            changed
        });
    }

    /// Asks those that refuse again, each in a turn of its own: a check opens a session as
    /// a pass does. Ends once `stop` does, after the check under way, whose admission is
    /// given back.
    pub async fn recheck<L: Leases>(
        &self,
        admission: &Admission<'_, L>,
        stop: impl Future<Output = ()>,
    ) {
        let mut stop = std::pin::pin!(stop);
        let mut changes = self.refused.subscribe();
        loop {
            let due = self
                .databases
                .iter()
                .filter_map(|d| Some((d.refuses.get()?, d)))
                .min_by_key(|(again, _)| again.at);
            let Some((again, database)) = due else {
                tokio::select! {
                    () = &mut stop => return,
                    // The sender is part of this, so this is a change.
                    _ = changes.changed() => continue,
                }
            };
            tokio::select! {
                biased;
                () = &mut stop => return,
                () = sleep_until(again.at) => {}
                _ = changes.changed() => continue,
            }
            let asked = timeout(CHECK_LIMIT, database.database.answers());
            match admission.pass(ASKER, asked).await {
                Admitted::Ran(answers) => {
                    self.found(database, answers.unwrap_or(Err(Cause::Connect)))
                }
                // Another worker has its turn; that says nothing about this database, but
                // a pass may have checked it in the meantime.
                Admitted::Elsewhere | Admitted::Unread | Admitted::Stopped => {
                    let now = database.refuses.get();
                    database.refuses.set(now.map(|again| Again {
                        at: Instant::now() + FIRST_WAIT,
                        ..again
                    }))
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "reach_tests.rs"]
pub(crate) mod tests;
