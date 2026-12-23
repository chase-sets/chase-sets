//! A scheduled job that deletes old rows from several contexts' databases, as
//! `createRetentionSweepRunner` of platform-runtime/retention-sweep.ts does. It
//! takes the incumbent's lease and claims its schedule row, then claims each
//! sweep's own row in turn, so only one runtime runs a sweep in each interval.
use super::{
    Endpoint, Error, Session, contexts,
    job::{JobPass, Schedule, claim, complete},
    lease::held,
};
use chase_sets_platform_runtime::WorkerLeaseWork;
use std::time::Instant;
use tokio_postgres::Client;

/// The control plane's own tables, under the name its sweeps are claimed with.
pub const CONTROL: &str = "platform-control";

/// The most batches one sweep deletes in a pass
/// (`DEFAULT_RETENTION_SWEEP_MAX_BATCHES_PER_RUN`).
const BATCHES: usize = 10;

/// One table's rows a context no longer keeps. Its SQL is the context's own and
/// is written into the statement, so it is only ever a constant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sweep {
    pub name: &'static str,
    pub table: &'static str,
    /// Which rows are old. The table is `candidate` in it and in `order`.
    pub predicate: &'static str,
    pub order: &'static str,
    pub interval_ms: i32,
    pub batch: i64,
}

impl Sweep {
    /// A name and a table the incumbent accepts, and SQL that is one fragment
    /// without parameters (`assertSqlIdentifier`, `assertTrustedSqlFragment`).
    pub fn valid(&self) -> bool {
        let named = |text: &str, also: &[u8]| {
            text.starts_with(|c: char| c.is_ascii_lowercase())
                && text
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || also.contains(&b))
        };
        let fragment = |sql: &str| {
            !sql.trim().is_empty()
                && [";", "--", "/*", "$"]
                    .iter()
                    .all(|refused| !sql.contains(refused))
        };
        named(self.name, b"-")
            && named(self.table, b"_")
            && fragment(self.predicate)
            && fragment(self.order)
            && self.interval_ms > 0
            && self.batch > 0
    }

    /// The row it is claimed with (`retentionScheduledRunnerName`).
    pub fn runner(&self, context: &str) -> String {
        format!("retention.{context}.{}", self.name)
    }

    /// `executeRetentionSweepBatch`. A batch another session is deleting is
    /// left to it.
    fn statement(&self) -> String {
        let Self {
            table,
            predicate,
            order,
            ..
        } = self;
        format!(
            "WITH sweep_lock AS (SELECT pg_try_advisory_xact_lock(hashtextextended($2::text, 0)) AS acquired), \
             candidates AS (SELECT candidate.ctid FROM {table} AS candidate \
             WHERE (SELECT acquired FROM sweep_lock) AND ({predicate}) \
             ORDER BY {order} LIMIT $1 FOR UPDATE SKIP LOCKED) \
             DELETE FROM {table} AS retained USING candidates WHERE retained.ctid = candidates.ctid"
        )
    }

    fn lock(&self) -> String {
        format!("retention:{}:{}", self.table, self.name)
    }
}

/// A claimed sweep that failed. Its row stays without a completion and it runs
/// again at its next interval.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failed {
    /// `<context>.<sweep>`.
    pub item: String,
    /// The server's SQLSTATE, or none when the failure was not the server's.
    pub code: Option<String>,
}

/// What a hosted job's pass did, with the items that failed without ending it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Done {
    pub pass: JobPass,
    pub failed: Vec<Failed>,
}

impl From<JobPass> for Done {
    fn from(pass: JobPass) -> Self {
        Self {
            pass,
            failed: Vec::new(),
        }
    }
}

