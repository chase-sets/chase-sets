use crate::{
    ACCESS, ACCOUNT, Binding, Due, RECEIPT, RECEIPTS, Standing, USER, due, refers, standing,
};
use chase_sets_object_storage::Bucket;
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Audit, Handler,
        append::{Context, Decided, now},
        job::Schedule,
        steps::{Steps, run_steps_fenced},
        sweeps::Failed,
    },
    time,
};
use chase_sets_support_cleanup_locator_runner::operation::{
    CLEANUP_CLAIMED, CLEANUP_FAILED, CLEANUP_REQUIRED, DELETED_UNREFERENCED, Manifest, Operation,
    Owner,
};
use chase_sets_support_request_page_runner::postgres::place::{self, Next, Page, Place};
use serde_json::{Value, json};
use std::{num::NonZeroU32, sync::OnceLock, time::Duration};

const CONTEXT: &str = "platform-operations";

/// Deletes evidence files that no case names. Public so the host's registry reads its
/// schedule.
pub struct EvidenceCleanup;

impl EvidenceCleanup {
    pub const SCHEDULE: Schedule = Schedule {
        name: "support-evidence-operation-cleanup",
        target: CONTEXT,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// `SUPPORT_EVIDENCE_CLEANUP_MAX_OPERATIONS`
pub(crate) const MOST: i64 = 50;
/// No operation is begun later in a pass than this, so that what became of the last one is
/// recorded before the pass ends.
pub(crate) const STARTING: Duration = Duration::from_secs(15);
/// How often a transaction that must succeed is tried.
const TRIES: usize = 3;

/// The name the job's place in its list is kept under.
pub(crate) const SWEEP: &str = "evidence-cleanup";
/// `listSupportEvidenceCleanupCandidates`
pub(crate) const LISTED: &str = "SELECT operation_stream_id, support_request_id, operation_id,
            eligible_at::text AS sweep_at, operation_stream_id AS sweep_id
       FROM support_evidence_cleanup_locators
      WHERE state IN ('open', 'cleanup-pending') AND eligible_at <= $1::text::timestamptz
        AND ($3::text::timestamptz IS NULL OR (eligible_at, operation_stream_id) > ($3::text::timestamptz, $4::text))
      ORDER BY eligible_at, operation_stream_id
      LIMIT $2";
/// Whose events a stream holds: one row when they are all one account's.
const RECORDED_FOR: &str = "SELECT DISTINCT tenant_id, for_account_id FROM event_store_events
      WHERE stream_id = $1 LIMIT 2";
const ENSURE_HEAD: &str = "INSERT INTO event_store_streams (stream_id, current_version, updated_at)
      VALUES ($1, 0, now()) ON CONFLICT (stream_id) DO NOTHING";
const LOCK_HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
const TWO_IDS: &str = "SELECT gen_random_uuid()::text, gen_random_uuid()::text";

static KEPT: OnceLock<(Binding, Bucket)> = OnceLock::new();

/// Set once by the host before its first pass, and only where the binding allows deletion.
/// Returns false if it was already set.
pub fn keep(binding: Binding, bucket: Bucket) -> bool {
    KEPT.set((binding, bucket)).is_ok()
}

/// One leased pass of `support-evidence-operation-cleanup`. `Error::Session` in a host that
/// keeps no binding and bucket.
///
/// Of the pass it returns, `due` counts the operations that are listed, `ran` those that are
/// deleted or whose files rightly stay, and `acted` those deleted. `failed` names an
/// operation by its id, or `binding` when nothing more may be deleted under it: alone, and as
/// all there was to do, when nothing was listed for that reason.
pub async fn run_support_evidence_cleanup(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let (binding, bucket) = KEPT.get().ok_or(Error::Session)?;
    let cleanup = Cleanup { binding, bucket };
    run_steps_fenced(
        &EvidenceCleanup::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        async |steps: &mut Steps<'_>| cleanup.pass(steps).await,
    )
    .await
}

struct Cleanup<'a> {
    binding: &'a Binding,
    bucket: &'a Bucket,
}

struct Listed {
    place: Place,
    request: String,
    operation: String,
}

/// An operation whose files are to go, as its stream stands at `version`.
#[derive(Clone)]
struct Held {
    stream: String,
    version: i64,
    operation: Operation,
    manifest: Manifest,
}

/// Why an operation is not settled.
enum Fault {
    /// Somebody else wrote to it while it was looked at. The next pass looks again.
    Later,
    /// For a reason somebody may have to look into.
    Failed(String),
    /// For a reason that also keeps every other operation from being begun.
    Last(Failed),
    /// The pass must end.
    Ends(Error),
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        match error {
            Error::Lease | Error::Drain => Self::Ends(error),
            Error::Handler | Error::State => Self::Failed(REFUSED.into()),
            _ => Self::Failed(UNAVAILABLE.into()),
        }
    }
}

