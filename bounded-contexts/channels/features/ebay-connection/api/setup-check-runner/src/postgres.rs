use crate::{
    check::{ATTEMPTS, Check, Found, POLICY, REASON, RULES},
    material::{KINDS, Locations, location_path, says_absent},
    problems::{LOCATION, Problem, Reason, find, recorded},
};
use chase_sets_channels_connection_health_runner::postgres::{Health, Seen, policy_readable};
use chase_sets_channels_ebay::{
    ANSWER, Custody, Ebay, Environment, PROVIDER, Reply, Status,
    postgres::{CHANNELS, Grant, grant},
    read_connection,
};
use chase_sets_channels_ebay_setup_runner::{Selection, connection_stream, selection_stream};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Handler,
        append::{Context, Decided},
        job::Schedule,
        steps::{Completion, Fault, Steps, run_steps_fenced},
        sweeps::Failed,
    },
    time,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    num::NonZeroU32,
    sync::{Mutex, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{Instant, timeout_at};
use zeroize::Zeroizing;

/// How long all of a reading may take, and how many requests, as the incumbent allows it.
pub(crate) const READING: Duration = Duration::from_secs(10);
pub(crate) const REQUESTS: u32 = 50;
/// The most bytes a list may take.
pub(crate) const LIST: usize = 1_048_576;
/// How long an attempt is its worker's alone, in milliseconds.
pub(crate) const HELD: i64 = 60_000;
/// How long after a check the next follows when someone asked for it meanwhile, in
/// milliseconds.
pub(crate) const SOON: i64 = 60_000;
/// How many Connections whose check is due are read at a time, and how many a pass tries to
/// claim.
pub(crate) const AT_ONCE: usize = 10;
pub(crate) const TRIED: usize = 50;
/// None but the first is tried once the pass is this old, so that a check has the time it
/// may take. The next pass goes on behind the last that was.
pub(crate) const TRYING: Duration = Duration::from_secs(10);

/// Public so the host's registry reads its schedule.
pub struct SetupCheck;

impl SetupCheck {
    pub const SCHEDULE: Schedule = Schedule {
        name: "channels.ebay-seller-setup-reconciliation",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
}

/// A Connection whose check is due, and since when, as the database writes it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Due {
    connection: String,
    account: String,
    since: String,
}

/// Behind which Connection the next pass begins, where the last could claim none of those it
/// tried. A worker that starts begins with the one that has waited longest.
static PLACE: Mutex<Option<Due>> = Mutex::new(None);

/// Sets it, and tells what it was.
fn go_on_after(next: Option<Due>) -> Option<Due> {
    std::mem::replace(
        &mut *PLACE.lock().unwrap_or_else(PoisonError::into_inner),
        next,
    )
}

/// Connections of this environment whose check is due, longest waiting first.
pub(crate) const DUE: &str = "SELECT cycle.connection_id,cycle.account_id,COALESCE(cycle.lease_until,cycle.due_at)::text AS since
          FROM channels_ebay_setup_cycles cycle
          JOIN channels_ebay_seller_bindings binding
            ON binding.current_connection_id=cycle.connection_id AND binding.account_id=cycle.account_id
          WHERE binding.environment=$1 AND NOT cycle.retired AND cycle.due_at IS NOT NULL
            AND COALESCE(cycle.lease_until,cycle.due_at)<=$2::text::timestamptz
            AND ($4::text::timestamptz IS NULL
              OR (COALESCE(cycle.lease_until,cycle.due_at),cycle.connection_id)>($4::text::timestamptz,$5::text))
          ORDER BY COALESCE(cycle.lease_until,cycle.due_at),cycle.connection_id LIMIT $3";
/// Locks a stream and reads its version.
pub(crate) const LOCK_STREAM: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id=$1 FOR UPDATE";
/// Without a lock: a seller's choice locks its own stream before the Connection's.
pub(crate) const VERSION: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id=$1";
pub(crate) const OPENED_FOR: &str = "SELECT tenant_id,for_account_id FROM event_store_events WHERE stream_id=$1 AND stream_version=1";
pub(crate) const LOCK_POLICY: &str = "LOCK TABLE platform_policy_documents IN SHARE MODE";
pub(crate) const REVISION: &str =
    "SELECT stream_version::text FROM platform_policy_documents WHERE document_id=$1";
pub(crate) const CYCLE: &str = "SELECT schedule_generation,policy_revision,attempt,lease_id IS NOT NULL
           FROM channels_ebay_setup_cycles WHERE connection_id=$1 AND account_id=$2 AND setup_generation=$3
             AND NOT retired AND due_at IS NOT NULL FOR UPDATE";
/// What eBay last said stays: only a new answer decides that a problem is over.
pub(crate) const REVISE: &str = "UPDATE channels_ebay_setup_cycles SET policy_revision=$3,schedule_generation=schedule_generation+1
              WHERE connection_id=$1 AND setup_generation=$2";
/// Its row is locked, so the incumbent's comparison with what it read is moot. A check due as
/// a claim ends was asked for while that one ran, and stays so.
pub(crate) const CLAIM: &str = "UPDATE channels_ebay_setup_cycles SET attempt=$3,lease_id=gen_random_uuid(),lease_until=$4::text::timestamptz,
              due_at=CASE WHEN due_at=lease_until THEN $4::text::timestamptz ELSE due_at END
            WHERE connection_id=$1 AND setup_generation=$2
              AND NOT retired AND COALESCE(lease_until,due_at)<=$5::text::timestamptz RETURNING lease_id::text";
/// A claim's own row, for as long as it lasts by the clocks of both this process and the
/// database. Its id is of this one claim, and another policy moves its generation on.
pub(crate) const STANDS: &str = "SELECT 1 FROM channels_ebay_setup_cycles
          WHERE connection_id=$1 AND setup_generation=$2 AND schedule_generation=$3 AND lease_id=$4::text::uuid AND NOT retired
            AND lease_until>GREATEST($5::text::timestamptz,clock_timestamp())";
pub(crate) const SELECTION: &str =
    "SELECT selection FROM channels_ebay_seller_setup WHERE connection_id=$1 AND account_id=$2";
/// What the last check that got a full answer found wrong with a choice.
pub(crate) const PROBLEMS: &str = "SELECT eligibility FROM channels_ebay_setup_cycles
      WHERE connection_id=$1 AND account_id=$2 AND setup_generation=$3 AND NOT retired AND eligibility IS NOT NULL";
/// Makes the check of a choice due now, but never sooner than a minute after the last. One that runs may
/// have read eBay before, so a due time at the end of its claim asks for another after it.
pub(crate) const AGAIN: &str = "UPDATE channels_ebay_setup_cycles
      SET due_at=COALESCE(lease_until,
        LEAST(due_at,GREATEST($4::text::timestamptz,(eligibility->>'observedAt')::timestamptz+interval '1 minute')))
      WHERE connection_id=$1 AND account_id=$2 AND setup_generation=$3 AND NOT retired AND due_at IS NOT NULL
        AND eligibility IS NOT NULL RETURNING connection_id";
pub(crate) const SETTLE: &str = "UPDATE channels_ebay_setup_cycles SET attempt=$6,schedule_generation=$7,
          due_at=CASE WHEN due_at=lease_until THEN LEAST($8::text::timestamptz,$10::text::timestamptz) ELSE $8::text::timestamptz END,
          lease_id=NULL,lease_until=NULL,eligibility=$9::text::jsonb
          WHERE connection_id=$1 AND setup_generation=$2 AND schedule_generation=$3 AND lease_id=$4::text::uuid AND NOT retired
            AND lease_until>GREATEST($5::text::timestamptz,clock_timestamp())";

/// One leased pass of `channels.ebay-seller-setup-reconciliation`, which checks the seller
/// who has waited longest. The host names the eBay application and keyring
/// (`chase_sets_channels_ebay::keep`) before the first. Without an application there is
/// nothing to do, as in the incumbent.
///
/// Of the pass it returns, `due` counts the Connections it tried, `ran` the check that was
/// recorded and `acted` the one eBay had an answer to. `failed` names each Connection whose
/// check could not be claimed.
pub async fn run_setup_check(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let custody = chase_sets_channels_ebay::kept().ok_or(Error::Session)?;
    let Some(ebay) = &custody.ebay else {
        return Ok(JobPass::NotDue.into());
    };
    let check = async |steps: &mut Steps<'_>| {
        let Swept {
            tried,
            failed,
            taken,
        } = sweep(steps, ebay.environment()).await?;
        let ran = |ran: bool, acted: bool| Done {
            pass: JobPass::Ran {
                due: tried,
                ran: ran.into(),
                acted: acted.into(),
            },
            failed,
            amounts: Vec::new(),
        };
        let Some((target, claim)) = taken else {
            let done = ran(false, false);
            if !done.failed.is_empty() {
                steps.complete_as(Completion::Skip);
            }
            return Ok(done);
        };
        let compared = if claim.lapsed {
            Err(Stop::Unknown)
        } else {
            Reading {
                steps,
                custody,
                ebay,
                target: &target,
                claim: &claim,
                left: REQUESTS,
                until: Instant::now() + READING,
            }
            .compare()
            .await
        };
        let found = match compared {
            Ok(problems) => Some(problems),
            Err(Stop::Unknown) => None,
            Err(Stop::Overtaken) => return Ok(ran(false, false)),
            Err(Stop::Failed(error)) => return Err(error),
        };
        let known = found.is_some();
        // The claim is what keeps this from another worker's, not the job's lease.
        let recorded = steps
            .settle(CHANNELS, async |handler: &mut Handler<'_>| {
                record(handler, &target, &claim, found).await
            })
            .await?;
        Ok(ran(recorded, recorded && known))
    };
    run_steps_fenced(
        &SetupCheck::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        check,
    )
    .await
}

