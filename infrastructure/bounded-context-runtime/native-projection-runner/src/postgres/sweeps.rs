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
use std::{collections::HashMap, time::Instant};
use tokio_postgres::Client;

/// The control plane's own tables, under the name its sweeps are claimed with.
pub const CONTROL: &str = "platform-control";

/// The most batches one sweep deletes in a pass
/// (`DEFAULT_RETENTION_SWEEP_MAX_BATCHES_PER_RUN`).
const BATCHES: usize = 10;

/// When each named sweep is next due, in microseconds. One never claimed has no
/// row.
const DUE: &str = "SELECT runner_name,(extract(epoch FROM next_run_at)*1000000)::bigint \
    FROM platform_scheduled_runners WHERE runner_name=ANY($1::text[])";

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

/// The contexts and their sweeps, the longest due first and the one never run
/// before those. A pass that its time cuts short leaves the sweeps it did not
/// reach longer due than those it claimed, so no slow sweep keeps others from
/// ever running. Sweeps due at one instant keep the order they are listed in.
fn longest_due_first(
    contexts: &[(&'static str, Vec<Sweep>)],
    due: &HashMap<String, i64>,
) -> Vec<(&'static str, Vec<Sweep>)> {
    let since =
        |context: &str, sweep: &Sweep| due.get(&sweep.runner(context)).copied().unwrap_or(i64::MIN);
    let mut contexts = contexts.to_vec();
    for (context, sweeps) in &mut contexts {
        sweeps.sort_by_key(|sweep| since(context, sweep));
    }
    contexts.sort_by_key(|(context, sweeps)| {
        sweeps
            .first()
            .map_or(i64::MAX, |sweep| since(context, sweep))
    });
    contexts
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

/// What a hosted job's pass did, with the items that failed without ending it and
/// the amounts it measured, which the worker logs under their names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Done {
    pub pass: JobPass,
    pub failed: Vec<Failed>,
    /// Each `<name>Amount` and its value with two decimals, four at most.
    pub amounts: Vec<(&'static str, String)>,
}

impl From<JobPass> for Done {
    fn from(pass: JobPass) -> Self {
        Self {
            pass,
            failed: Vec::new(),
            amounts: Vec::new(),
        }
    }
}

/// One pass over each context's sweeps, the longest due first, claimed at most
/// once in `interval_ms`. Of the pass it returns, `due` counts the sweeps it claimed,
/// `ran` those that finished and `acted` those that deleted a row.
///
/// `target` is the context the schedule names and `control` the control plane's;
/// the host must have named every other one. A context's database is opened only
/// for a sweep that is due. Each batch is one statement, which commits alone.
///
/// A failed sweep, or a context that cannot be opened, does not end the pass.
/// The pass stops once it has used half its time: a sweep it is in ends after its
/// batch, as one that has deleted its most does, and the sweeps left are still
/// due, and first, when the job next runs.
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
                started: Instant::now(),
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
    started: Instant,
}

impl Pass<'_> {
    async fn run(
        &self,
        contexts: &[(&'static str, Vec<Sweep>)],
        interval_ms: i32,
    ) -> Result<Done, Error> {
        if !claim(self.claims, self.schedule.name, interval_ms).await? {
            return Ok(JobPass::NotDue.into());
        }
        let (mut due, mut ran, mut acted) = (0, 0, 0);
        let mut failed = Vec::new();
        let contexts = longest_due_first(contexts, &self.due(contexts).await?);
        'pass: for (context, sweeps) in &contexts {
            let mut session = None;
            for sweep in sweeps {
                if self.spent() {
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
            amounts: Vec::new(),
        })
    }

    async fn due(
        &self,
        contexts: &[(&'static str, Vec<Sweep>)],
    ) -> Result<HashMap<String, i64>, Error> {
        let named: Vec<_> = contexts
            .iter()
            .flat_map(|(context, sweeps)| sweeps.iter().map(move |sweep| sweep.runner(context)))
            .collect();
        let rows = self
            .claims
            .query(DUE, &[&named])
            .await
            .map_err(|_| Error::Lease)?;
        rows.iter()
            .map(|row| Ok((row.try_get(0)?, row.try_get(1)?)))
            .collect::<Result<_, tokio_postgres::Error>>()
            .map_err(|_| Error::Lease)
    }

    /// Whether the pass has used the time it starts work in.
    fn spent(&self) -> bool {
        self.started.elapsed() >= self.schedule.pass_timeout / 2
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
            if self.spent() || i64::try_from(batch).is_ok_and(|batch| batch < sweep.batch) {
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
    fn the_longest_due_sweep_is_first_and_ties_keep_their_order() {
        let named = |name| Sweep { name, ..SWEEP };
        let listed = [
            ("catalog", vec![named("slow"), named("next")]),
            ("auth", vec![named("one"), named("two")]),
            ("pricing", vec![named("new")]),
            ("orders", vec![]),
        ];
        let order = |due: &[(&str, i64)]| {
            let due = due
                .iter()
                .map(|(name, at)| ((*name).to_owned(), *at))
                .collect();
            longest_due_first(&listed, &due)
                .iter()
                .flat_map(|(context, sweeps)| {
                    sweeps.iter().map(move |s| format!("{context}.{}", s.name))
                })
                .collect::<Vec<_>>()
                .join(" ")
        };
        let same = "catalog.slow catalog.next auth.one auth.two pricing.new";
        assert_eq!(order(&[]), same);
        let mut due = vec![
            ("retention.catalog.slow", 5),
            ("retention.catalog.next", 5),
            ("retention.auth.one", 5),
            ("retention.auth.two", 5),
            ("retention.pricing.new", 5),
        ];
        assert_eq!(order(&due), same);
        // The slow sweep ended the last pass, which claimed nothing else.
        due[0].1 = 9;
        assert_eq!(
            order(&due),
            "catalog.next catalog.slow auth.one auth.two pricing.new"
        );
        // It ended the next one too, after its own context's other sweep.
        due[1].1 = 14;
        due[0].1 = 14;
        assert_eq!(
            order(&due),
            "auth.one auth.two pricing.new catalog.slow catalog.next"
        );
        // One never claimed is before them all.
        due.pop();
        assert_eq!(
            order(&due),
            "pricing.new auth.one auth.two catalog.slow catalog.next"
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