/// What a transaction found, if it could look: None when there is nothing to do.
type Found = Result<Result<Option<Held>, Fault>, Error>;

fn unreadable(code: &str) -> Found {
    Ok(Err(Fault::Failed(code.into())))
}

fn named(item: &str, code: &str) -> Failed {
    Failed {
        item: item.to_owned(),
        code: Some(code.to_owned()),
    }
}

impl Cleanup<'_> {
    async fn pass(&self, steps: &mut Steps<'_>) -> Result<Done, Error> {
        let now = now()?;
        let (mut ran, mut acted) = (0, 0);
        let mut failed = Vec::new();
        let due = match self.admit(steps).await? {
            Err(code) => {
                failed.push(named("binding", code));
                1
            }
            Ok(receipts) => {
                let listed = steps
                    .on(CONTEXT, async |handler: &mut Handler<'_>| {
                        list(handler, &now).await
                    })
                    .await?;
                let mut served = 0;
                for listed in &listed.rows {
                    if steps.elapsed() >= STARTING {
                        break;
                    }
                    served += 1;
                    match self.clean(steps, listed, receipts, &now).await {
                        Ok(deleted) => {
                            ran += 1;
                            acted += u64::from(deleted);
                        }
                        Err(Fault::Later) => {}
                        Err(Fault::Failed(code)) => failed.push(named(&listed.operation, &code)),
                        Err(Fault::Last(last)) => {
                            failed.push(last);
                            break;
                        }
                        Err(Fault::Ends(error)) => return Err(error),
                    }
                }
                let next = listed.next(served, MOST, |listed| &listed.place);
                if next != Next::Same {
                    steps
                        .on(CONTEXT, async |handler: &mut Handler<'_>| {
                            place::go_on(handler, SWEEP, &next, &now).await
                        })
                        .await?;
                }
                listed.rows.len() as u64
            }
        };
        Ok(Done {
            pass: JobPass::Ran { due, ran, acted },
            failed,
            amounts: Vec::new(),
        })
    }

    /// The version of the receipts this binding may act under, the last of which is its own,
    /// or why it may not act.
    async fn admit(&self, steps: &mut Steps<'_>) -> Result<Result<i64, &'static str>, Error> {
        for _ in 0..TRIES {
            let admitted = steps
                .on(CONTEXT, async |handler: &mut Handler<'_>| {
                    let Some(receipts) = history(handler, RECEIPTS).await? else {
                        return Ok(Err(UNADMITTED));
                    };
                    let version = version(&receipts)?;
                    Ok(match standing(self.binding, &receipts) {
                        Ok(Standing::Current) => Ok(version),
                        Ok(Standing::New) => {
                            let receipt = Decided {
                                kind: RECEIPT,
                                payload: self.binding.receipt(),
                            };
                            let context = context("tnt_identity", ACCOUNT);
                            handler
                                .append(&context, RECEIPTS, version, &[receipt])
                                .await?;
                            Ok(version + 1)
                        }
                        Ok(Standing::Superseded) => Err(STALE),
                        Err(_) => Err(UNADMITTED),
                    })
                })
                .await;
            match admitted {
                Ok(admitted) => return Ok(admitted),
                Err(error @ (Error::Lease | Error::Drain)) => return Err(error),
                // Another worker may have left a receipt since these were read.
                Err(_) => {}
            }
        }
        Ok(Err(UNADMITTED))
    }

    /// Deletes a listed operation's files if they may go. Whether it did.
    async fn clean(
        &self,
        steps: &mut Steps<'_>,
        listed: &Listed,
        receipts: i64,
        now: &str,
    ) -> Result<bool, Fault> {
        let held = steps
            .on(CONTEXT, async |handler: &mut Handler<'_>| {
                load(handler, listed, now).await
            })
            .await??;
        let Some(held) = held else { return Ok(false) };
        // Stored before the case is read, or it is not read.
        let answered = steps
            .on(CONTEXT, async |handler: &mut Handler<'_>| {
                self.answer(handler, &held.manifest.owner).await
            })
            .await;
        match answered {
            Ok(()) => {}
            Err(error @ (Error::Lease | Error::Drain)) => return Err(Fault::Ends(error)),
            Err(_) => return Err(Fault::Failed(UNANSWERED.into())),
        }
        let claimed = steps
            .on(CONTEXT, async |handler: &mut Handler<'_>| {
                self.claim(handler, &held, receipts, now).await
            })
            .await??;
        let Some(claimed) = claimed else {
            return Ok(false);
        };
        // The claim is stored: from here on no case can come to name these files.
        if !steps.active() {
            return Err(Fault::Ends(Error::Lease));
        }
        let failure = self.delete(&claimed.manifest.storage_keys()).await.err();
        settle(steps, &claimed, failure.as_ref().map(|(reason, _)| *reason)).await?;
        match failure {
            None => Ok(true),
            Some((_, code)) => Err(Fault::Failed(code)),
        }
    }

    /// `recordService`
    async fn answer(&self, handler: &mut Handler<'_>, owner: &Owner) -> Result<(), Error> {
        let ids = handler.prepare(TWO_IDS).await?;
        let ids = handler.query(&ids, &[]).await?;
        let ids = ids.first().ok_or(Error::State)?;
        let id = |at: usize| stored(ids.try_get::<_, &str>(at));
        let access = self
            .binding
            .access(&owner.tenant, [id(0)?, id(1)?], &now()?)
            .ok_or(Error::State)?;
        let access = Decided {
            kind: ACCESS,
            payload: access,
        };
        let stream = format!("support.evidence-access-{}", owner.request);
        let version = head(handler, &stream).await?;
        handler
            .append(
                &context(&owner.tenant, ACCOUNT),
                &stream,
                version,
                &[access],
            )
            .await
    }

    /// Claims an operation's files if its case names none of them. The operation, the case and
    /// the receipts are locked, so all three are as they are read here when the claim is
    /// stored.
    async fn claim(
        &self,
        handler: &mut Handler<'_>,
        held: &Held,
        receipts: i64,
        now: &str,
    ) -> Found {
        let case = format!("support.support-request-{}", held.manifest.owner.request);
        if head(handler, &held.stream).await? != held.version {
            return Ok(Err(Fault::Later));
        }
        let case_version = head(handler, &case).await?;
        if head(handler, RECEIPTS).await? != receipts {
            return Ok(Err(Fault::Last(named("binding", STALE))));
        }
        let Some(case) = history(handler, &case).await? else {
            return unreadable(CASE);
        };
        if version(&case)? != case_version {
            return unreadable(CASE);
        }
        match refers(&case, &held.manifest) {
            Ok(false) => {}
            Ok(true) => return Ok(Ok(None)),
            Err(_) => return unreadable(CASE),
        }
        let claim = self.binding.claim(&held.operation, &held.manifest, now);
        let claimed = record(handler, held, CLEANUP_CLAIMED, claim).await?;
        Ok(Ok(Some(claimed)))
    }

    /// Ok once the bucket says of every file that it is not there. Otherwise the reason that is
    /// recorded, and the code that names it here.
    async fn delete(&self, keys: &[String]) -> Result<(), (&'static str, String)> {
        let (reason, code) = match self.bucket.delete(keys).await {
            Err(fault) => ("delete-failed", format!("delete-{}", fault.code())),
            Ok(()) => match self.bucket.absent(keys).await {
                Ok(true) => return Ok(()),
                Ok(false) => ("confirm-failed", STILL_THERE.into()),
                Err(fault) => ("confirm-failed", format!("confirm-{}", fault.code())),
            },
        };
        Err((reason, code))
    }
}

