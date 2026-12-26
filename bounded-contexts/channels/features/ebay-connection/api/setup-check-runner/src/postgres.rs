use crate::{
    check::{ATTEMPTS, Check, Found, POLICY, REASON, RULES},
    material::{KINDS, Listed, Locations, location_path, says_absent},
};
use chase_sets_channels_connection_health_runner::postgres::{Health, Seen, policy_readable};
use chase_sets_channels_ebay::{
    ANSWER, Custody, Ebay, Environment, PROVIDER, Reply, Status,
    postgres::{CHANNELS, Grant, grant},
    read_connection,
};
use chase_sets_channels_ebay_setup_runner::{
    Chosen, Pair, Selection, connection_stream, selection_stream,
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Handler,
        append::{Context, Decided},
        job::Schedule,
        steps::{Steps, run_steps_fenced},
    },
    time,
};
use serde_json::{Value, json};
use std::{
    num::NonZeroU32,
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

/// The one Connection a deployment has checked
/// (`EbaySellerSetupReconciliationAdmission`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Admission {
    pub environment: Environment,
    pub connection: String,
    pub account: String,
}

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
pub(crate) const REVISE: &str = "UPDATE channels_ebay_setup_cycles SET policy_revision=$3,schedule_generation=schedule_generation+1,eligibility=NULL
              WHERE connection_id=$1 AND setup_generation=$2";
/// Its row is locked, so the incumbent's comparison with what it read is moot.
pub(crate) const CLAIM: &str = "UPDATE channels_ebay_setup_cycles SET attempt=$3,lease_id=gen_random_uuid(),lease_until=$4::text::timestamptz
            WHERE connection_id=$1 AND setup_generation=$2
              AND NOT retired AND COALESCE(lease_until,due_at)<=$5::text::timestamptz RETURNING lease_id::text";
/// A claim's own row, for as long as it lasts by the clocks of both this process and the
/// database. Its id is of this one claim, and another policy moves its generation on.
pub(crate) const STANDS: &str = "SELECT 1 FROM channels_ebay_setup_cycles
          WHERE connection_id=$1 AND setup_generation=$2 AND schedule_generation=$3 AND lease_id=$4::text::uuid AND NOT retired
            AND lease_until>GREATEST($5::text::timestamptz,clock_timestamp())";
pub(crate) const SELECTION: &str =
    "SELECT selection FROM channels_ebay_seller_setup WHERE connection_id=$1 AND account_id=$2";
pub(crate) const SETTLE: &str = "UPDATE channels_ebay_setup_cycles SET attempt=$6,schedule_generation=$7,due_at=$8::text::timestamptz,
          lease_id=NULL,lease_until=NULL,eligibility=$9::text::jsonb
          WHERE connection_id=$1 AND setup_generation=$2 AND schedule_generation=$3 AND lease_id=$4::text::uuid AND NOT retired
            AND lease_until>GREATEST($5::text::timestamptz,clock_timestamp())";