/// What came of looking for a check to make.
struct Swept {
    tried: u64,
    failed: Vec<Failed>,
    taken: Option<(Due, Claim)>,
}

/// Claims the check of the Connection that has waited longest. However many cannot be
/// claimed, they do not keep a later one from its check.
async fn sweep(steps: &mut Steps<'_>, environment: Environment) -> Result<Swept, Error> {
    let at = iso(clock()?)?;
    let mut swept = Swept {
        tried: 0,
        failed: Vec::new(),
        taken: None,
    };
    let mut after = go_on_after(None);
    for _ in 0..TRIED / AT_ONCE {
        let waiting = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                due(handler, environment, &at, after.as_ref()).await
            })
            .await?;
        let whole = waiting.len() == AT_ONCE;
        for one in waiting {
            if swept.tried > 0 && steps.elapsed() >= TRYING {
                go_on_after(after);
                return Ok(swept);
            }
            swept.tried += 1;
            let taken = steps
                .on(CHANNELS, async |handler: &mut Handler<'_>| {
                    take(handler, &one).await
                })
                .await;
            match taken.map_err(Fault::from) {
                Ok(None) => {}
                Ok(Some(claim)) => {
                    swept.taken = Some((one, claim));
                    return Ok(swept);
                }
                Err(Fault::Ends(error)) => return Err(error),
                Err(Fault::Failed(code)) => swept.failed.push(Failed {
                    item: one.connection.clone(),
                    code: Some(code),
                }),
            }
            after = Some(one);
        }
        if !whole {
            return Ok(swept);
        }
    }
    go_on_after(after);
    Ok(swept)
}