/// Another binding has replaced this one.
pub(crate) const STALE: &str = "binding-receipt-stale";
/// Its receipts could not be read, or say something else of its revision.
pub(crate) const UNADMITTED: &str = "binding-unavailable";
/// What cannot be read of an operation, or of its case.
pub(crate) const OPERATION: &str = "operation-unreadable";
pub(crate) const CASE: &str = "case-unreadable";
/// That a case is about to be read could not be recorded.
pub(crate) const UNANSWERED: &str = "audit-unavailable";
/// The bucket took the deletion and still has a file.
pub(crate) const STILL_THERE: &str = "confirm-still-there";
/// What became of the files could not be recorded.
pub(crate) const NOT_RECORDED: &str = "not-recorded";
/// The database refused something of an operation, or could not say.
pub(crate) const REFUSED: &str = "record-refused";
pub(crate) const UNAVAILABLE: &str = "record-unavailable";

async fn list(handler: &Handler<'_>, now: &str) -> Result<Page<Listed>, Error> {
    let listed = handler.prepare(LISTED).await?;
    place::page(handler, SWEEP, async |after: Option<&Place>| {
        let (at, id) = after.map(|place| (&*place.at, &*place.id)).unzip();
        let rows = handler.query(&listed, &[&now, &MOST, &at, &id]).await?;
        rows.iter()
            .map(|row| {
                Ok(Listed {
                    place: Place::of(row)?,
                    request: stored(row.try_get(1))?,
                    operation: stored(row.try_get(2))?,
                })
            })
            .collect()
    })
    .await
}