/// One leased pass of `channels.ebay-seller-setup-reconciliation`. The host names the
/// eBay application and keyring (`chase_sets_channels_ebay::keep`) before the first, and
/// the Connection to check. Without either there is nothing to do, as in the incumbent.
///
/// Of the pass it returns, `due` counts the check that was due, `ran` the one that was
/// recorded and `acted` the one eBay had an answer to.
pub async fn run_setup_check(
    admission: Option<&Admission>,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let custody = chase_sets_channels_ebay::kept().ok_or(Error::Session)?;
    let (Some(admission), Some(ebay)) = (admission, &custody.ebay) else {
        return Ok(JobPass::NotDue.into());
    };
    if ebay.environment() != admission.environment {
        return Ok(JobPass::NotDue.into());
    }
    let check = async |steps: &mut Steps<'_>| {
        let ran = |due, ran, acted| Ok(JobPass::Ran { due, ran, acted }.into());
        let taken = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                take(handler, admission).await
            })
            .await?;
        let Some(claim) = taken else {
            return ran(0, 0, 0);
        };
        let compared = if claim.lapsed {
            Err(Stop::Unknown)
        } else {
            Reading {
                steps,
                custody,
                ebay,
                admission,
                claim: &claim,
                left: REQUESTS,
                until: Instant::now() + READING,
            }
            .compare()
            .await
        };
        let found = match compared {
            Ok(found) => found,
            Err(Stop::Unknown) => Found::Unknown,
            Err(Stop::Overtaken) => return ran(1, 0, 0),
            Err(Stop::Failed(error)) => return Err(error),
        };
        // The claim is what keeps this from another worker's, not the job's lease.
        let recorded = steps
            .settle(CHANNELS, async |handler: &mut Handler<'_>| {
                record(handler, admission, &claim, found).await
            })
            .await?;
        let known = recorded && found != Found::Unknown;
        ran(1, recorded.into(), known.into())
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
    let rows = handler.rows(SELECTION, &[&connection, &account]).await?;
    let selection = rows.first().map(|row| row.try_get::<_, Value>(0));
    let selection = selection.transpose().map_err(|_| Error::State)?;
    Ok(selection.and_then(|selection| Selection::read(&selection)))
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
async fn take(handler: &mut Handler<'_>, admission: &Admission) -> Result<Option<Claim>, Error> {
    let Admission {
        connection,
        account,
        ..
    } = admission;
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
    admission: &'a Admission,
    claim: &'a Claim,
    /// How many requests it may still make, and until when.
    left: u32,
    until: Instant,
}

impl Reading<'_, '_> {
    /// Compares all that the seller chose with what eBay has (`observeSelectedSetup`).
    /// The first answer that cannot be used ends it.
    async fn compare(&mut self) -> Result<Found, Stop> {
        let chosen = self.ready().await?.chosen;
        let has = |listed: &Listed, item: &Chosen| listed.get(&item.id) == Some(&item.fingerprint);
        let mut same = true;
        for kind in &KINDS {
            let answer = self.ask(&kind.path(), Reply::ok, LIST).await?;
            let listed = kind.listed(&answer).ok_or(Stop::Unknown)?;
            let policy = chosen.policies.get(kind.name);
            same &= policy.is_some_and(|policy| has(&listed, policy));
        }
        let mut locations = Locations::default();
        loop {
            let answer = self.ask(&locations.path(), Reply::ok, LIST).await?;
            if locations.take(&answer).ok_or(Stop::Unknown)? {
                break;
            }
        }
        let mut absent: Vec<&str> = Vec::new();
        for Pair { location, .. } in &chosen.locations {
            same &= has(&locations.listed, location);
            let key = location.id.as_str();
            if !locations.listed.contains_key(key) && !absent.contains(&key) {
                absent.push(key);
            }
        }
        // Asked for by its key, a location that is gone is told from a list that changed.
        for key in absent {
            let path = location_path(key).ok_or(Stop::Unknown)?;
            let missing = |reply: &Reply| reply.status() == 404;
            if !says_absent(&self.ask(&path, missing, ANSWER).await?) {
                return Err(Stop::Unknown);
            }
        }
        Ok(if same { Found::Current } else { Found::Changed })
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
        let (custody, admission, claim) = (self.custody, self.admission, self.claim);
        self.steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                match ready(handler, custody, admission, claim).await {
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
    admission: &Admission,
    claim: &Claim,
) -> Result<Ready, Stop> {
    let Admission {
        connection,
        account,
        ..
    } = admission;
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

/// Records what an attempt came to and when the next is due, and tells health. False
/// where the attempt was overtaken, and then nothing is recorded.
async fn record(
    handler: &mut Handler<'_>,
    admission: &Admission,
    claim: &Claim,
    found: Found,
) -> Result<bool, Error> {
    let check = &claim.check;
    let Admission {
        connection,
        account,
        ..
    } = admission;
    let Some(setup) = setup(handler, account, connection).await? else {
        return Ok(false);
    };
    let (now, revision) = in_force(handler).await?;
    if setup.generation != check.setup || revision != check.revision {
        return Ok(false);
    }
    let at = iso(now)?;
    let next = check.next(found, now);
    let payload = check.eligibility(found, &at);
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
    {
        let seen = Seen {
            reason: REASON,
            work: check.work(),
            attempt: check.attempt.into(),
            fingerprint: check.fingerprint(),
            outcome: found.outcome(),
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