async fn due(
    handler: &Handler<'_>,
    environment: Environment,
    at: &str,
    after: Option<&Due>,
) -> Result<Vec<Due>, Error> {
    let since = after.map(|after| after.since.as_str());
    let connection = after.map(|after| after.connection.as_str());
    let most = i64::try_from(AT_ONCE).map_err(|_| Error::State)?;
    let rows = handler
        .rows(
            DUE,
            &[&environment.as_str(), &at, &most, &since, &connection],
        )
        .await?;
    let mut read = Vec::with_capacity(rows.len());
    for row in &rows {
        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
        read.push(Due {
            connection: text(0)?,
            account: text(1)?,
            since: text(2)?,
        });
    }
    Ok(read)
}

/// What a seller chose for a Connection that has not ended.
pub struct Setup {
    /// Which of the seller's choices it is.
    pub generation: i64,
    /// How many events the Connection's stream holds.
    pub version: i64,
    pub paused: bool,
    context: Context,
}

/// The seller's setup as it is now, whose Connection stays locked (`lockCurrentSetup`).
/// None for a Connection that has ended or is not the account's own, and for one whose
/// seller has not chosen.
pub async fn setup(handler: &Handler<'_>, account: &str, id: &str) -> Result<Option<Setup>, Error> {
    let stream = connection_stream(id);
    let version = version(handler, LOCK_STREAM, &stream).await?;
    let history = handler.target_stream(&stream).await?;
    if history.is_empty() {
        return Ok(None);
    }
    let connection = read_connection(&history, id).ok_or(Error::Handler)?;
    let opened = handler.rows(OPENED_FOR, &[&stream]).await?;
    let opened = opened.first().ok_or(Error::State)?;
    let text = |at: usize| opened.try_get::<_, String>(at).map_err(|_| Error::State);
    let audit = Audit {
        performed_by_user_id: "usr_system".into(),
        tenant_id: text(0)?,
        for_account_id: text(1)?,
    };
    if connection.provider != PROVIDER
        || !matches!(connection.status, Status::Active | Status::Paused)
        || connection.account != account
        || connection.account != audit.for_account_id
    {
        return Ok(None);
    }
    let generation = self::version(handler, VERSION, &selection_stream(id)).await?;
    Ok((generation > 0).then_some(Setup {
        generation,
        version,
        paused: connection.status == Status::Paused,
        context: Context {
            audit,
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        },
    }))
}