/// Reads a listed operation and, if it is due only because nobody has touched it for a day,
/// records that it is abandoned.
async fn load(handler: &mut Handler<'_>, listed: &Listed, now: &str) -> Found {
    let Listed {
        request, operation, ..
    } = listed;
    let stream = format!("support.attachment-operation-{request}-{operation}");
    let Some(history) = history(handler, &stream).await? else {
        return unreadable(OPERATION);
    };
    let recorded_for = handler.prepare(RECORDED_FOR).await?;
    let recorded_for = handler.query(&recorded_for, &[&stream]).await?;
    let [recorded_for] = recorded_for.as_slice() else {
        return unreadable(OPERATION);
    };
    let owner = Owner {
        tenant: stored(recorded_for.try_get(0))?,
        account: stored(recorded_for.try_get(1))?,
        request: request.clone(),
        operation: operation.clone(),
    };
    let time::Parsed::Ms(now) = time::parse(now) else {
        return Err(Error::State);
    };
    let Due {
        operation,
        manifest,
        abandoned,
    } = match due(&history, &owner, now) {
        Ok(Some(due)) => due,
        Ok(None) => return Ok(Ok(None)),
        Err(_) => return unreadable(OPERATION),
    };
    let mut held = Held {
        stream,
        version: version(&history)?,
        operation,
        manifest,
    };
    if abandoned {
        if head(handler, &held.stream).await? != held.version {
            return Ok(Err(Fault::Later));
        }
        let reason = json!({ "reason": "abandoned" });
        held = record(handler, &held, CLEANUP_REQUIRED, reason).await?;
    }
    Ok(Ok(Some(held)))
}

/// Records what became of a claim's files, even when the lease is lost: it is done. A worker
/// that has claimed them since records that itself.
async fn settle(
    steps: &mut Steps<'_>,
    claimed: &Held,
    failure: Option<&'static str>,
) -> Result<(), Fault> {
    let attempt = claimed.operation.cleanup_attempts;
    let (kind, outcome) = match failure {
        None => (DELETED_UNREFERENCED, json!({ "attempt": attempt })),
        Some(reason) => (
            CLEANUP_FAILED,
            json!({ "attempt": attempt, "reason": reason }),
        ),
    };
    for _ in 0..TRIES {
        let recorded = steps
            .settle(CONTEXT, async |handler: &mut Handler<'_>| {
                let current = head(handler, &claimed.stream).await? == claimed.version;
                if current {
                    record(handler, claimed, kind, outcome.clone()).await?;
                }
                Ok(current)
            })
            .await;
        match recorded {
            Ok(true) => return Ok(()),
            Ok(false) => return Err(Fault::Later),
            Err(Error::Drain) => return Err(Fault::Ends(Error::Drain)),
            Err(_) => {}
        }
    }
    let operation = &claimed.manifest.owner.operation;
    Err(Fault::Last(named(operation, NOT_RECORDED)))
}

/// Appends an event the operation must accept, for its owner, and gives the operation after
/// it.
async fn record(
    handler: &mut Handler<'_>,
    of: &Held,
    kind: &'static str,
    payload: Value,
) -> Result<Held, Error> {
    let operation = of
        .operation
        .then(kind, &payload)
        .map_err(|_| Error::State)?;
    let Owner {
        tenant, account, ..
    } = &of.manifest.owner;
    let event = Decided { kind, payload };
    handler
        .append(&context(tenant, account), &of.stream, of.version, &[event])
        .await?;
    Ok(Held {
        version: of.version + 1,
        operation,
        ..of.clone()
    })
}

/// Every event of a stream. None if they cannot all be read, which no later pass changes.
async fn history(handler: &Handler<'_>, stream: &str) -> Result<Option<Vec<Fact>>, Error> {
    match handler.target_stream(stream).await {
        Err(Error::Handler) => Ok(None),
        history => history.map(Some),
    }
}

/// The version of a stream with this history, which has no gap.
fn version(history: &[Fact]) -> Result<i64, Error> {
    i64::try_from(history.len()).map_err(|_| Error::State)
}

/// Locks a stream until the transaction ends and gives its version, 0 for one without events.
async fn head(handler: &Handler<'_>, stream: &str) -> Result<i64, Error> {
    let ensure = handler.prepare(ENSURE_HEAD).await?;
    handler.execute(&ensure, &[&stream]).await?;
    let lock = handler.prepare(LOCK_HEAD).await?;
    let locked = handler.query(&lock, &[&stream]).await?;
    let locked = locked.first().ok_or(Error::State)?;
    stored(locked.try_get(0))
}

/// A column, which must hold what the incumbent stores there.
fn stored<T, E>(column: Result<T, E>) -> Result<T, Error> {
    column.map_err(|_| Error::State)
}

fn context(tenant: &str, account: &str) -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: USER.into(),
            for_account_id: account.into(),
            tenant_id: tenant.into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}