/// One pass over each context's sweeps in order, claimed at most once in
/// `interval_ms`. Of the pass it returns, `due` counts the sweeps it claimed,
/// `ran` those that finished and `acted` those that deleted a row.
///
/// `target` is the context the schedule names and `control` the control plane's;
/// the host must have named every other one. A context's database is opened only
/// for a sweep that is due. Each batch is one statement, which commits alone.
///
/// A failed sweep, or a context that cannot be opened, does not end the pass.
/// The pass stops claiming once it has used half its time: the sweeps left are
/// still due when the job next runs.
pub async fn run_sweeps_fenced(
    schedule: &Schedule,
    contexts: &[(&'static str, Vec<Sweep>)],
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    if !schedule.valid()
        || interval_ms < 1
        || target.role == control.role
        || !contexts
            .iter()
            .all(|(_, sweeps)| sweeps.iter().all(Sweep::valid))
    {
        return Err(Error::Identity);
    }
    let pass = held(
        &schedule.lease(),
        schedule.pass_timeout,
        Session::open(control).await?,
        owner,
        async move |lease, active, _, _| {
            let pass = Pass {
                schedule,
                target,
                control,
                claims: lease.db.client(),
                active,
            };
            match tokio::time::timeout(schedule.pass_timeout, pass.run(contexts, interval_ms)).await
            {
                Ok(result) => WorkerLeaseWork::Drained(result),
                Err(_) => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    )
    .await?;
    Ok(pass.unwrap_or(JobPass::Contended.into()))
}

struct Pass<'a> {
    schedule: &'a Schedule,
    target: Endpoint<'a>,
    control: Endpoint<'a>,
    claims: &'a Client,
    active: &'a dyn Fn() -> bool,
}

impl Pass<'_> {
    async fn run(
        &self,
        contexts: &[(&'static str, Vec<Sweep>)],
        interval_ms: i32,
    ) -> Result<Done, Error> {
        let started = Instant::now();
        if !claim(self.claims, self.schedule.name, interval_ms).await? {
            return Ok(JobPass::NotDue.into());
        }
        let (mut due, mut ran, mut acted) = (0, 0, 0);
        let mut failed = Vec::new();
        'pass: for (context, sweeps) in contexts {
            let mut session = None;
            for sweep in sweeps {
                if started.elapsed() >= self.schedule.pass_timeout / 2 {
                    break 'pass;
                }
                self.held()?;
                let runner = sweep.runner(context);
                if !claim(self.claims, &runner, sweep.interval_ms).await? {
                    continue;
                }
                due += 1;
                if session.is_none() {
                    session = Some(self.open(context).await);
                }
                let deleted = match &session {
                    Some(Ok(session)) => self.sweep(session.db.client(), sweep).await?,
                    _ => Err(None),
                };
                match deleted {
                    Ok(deleted) => {
                        complete(self.claims, &runner).await?;
                        ran += 1;
                        acted += u64::from(deleted > 0);
                    }
                    Err(code) => failed.push(Failed {
                        item: format!("{context}.{}", sweep.name),
                        code,
                    }),
                }
            }
        }
        complete(self.claims, self.schedule.name).await?;
        Ok(Done {
            pass: JobPass::Ran { due, ran, acted },
            failed,
        })
    }

    fn held(&self) -> Result<(), Error> {
        (self.active)().then_some(()).ok_or(Error::Lease)
    }

    /// A session of the context's own, apart from the one that holds the lease,
    /// whose statements are limited as the schedule says.
    async fn open(&self, context: &str) -> Result<Session, Error> {
        let session = if context == self.schedule.target {
            Session::open(self.target).await?
        } else if context == CONTROL {
            Session::open(self.control).await?
        } else {
            contexts::open(context).await?
        };
        let limit = format!("{}s", self.schedule.statement_seconds);
        session
            .db
            .client()
            .query_one(
                "SELECT set_config('statement_timeout',$1::text,false)",
                &[&limit],
            )
            .await
            .map_err(|_| Error::Session)?;
        Ok(session)
    }

    /// How many rows it deleted, or the server's code for its failure.
    async fn sweep(
        &self,
        client: &Client,
        sweep: &Sweep,
    ) -> Result<Result<u64, Option<String>>, Error> {
        let (sql, lock) = (sweep.statement(), sweep.lock());
        let mut deleted = 0;
        for _ in 0..BATCHES {
            self.held()?;
            let batch = match client.execute(&sql, &[&sweep.batch, &lock]).await {
                Ok(batch) => batch,
                Err(error) => return Ok(Err(error.code().map(|code| code.code().to_owned()))),
            };
            deleted += batch;
            if i64::try_from(batch).is_ok_and(|batch| batch < sweep.batch) {
                break;
            }
        }
        Ok(Ok(deleted))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SWEEP: Sweep = Sweep {
        name: "expired-rows",
        table: "some_rows",
        predicate: "candidate.expires_at < now() - interval '7 days'",
        order: "candidate.expires_at ASC",
        interval_ms: 60_000,
        batch: 2,
    };

    #[test]
    fn a_sweep_is_claimed_and_locked_under_the_incumbent_names() {
        assert!(SWEEP.valid());
        assert_eq!(SWEEP.runner("auth"), "retention.auth.expired-rows");
        assert_eq!(SWEEP.lock(), "retention:some_rows:expired-rows");
        assert_eq!(
            SWEEP.statement(),
            "WITH sweep_lock AS (SELECT pg_try_advisory_xact_lock(hashtextextended($2::text, 0)) AS acquired), \
             candidates AS (SELECT candidate.ctid FROM some_rows AS candidate \
             WHERE (SELECT acquired FROM sweep_lock) AND (candidate.expires_at < now() - interval '7 days') \
             ORDER BY candidate.expires_at ASC LIMIT $1 FOR UPDATE SKIP LOCKED) \
             DELETE FROM some_rows AS retained USING candidates WHERE retained.ctid = candidates.ctid"
        );
    }

    #[test]
    fn a_sweep_refuses_what_is_not_one_plain_fragment() {
        for sweep in [
            Sweep { name: "", ..SWEEP },
            Sweep {
                table: "some rows",
                ..SWEEP
            },
            Sweep {
                table: "Rows",
                ..SWEEP
            },
            Sweep {
                predicate: " ",
                ..SWEEP
            },
            Sweep {
                predicate: "true; DROP TABLE some_rows",
                ..SWEEP
            },
            Sweep {
                predicate: "candidate.id = $1",
                ..SWEEP
            },
            Sweep {
                order: "candidate.id -- first",
                ..SWEEP
            },
            Sweep {
                interval_ms: 0,
                ..SWEEP
            },
            Sweep { batch: 0, ..SWEEP },
        ] {
            assert!(!sweep.valid(), "{sweep:?}");
        }
    }
}