/// What the seller chose, as it stands beside their Connection (`readSetupSelection`).
pub async fn selection(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
) -> Result<Option<Selection>, Error> {
    let selection = stored(handler, account, connection).await?;
    Ok(selection.and_then(|selection| Selection::read(&selection)))
}

/// The same as it is stored, for who has to tell none from one that cannot be read.
pub async fn stored(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
) -> Result<Option<Value>, Error> {
    let rows = handler.rows(SELECTION, &[&connection, &account]).await?;
    let selection = rows.first().map(|row| row.try_get(0));
    selection.transpose().map_err(|_| Error::State)
}

/// Has this choice of the seller's checked once more, because eBay no longer shows a problem that was
/// recorded (`checkSetupAgain`). Whether a check is on its way.
pub async fn check_again(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
    generation: i64,
    at: &str,
) -> Result<bool, Error> {
    let asked = handler
        .rows(AGAIN, &[&connection, &account, &generation, &at])
        .await?;
    Ok(asked.len() == 1)
}

/// What the last check that eBay answered in full found wrong with this choice of the
/// seller's (`readSetupProblems`). Nothing for one that was not checked yet. None where what
/// was recorded cannot be read.
pub async fn problems(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
    generation: i64,
) -> Result<Option<Vec<Problem>>, Error> {
    let rows = handler
        .rows(PROBLEMS, &[&connection, &account, &generation])
        .await?;
    let Some(row) = rows.first() else {
        return Ok(Some(Vec::new()));
    };
    let eligibility: Value = row.try_get(0).map_err(|_| Error::State)?;
    Ok(recorded(&eligibility))
}

/// How many events a stream holds.
async fn version(handler: &Handler<'_>, sql: &'static str, stream: &str) -> Result<i64, Error> {
    let rows = handler.rows(sql, &[&stream]).await?;
    let version = rows.first().map(|row| row.try_get(0));
    Ok(version.transpose().map_err(|_| Error::State)?.unwrap_or(0))
}

/// The time now and the revision of the policy in force then, which nothing changes
/// before this transaction ends (`lockSellerSetupPolicy`).
async fn in_force(handler: &Handler<'_>) -> Result<(i64, String), Error> {
    handler.run(LOCK_POLICY, &[]).await?;
    let now = clock()?;
    let Some(document) = handler.active_document(POLICY, &iso(now)?).await? else {
        return Ok((now, FALLBACK.into()));
    };
    let rows = handler.rows(REVISION, &[&document.id]).await?;
    let version = rows.first().ok_or(Error::State)?.try_get(0);
    let version: String = version.map_err(|_| Error::State)?;
    if js::identity(&document.value) != RULES || version.starts_with(['0', '-']) {
        return Err(Error::Handler);
    }
    Ok((now, js::stringify(&json!([document.id, version]))))
}

/// The revision of the policy that no document sets.
pub(crate) const FALLBACK: &str = "fallback";

/// An attempt that is this worker's until its claim lapses or is replaced.
struct Claim {
    check: Check,
    lease: String,
    /// Its worker was lost, so it came to nothing.
    lapsed: bool,
}

