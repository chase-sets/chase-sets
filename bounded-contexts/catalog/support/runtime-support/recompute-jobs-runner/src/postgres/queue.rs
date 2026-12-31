//! What the three queues of `catalog.display-identity-recompute` have in common: a target is
//! claimed, worked in one transaction and then closed, put back or left for a later retry.
use super::{CATALOG, Error, Handler, column, rows};
use chase_sets_projection_runner::postgres::steps::Steps;
use tokio_postgres::types::ToSql;

/// A queue's own statements. `$1` is the target and `$2` when it was claimed.
#[derive(Clone, Copy)]
pub(crate) struct Queue {
    /// Before the target's id.
    pub(crate) stream: &'static str,
    /// Locks the claim, for work that closes it in the same transaction.
    pub(crate) hold: &'static str,
    pub(crate) complete: &'static str,
    pub(crate) postpone: &'static str,
    pub(crate) fail: &'static str,
}

/// `[hold, fail]` of a queue's table.
macro_rules! common {
    ($table:literal, $id:literal) => {
        [
            concat!(
                "SELECT 1 FROM ",
                $table,
                " WHERE ",
                $id,
                " = $1 AND status = 'running' AND updated_at = $2::text::timestamptz FOR UPDATE"
            ),
            concat!(
                "UPDATE ",
                $table,
                "
     SET status = 'pending',
       last_error = $3,
       available_at = now() + interval '1 minute' * power(2, LEAST(attempts - 1, 8)),
       updated_at = now()
     WHERE ",
                $id,
                " = $1 AND status = 'running' AND updated_at = $2::text::timestamptz"
            ),
        ]
    };
}
pub(crate) use common;

pub(super) const VERSION: &str = "SELECT COALESCE(MAX(stream_version), 0)::bigint AS version FROM event_store_events WHERE stream_id = $1";

/// One target that this pass claimed.
pub(crate) struct Claim {
    pub(crate) id: String,
    /// As the database wrote it: later statements must present it.
    pub(crate) at: String,
    /// The error it is retried after.
    pub(crate) error: Option<String>,
    pub(crate) postponements: i32,
}

/// How the work on a target went, in the transaction that did it.
pub(crate) enum Worked {
    /// There is nothing to publish about it.
    Missing,
    Unchanged,
    Published,
    /// Why it is put back for a minute.
    Behind(&'static str),
    Refused(String),
    /// Somebody else has it, so nothing was written.
    Lost,
}

/// What a batch did.
#[derive(Default)]
pub(crate) struct Batch {
    pub(crate) selected: u64,
    /// Closed, the missing ones too.
    pub(crate) closed: u64,
    pub(crate) published: u64,
    /// Those that failed otherwise than they did before.
    pub(crate) failed: Vec<String>,
}

const MOVED: &str = "its stream changed while it was worked out.";
/// `MAX_POSTPONEMENTS`.
const POSTPONEMENTS: i32 = 15;

impl Queue {
    pub(crate) async fn holds(&self, handler: &Handler<'_>, claim: &Claim) -> Result<bool, Error> {
        let held = rows(handler, self.hold, &[&claim.id, &claim.at]).await?;
        Ok(!held.is_empty())
    }

    pub(crate) async fn complete(&self, handler: &Handler<'_>, claim: &Claim) -> Result<(), Error> {
        execute(handler, self.complete, &[&claim.id, &claim.at]).await
    }

    /// Puts a target back that somebody else changed, but not without end. Why it then
    /// failed instead.
    async fn put_back(
        &self,
        handler: &Handler<'_>,
        claim: &Claim,
        cause: &str,
    ) -> Result<Option<String>, Error> {
        if claim.postponements >= POSTPONEMENTS {
            let why = format!("Postponed too many times: {cause}");
            return self.fail(handler, claim, why).await.map(Some);
        }
        execute(handler, self.postpone, &[&claim.id, &claim.at]).await?;
        Ok(None)
    }

    async fn fail(
        &self,
        handler: &Handler<'_>,
        claim: &Claim,
        why: String,
    ) -> Result<String, Error> {
        execute(handler, self.fail, &[&claim.id, &claim.at, &why]).await?;
        Ok(why)
    }

    /// Records in `batch` how the work on `claim` went. `version` is the one its stream had
    /// when it was read, if it came so far.
    pub(crate) async fn end(
        &self,
        steps: &mut Steps<'_>,
        batch: &mut Batch,
        claim: &Claim,
        worked: Result<Worked, Error>,
        version: Option<i64>,
    ) -> Result<(), Error> {
        batch.selected += 1;
        let failure = match worked {
            Ok(Worked::Lost) => None,
            Ok(worked @ (Worked::Missing | Worked::Unchanged | Worked::Published)) => {
                batch.closed += 1;
                batch.published += u64::from(matches!(worked, Worked::Published));
                None
            }
            Ok(Worked::Behind(cause)) => {
                let back =
                    async |handler: &mut Handler<'_>| self.put_back(handler, claim, cause).await;
                steps.on(CATALOG, back).await?
            }
            Ok(Worked::Refused(why)) => {
                let fail = async |handler: &mut Handler<'_>| self.fail(handler, claim, why).await;
                Some(steps.on(CATALOG, fail).await?)
            }
            Err(error @ (Error::Lease | Error::Drain | Error::Overrun)) => return Err(error),
            Err(error) => {
                let stream = format!("{}{}", self.stream, claim.id);
                let ended = async |handler: &mut Handler<'_>| {
                    // An append that another came before is not the target's failure.
                    let now = rows(handler, VERSION, &[&stream]).await?;
                    let now: i64 = column(now.first().ok_or(Error::State)?, "version")?;
                    if error == Error::Database && version.is_some_and(|read| read != now) {
                        return self.put_back(handler, claim, MOVED).await;
                    }
                    let why = words(claim, &error);
                    self.fail(handler, claim, why).await.map(Some)
                };
                steps.on(CATALOG, ended).await?
            }
        };
        if failure.is_some_and(|why| claim.error.as_ref() != Some(&why)) {
            batch.failed.push(claim.id.clone());
        }
        Ok(())
    }
}

fn words(claim: &Claim, error: &Error) -> String {
    match error {
        Error::Source => format!(
            "Catalog Item source projection is behind admin pages for: {}.",
            claim.id
        ),
        Error::Database => "The database refused its new state.".into(),
        _ => "Its row or a record it names cannot be read.".into(),
    }
}

pub(crate) async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<(), Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, params).await.map(drop)
}