/// Claims the attempt that is due, or the one a lost worker left (`schedule.claim`).
async fn take(handler: &mut Handler<'_>, target: &Due) -> Result<Option<Claim>, Error> {
    let Due {
        connection,
        account,
        ..
    } = target;
    let Some(setup) = setup(handler, account, connection).await? else {
        return Ok(None);
    };
    let generation = &setup.generation;
    let rows = handler
        .rows(CYCLE, &[connection, account, generation])
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let (now, revision) = in_force(handler).await?;
    let mut cycle: i64 = row.try_get(0).map_err(|_| Error::State)?;
    let before: String = row.try_get(1).map_err(|_| Error::State)?;
    let attempt: i32 = row.try_get(2).map_err(|_| Error::State)?;
    let lapsed: bool = row.try_get(3).map_err(|_| Error::State)?;
    if before != revision {
        // It is another check from here, due when the one before was.
        handler
            .run(REVISE, &[connection, generation, &revision])
            .await?;
        cycle += 1;
    }
    let attempt = attempt + i32::from(!lapsed);
    let claimed = handler
        .rows(
            CLAIM,
            &[
                connection,
                generation,
                &attempt,
                &iso(now + HELD)?,
                &iso(now)?,
            ],
        )
        .await?;
    let Some(claimed) = claimed.first() else {
        return Ok(None);
    };
    if attempt > ATTEMPTS {
        return Err(Error::Handler);
    }
    Ok(Some(Claim {
        check: Check {
            connection: connection.clone(),
            setup: setup.generation,
            cycle,
            revision,
            attempt,
        },
        lease: claimed.try_get(0).map_err(|_| Error::State)?,
        lapsed,
    }))
}

/// Why a reading ends without an answer.
enum Stop {
    /// eBay did not say, or may not be asked.
    Unknown,
    /// The attempt is no longer this worker's, or about a setup or under a policy that
    /// has been replaced. Nothing is recorded.
    Overtaken,
    Failed(Error),
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

/// One attempt's requests. No transaction is open while eBay is asked.
struct Reading<'a, 'b> {
    steps: &'a mut Steps<'b>,
    custody: &'a Custody,
    ebay: &'a Ebay,
    target: &'a Due,
    claim: &'a Claim,
    /// How many requests it may still make, and until when.
    left: u32,
    until: Instant,
}

impl Reading<'_, '_> {
    /// What is wrong with the seller's choice (`observeSelectedSetup`). The first answer that
    /// cannot be used ends it.
    async fn compare(&mut self) -> Result<Vec<Problem>, Stop> {
        let chosen = self.ready().await?.chosen;
        let mut lists = HashMap::new();
        for kind in &KINDS {
            let answer = self.ask(&kind.path(), Reply::ok, LIST).await?;
            lists.insert(kind.name, kind.listed(&answer).ok_or(Stop::Unknown)?);
        }
        let mut locations = Locations::default();
        loop {
            let answer = self.ask(&locations.path(), Reply::ok, LIST).await?;
            if locations.take(&answer).ok_or(Stop::Unknown)? {
                break;
            }
        }
        lists.insert(LOCATION, locations.listed);
        let problems = find(&chosen, &lists);
        // A list can leave something out, even everything. Only eBay's answer about the item
        // itself says that it is gone.
        for Problem { item, key, reason } in &problems {
            if *reason != Reason::Missing {
                continue;
            }
            let kind = KINDS.iter().find(|kind| kind.name == *item);
            let path = kind.map_or_else(|| location_path(key), |kind| kind.one(key));
            let path = path.ok_or(Stop::Unknown)?;
            // eBay documents its error for a policy under status 400, and names 404 without one.
            let missing =
                |reply: &Reply| reply.status() == 404 || kind.is_some() && reply.status() == 400;
            let answer = self.ask(&path, missing, ANSWER).await?;
            if !says_absent(&answer, kind.is_some()) {
                return Err(Stop::Unknown);
            }
        }
        Ok(problems)
    }

    /// Asks eBay once for what `path` names, if it may be asked still.
    async fn ask(
        &mut self,
        path: &str,
        wanted: impl Fn(&Reply) -> bool,
        most: usize,
    ) -> Result<Value, Stop> {
        let token = self.ready().await?.token;
        if self.left == 0 || Instant::now() >= self.until {
            return Err(Stop::Unknown);
        }
        self.left -= 1;
        let answer = async {
            let reply = self.ebay.get(path, &token).await?;
            if !wanted(&reply) {
                return None;
            }
            reply.json(most).await
        };
        let answered = timeout_at(self.until, answer).await;
        answered.ok().flatten().ok_or(Stop::Unknown)
    }

    async fn ready(&mut self) -> Result<Ready, Stop> {
        let (custody, target, claim) = (self.custody, self.target, self.claim);
        self.steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                match ready(handler, custody, target, claim).await {
                    Err(Stop::Failed(error)) => Err(error),
                    looked => Ok(looked),
                }
            })
            .await?
    }
}

/// What the next request is made with, and for what.
struct Ready {
    token: Zeroizing<String>,
    chosen: Selection,
}

/// Whether eBay may be asked now: the seller's grant is good and the attempt still
/// stands.
async fn ready(
    handler: &mut Handler<'_>,
    custody: &Custody,
    target: &Due,
    claim: &Claim,
) -> Result<Ready, Stop> {
    let Due {
        connection,
        account,
        ..
    } = target;
    let check = &claim.check;
    let Some(Grant { access_token, .. }) = grant(handler, custody, account, connection).await?
    else {
        return Err(Stop::Unknown);
    };
    let now = clock()?;
    let setup = setup(handler, account, connection).await?;
    let standing = handler
        .rows(
            STANDS,
            &[
                connection,
                &check.setup,
                &check.cycle,
                &claim.lease,
                &iso(now)?,
            ],
        )
        .await?;
    if setup.is_none_or(|setup| setup.generation != check.setup) || standing.is_empty() {
        return Err(Stop::Overtaken);
    }
    let chosen = selection(handler, account, connection)
        .await?
        .filter(|chosen| chosen.connection == *connection && chosen.generation == check.setup)
        .ok_or(Stop::Unknown)?;
    let (_, revision) = in_force(handler).await?;
    if revision != check.revision {
        return Err(Stop::Overtaken);
    }
    Ok(Ready {
        token: access_token,
        chosen,
    })
}

/// Records what an attempt came to and when the next is due, and tells health. `observed` is
/// None where eBay did not say what is wrong. False where the attempt was overtaken, and then
/// nothing is recorded.
async fn record(
    handler: &mut Handler<'_>,
    target: &Due,
    claim: &Claim,
    observed: Option<Vec<Problem>>,
) -> Result<bool, Error> {
    let check = &claim.check;
    let Due {
        connection,
        account,
        ..
    } = target;
    let Some(setup) = setup(handler, account, connection).await? else {
        return Ok(false);
    };
    let (now, revision) = in_force(handler).await?;
    if setup.generation != check.setup || revision != check.revision {
        return Ok(false);
    }
    let (found, wrong) = match observed {
        Some(problems) if problems.is_empty() => (Found::Current, problems),
        Some(problems) => (Found::Broken, problems),
        // eBay not answering changes nothing about what it last said.
        None => {
            let last = problems(handler, account, connection, check.setup).await?;
            (Found::Unknown, last.ok_or(Error::Handler)?)
        }
    };
    let at = iso(now)?;
    let next = check.next(found, now);
    let payload = check.eligibility(found, &wrong, &at);
    let settled = handler
        .run(
            SETTLE,
            &[
                connection,
                &check.setup,
                &check.cycle,
                &claim.lease,
                &at,
                &next.attempt,
                &next.cycle,
                &iso(next.due)?,
                &payload.to_string(),
                &iso(now + SOON)?,
            ],
        )
        .await?;
    if settled == 0 {
        return Ok(false);
    }
    // Every writer of this stream holds the Connection's own first.
    let stream = format!("channels.ebay-seller-setup-eligibility-{connection}");
    let loaded = version(handler, LOCK_STREAM, &stream).await?;
    let observed = Decided {
        kind: "channels.ebay-seller-setup.eligibility-observed",
        payload,
    };
    handler
        .append_at(&setup.context, &stream, loaded, Some(&at), &[observed])
        .await?;
    // What was found stands even where health cannot be told, or does not take it.
    if policy_readable(handler, &at).await?
        && let Some(mut health) = Health::open(handler, account, connection, &at).await?
        && let Some((outcome, fingerprint)) = check.told(found, health.reason(REASON))
    {
        let seen = Seen {
            reason: REASON,
            work: check.work(),
            attempt: check.attempt.into(),
            fingerprint,
            outcome,
        };
        health.observe(handler, seen).await?;
    }
    Ok(true)
}

/// This process's clock, in milliseconds.
fn clock() -> Result<i64, Error> {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    let since = since.map_err(|_| Error::State)?.as_millis();
    i64::try_from(since).map_err(|_| Error::State)
}

fn iso(ms: i64) -> Result<String, Error> {
    time::iso(ms).ok_or(Error::State)
}
