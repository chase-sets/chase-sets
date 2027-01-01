use crate::maintenance::{ATTEMPTS, Attempt, again, first_due, next_due};
use chase_sets_channels_connection_health_runner::{
    health::Outcome,
    postgres::{Health, Seen},
};
use chase_sets_channels_ebay::{
    Closed, Custody, Ebay, Envelope, Keyring, TokenSet,
    postgres::{CHANNELS, Credential, current, replace},
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    postgres::{
        Handler,
        job::Schedule,
        steps::{Completion, Steps, run_steps_to_end_fenced},
        sweeps::Failed,
    },
    time,
};
use serde_json::{Value, json};
use std::{
    num::NonZeroU32,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// The most Connections one page lists.
pub(crate) const PAGE: i64 = 100;
/// No Connection is begun later in a pass than this.
pub(crate) const STARTING: Duration = Duration::from_secs(15);
/// eBay is asked no later in a pass than this, so that an answer which takes its
/// longest can still be stored.
pub(crate) const ASKING: Duration = Duration::from_secs(20);
/// How long an attempt is its worker's alone, in milliseconds.
pub(crate) const HELD: i64 = 60_000;
/// How long to wait before each try at storing an answer.
pub(crate) const STORING: [Duration; 4] = [
    Duration::ZERO,
    Duration::from_secs(1),
    Duration::from_secs(3),
    Duration::from_secs(6),
];

/// Public so the host's registry reads its schedule.
pub struct CredentialRefresh;

impl CredentialRefresh {
    pub const SCHEDULE: Schedule = Schedule {
        name: "channels.ebay-credential-refresh",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(74),
    };
}

/// Credentials without a schedule, as the incumbent lists them, a page at a time.
pub(crate) const UNSCHEDULED: &str = "SELECT c.account_id,c.connection_id,e.tenant_id,e.for_account_id
        FROM channels_connection_credentials c
        JOIN channels_ebay_seller_bindings b ON b.current_connection_id=c.connection_id AND b.credential_reference=c.row_id
        JOIN event_store_events e ON e.stream_id='channels.connection-' || c.connection_id AND e.stream_version=1
        WHERE c.provider_key='ebay' AND c.environment=$1 AND c.connection_id>$2
          AND NOT EXISTS (SELECT 1 FROM channels_ebay_credential_refresh r WHERE r.connection_id=c.connection_id)
        ORDER BY c.connection_id LIMIT $3";
pub(crate) const SCHEDULED: &str =
    "SELECT 1 FROM channels_ebay_credential_refresh WHERE connection_id=$1";
pub(crate) const SCHEDULE_FIRST: &str = "INSERT INTO channels_ebay_credential_refresh
      (connection_id,token_generation,account_id,context,schedule_generation,attempt,due_at,lease_id,lease_until,last_outcome)
    VALUES ($1,$2,$3,$4::text::jsonb,1,0,$5::text::timestamptz,NULL,NULL,$6)";
pub(crate) const RETIRE: &str =
    "DELETE FROM channels_ebay_credential_refresh WHERE connection_id=$1";
/// Refreshes that are due, and attempts whose worker had its time, in the order the
/// incumbent claims them.
pub(crate) const DUE: &str = "SELECT connection_id,account_id,COALESCE(lease_until,due_at)::text FROM channels_ebay_credential_refresh
            WHERE due_at IS NOT NULL AND COALESCE(lease_until,due_at)<=$1::text::timestamptz
              AND (lease_id IS NOT NULL OR attempt<$2)
              AND (COALESCE(lease_until,due_at),connection_id)>($3::text::timestamptz,$4)
            ORDER BY COALESCE(lease_until,due_at),connection_id LIMIT $5";
pub(crate) const STILL_DUE: &str =
    "SELECT schedule_generation,attempt,lease_id IS NOT NULL FROM channels_ebay_credential_refresh
            WHERE due_at IS NOT NULL AND COALESCE(lease_until,due_at)<=$1::text::timestamptz
              AND (lease_id IS NOT NULL OR attempt<$2)
              AND connection_id=$3 AND token_generation=$4 FOR UPDATE";
pub(crate) const CLAIM: &str = "UPDATE channels_ebay_credential_refresh
          SET attempt=attempt+1,lease_id=gen_random_uuid()::text,lease_until=$3::text::timestamptz
          WHERE connection_id=$1 AND token_generation=$2 RETURNING lease_id";
pub(crate) const CLAIMED: &str = "SELECT 1 FROM channels_ebay_credential_refresh
          WHERE connection_id=$1 AND token_generation=$2 AND lease_id=$3 FOR UPDATE";
pub(crate) const FAIL: &str = "UPDATE channels_ebay_credential_refresh
          SET attempt=$3,last_outcome=$4,due_at=$5::text::timestamptz,lease_id=NULL,lease_until=NULL
          WHERE connection_id=$1 AND token_generation=$2";
pub(crate) const SCHEDULE_NEXT: &str = "UPDATE channels_ebay_credential_refresh
          SET token_generation=$2,schedule_generation=$3,attempt=0,due_at=$4::text::timestamptz,lease_id=NULL,lease_until=NULL,last_outcome=$5
          WHERE connection_id=$1";
pub(crate) const RECORD: &str = "INSERT INTO channels_ebay_credential_refresh_outcomes
      (connection_id,token_generation,schedule_generation,attempt,observation) VALUES ($1,$2,$3,$4,$5::text::jsonb)";

/// One leased pass of `channels.ebay-credential-refresh`. The host names the eBay
/// application and keyring (`chase_sets_channels_ebay::keep`) before the first. Without
/// an application there is no such job, as in the incumbent.
///
/// Of the pass it returns, `due` counts the refreshes that were due, `ran` those of
/// which an attempt was recorded, other than for a damaged credential, and `acted` those
/// whose new tokens were stored. `failed` names the Connections that need someone to
/// look, or another pass.
pub async fn run_credential_refresh(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let custody = chase_sets_channels_ebay::kept().ok_or(Error::Session)?;
    let Some(ebay) = &custody.ebay else {
        return Ok(JobPass::NotDue.into());
    };
    let sweep = async |steps: &mut Steps<'_>| {
        let mut tally = Tally::default();
        let whole = schedule_all(steps, custody, ebay, &mut tally).await?
            && refresh_all(steps, custody, ebay, &mut tally).await?;
        if !whole || tally.later {
            steps.complete_as(Completion::Skip);
        }
        Ok(tally.into())
    };
    run_steps_to_end_fenced(
        &CredentialRefresh::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        sweep,
    )
    .await
}

/// What came of one Connection.
enum Settled {
    /// Nothing is recorded: its refresh is no longer due, or not to be made now.
    Left,
    /// There is no time left for it in this pass.
    Later,
    /// An attempt is recorded, which got nothing.
    Tried,
    /// eBay's new tokens are stored.
    Stored,
    /// It needs another pass or someone to look, and why.
    Failed(&'static str),
}

/// The credential cannot be read with the keys that are here.
const UNREADABLE: &str = "credential-unreadable";
/// No key reads the credential. Its seller is asked to renew access.
const DAMAGED: &str = "credential-damaged";
/// eBay answered, and the answer could not be stored.
const LOST: &str = "answer-lost";
/// The database could not be asked, or refused for now.
const UNAVAILABLE: &str = "record-unavailable";
/// A stored record is not what the incumbent writes.
const REFUSED: &str = "record-refused";

/// What a pass did so far.
#[derive(Default)]
struct Tally {
    due: u64,
    ran: u64,
    acted: u64,
    failed: Vec<Failed>,
    /// Whether something is worth another pass within a minute.
    later: bool,
}

impl Tally {
    /// Counts what came of a Connection. An error it returns is the pass's own.
    fn count(&mut self, connection: &str, settled: Result<Settled, Error>) -> Result<(), Error> {
        let code = match settled {
            Ok(Settled::Left) => return Ok(()),
            Ok(Settled::Later) => {
                self.later = true;
                return Ok(());
            }
            Ok(Settled::Tried) => {
                self.ran += 1;
                return Ok(());
            }
            Ok(Settled::Stored) => {
                self.ran += 1;
                self.acted += 1;
                return Ok(());
            }
            Ok(Settled::Failed(code)) => code,
            Err(ends @ (Error::Lease | Error::Drain)) => return Err(ends),
            Err(Error::Handler | Error::State) => REFUSED,
            Err(_) => UNAVAILABLE,
        };
        self.later |= matches!(code, UNAVAILABLE | LOST);
        self.failed.push(Failed {
            item: connection.into(),
            code: Some(code.into()),
        });
        Ok(())
    }
}

impl From<Tally> for Done {
    fn from(tally: Tally) -> Self {
        let Tally {
            due, ran, acted, ..
        } = tally;
        Self {
            pass: JobPass::Ran { due, ran, acted },
            failed: tally.failed,
            amounts: Vec::new(),
        }
    }
}

/// Schedules the refresh of each credential that has no schedule. False when the
/// pass has no time left for all of them.
async fn schedule_all(
    steps: &mut Steps<'_>,
    custody: &Custody,
    ebay: &Ebay,
    tally: &mut Tally,
) -> Result<bool, Error> {
    let environment = ebay.environment().as_str();
    let mut after = String::new();
    loop {
        let page = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                let rows = handler
                    .rows(UNSCHEDULED, &[&environment, &after, &PAGE])
                    .await?;
                rows.iter()
                    .map(|row| {
                        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
                        Ok(Unscheduled {
                            account: text(0)?,
                            connection: text(1)?,
                            tenant: text(2)?,
                            opened_for: text(3)?,
                        })
                    })
                    .collect::<Result<Vec<_>, Error>>()
            })
            .await?;
        let Some(last) = page.last() else {
            return Ok(true);
        };
        after.clone_from(&last.connection);
        for credential in &page {
            if steps.elapsed() >= STARTING {
                return Ok(false);
            }
            let scheduled = steps
                .on(CHANNELS, async |handler: &mut Handler<'_>| {
                    schedule(handler, custody, credential).await
                })
                .await;
            tally.count(&credential.connection, scheduled)?;
        }
    }
}

/// A credential from before the incumbent scheduled refreshes, or that it could not
/// schedule, and whom its Connection was opened for.
struct Unscheduled {
    account: String,
    connection: String,
    tenant: String,
    opened_for: String,
}

/// `initialize`, for a credential that still has no schedule.
async fn schedule(
    handler: &mut Handler<'_>,
    custody: &Custody,
    of: &Unscheduled,
) -> Result<Settled, Error> {
    let credential = current(handler, &of.account, &of.connection).await?;
    let Some(credential) = credential.filter(|c| custody.issued(&c.envelope)) else {
        return Ok(Settled::Left);
    };
    if !handler.rows(SCHEDULED, &[&of.connection]).await?.is_empty() {
        return Ok(Settled::Left);
    }
    let (tokens, settled) = match open(custody, &credential) {
        Ok((_, tokens)) => (Some(tokens), Settled::Left),
        Err(Closed::Damaged) => (None, Settled::Failed(DAMAGED)),
        Err(Closed::Unavailable) => return Ok(Settled::Failed(UNREADABLE)),
    };
    let context = json!({
        "tenantId": of.tenant,
        "audit": { "performedByUserId": "usr_channels_worker", "forAccountId": of.opened_for },
    });
    let is_scheduled = first(handler, &credential.envelope, tokens.as_ref(), &context).await?;
    Ok(if is_scheduled { settled } else { Settled::Left })
}

/// Schedules the refresh of tokens a seller has just given, in the transaction that stores
/// them, in place of any schedule of their Connection (`initialize`). `context` says who
/// gave them. False where health does not take that they end too soon: then nothing of the
/// transaction may be kept.
pub async fn schedule_given(
    handler: &mut Handler<'_>,
    envelope: &Envelope,
    tokens: &TokenSet,
    context: &Value,
) -> Result<bool, Error> {
    handler.run(RETIRE, &[&envelope.connection]).await?;
    first(handler, envelope, Some(tokens), context).await
}

/// The first schedule of a credential, which holds no `tokens` where it is damaged. False,
/// with nothing stored, where health does not take that it is never refreshed.
async fn first(
    handler: &mut Handler<'_>,
    envelope: &Envelope,
    tokens: Option<&TokenSet>,
    context: &Value,
) -> Result<bool, Error> {
    let due = tokens.and_then(first_due).map(iso).transpose()?;
    let first = Attempt {
        connection: envelope.connection.clone(),
        account: envelope.account.clone(),
        generation: envelope.generation,
        cycle: 1,
        number: 1,
    };
    // Damaged tokens and those that end too soon are never refreshed, which health
    // hears of first.
    if due.is_none() {
        let at = iso(clock()?)?;
        let health = Health::open(handler, &first.account, &first.connection, &at).await?;
        let Some(mut health) = health else {
            return Ok(false);
        };
        if !report(handler, &mut health, &first, Outcome::Failure).await? {
            return Ok(false);
        }
    }
    let outcome = if due.is_some() { "never" } else { "terminal" };
    handler
        .run(
            SCHEDULE_FIRST,
            &[
                &first.connection,
                &first.generation,
                &first.account,
                &context.to_string(),
                &due,
                &outcome,
            ],
        )
        .await?;
    Ok(true)
}

/// Makes one attempt at each refresh that is due. False when the pass ends before
/// the last of them.
async fn refresh_all(
    steps: &mut Steps<'_>,
    custody: &Custody,
    ebay: &Ebay,
    tally: &mut Tally,
) -> Result<bool, Error> {
    let now = iso(clock()?)?;
    let (mut since, mut after) = ("-infinity".to_owned(), String::new());
    loop {
        let page = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                let rows = handler
                    .rows(DUE, &[&now, &ATTEMPTS, &since, &after, &PAGE])
                    .await?;
                rows.iter()
                    .map(|row| {
                        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
                        Ok(Due {
                            connection: text(0)?,
                            account: text(1)?,
                            since: text(2)?,
                        })
                    })
                    .collect::<Result<Vec<_>, Error>>()
            })
            .await?;
        let Some(last) = page.last() else {
            return Ok(true);
        };
        since.clone_from(&last.since);
        after.clone_from(&last.connection);
        tally.due += page.len() as u64;
        for due in &page {
            if steps.elapsed() >= STARTING {
                return Ok(false);
            }
            let settled = refresh(steps, custody, ebay, due).await;
            // Where one answer cannot be stored, no other seller's is asked for.
            let lost = matches!(settled, Ok(Settled::Failed(LOST)));
            tally.count(&due.connection, settled)?;
            if lost {
                return Ok(false);
            }
        }
    }
}

/// A refresh that is due, or whose last attempt was left by its worker.
struct Due {
    connection: String,
    account: String,
    since: String,
}

/// Makes one attempt, if it is still due (`process`).
async fn refresh(
    steps: &mut Steps<'_>,
    custody: &Custody,
    ebay: &Ebay,
    due: &Due,
) -> Result<Settled, Error> {
    let taken = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            take(handler, custody, due).await
        })
        .await?;
    let (keyring, claim, tokens) = match taken {
        Taken::Not(settled) => return Ok(settled),
        Taken::Claimed(keyring, claim, tokens) => (keyring, claim, tokens),
    };
    if steps.elapsed() >= ASKING {
        // Its claim lapses, as that of a worker that died does.
        return Ok(Settled::Later);
    }
    let Some(answer) = ebay.refresh(&tokens).await else {
        return steps
            .settle(CHANNELS, async |handler: &mut Handler<'_>| {
                fail(handler, &claim).await
            })
            .await;
    };
    // From here on only this process has what eBay gave.
    let mut reporting = true;
    for (tried, wait) in STORING.into_iter().enumerate() {
        tokio::time::sleep(wait).await;
        // The last try is without health, whatever kept the others from being stored.
        reporting &= tried + 1 < STORING.len();
        let stored = steps
            .settle(CHANNELS, async |handler: &mut Handler<'_>| {
                store(handler, keyring, &claim, &tokens, &answer, reporting).await
            })
            .await;
        match stored {
            Ok(settled) => return Ok(settled),
            // Health refuses this, or what it has stored. The tokens are stored all the same.
            Err(Error::Handler | Error::State) => reporting = false,
            // Where this fails, so does the next try, and it is made again.
            Err(Error::Drain) => {
                let _ = steps.reopen().await;
            }
            Err(_) => {}
        }
    }
    Ok(Settled::Failed(LOST))
}

/// An attempt that is this worker's until its lease lapses or is replaced.
struct Claim {
    attempt: Attempt,
    lease: String,
}

enum Taken<'a> {
    /// eBay is not to be asked, and why.
    Not(Settled),
    Claimed(&'a Keyring, Claim, Box<TokenSet>),
}

/// Claims the next attempt and reads the tokens to make it with.
async fn take<'a>(
    handler: &mut Handler<'_>,
    custody: &'a Custody,
    due: &Due,
) -> Result<Taken<'a>, Error> {
    let left = Ok(Taken::Not(Settled::Left));
    let Due {
        account,
        connection,
        ..
    } = due;
    let credential = current(handler, account, connection).await?;
    let Some(credential) = credential.filter(|c| custody.issued(&c.envelope)) else {
        return left;
    };
    let envelope = &credential.envelope;
    let now = clock()?;
    let at = iso(now)?;
    let rows = handler
        .rows(
            STILL_DUE,
            &[&at, &ATTEMPTS, connection, &envelope.generation],
        )
        .await?;
    let Some(row) = rows.first() else {
        return left;
    };
    let mut attempt = Attempt {
        connection: connection.clone(),
        account: account.clone(),
        generation: envelope.generation,
        cycle: row.try_get(0).map_err(|_| Error::State)?,
        number: row.try_get(1).map_err(|_| Error::State)?,
    };
    // A paused or ended Connection is not refreshed.
    let Some(mut health) = Health::open(handler, account, connection, &at).await? else {
        return left;
    };
    let lapsed: bool = row.try_get(2).map_err(|_| Error::State)?;
    if !lapsed {
        attempt.number += 1;
    }
    let (keyring, tokens) = match open(custody, &credential) {
        Ok(opened) => opened,
        Err(Closed::Damaged) => {
            let settled = failed(handler, &mut health, &attempt, now, true).await?;
            return Ok(Taken::Not(settled));
        }
        // eBay cannot be asked, which says nothing about what the seller granted.
        Err(Closed::Unavailable) => return Ok(Taken::Not(Settled::Failed(UNREADABLE))),
    };
    if lapsed {
        // Its worker may have asked eBay, and never said what came of it.
        let settled = failed(handler, &mut health, &attempt, now, false).await?;
        return Ok(Taken::Not(settled));
    }
    let rows = handler
        .rows(
            CLAIM,
            &[connection, &envelope.generation, &iso(now + HELD)?],
        )
        .await?;
    let lease = rows.first().ok_or(Error::State)?.try_get(0);
    let claim = Claim {
        attempt,
        lease: lease.map_err(|_| Error::State)?,
    };
    Ok(Taken::Claimed(keyring, claim, Box::new(tokens)))
}

/// Reads a credential with the keys that are here.
fn open<'a>(
    custody: &'a Custody,
    credential: &Credential,
) -> Result<(&'a Keyring, TokenSet), Closed> {
    let keyring = custody.keyring.as_ref().ok_or(Closed::Unavailable)?;
    let tokens = keyring.open(&credential.envelope, &credential.sealed)?;
    Ok((keyring, tokens))
}

/// Records that an attempt got nothing, unless it is no longer this worker's or the
/// Connection was paused or ended meanwhile.
async fn fail(handler: &mut Handler<'_>, claim: &Claim) -> Result<Settled, Error> {
    let attempt = &claim.attempt;
    let Attempt {
        account,
        connection,
        generation,
        ..
    } = attempt;
    let credential = current(handler, account, connection).await?;
    if credential.is_none_or(|c| c.envelope.generation != *generation)
        || !claimed(handler, claim).await?
    {
        return Ok(Settled::Left);
    }
    let now = clock()?;
    match Health::open(handler, account, connection, &iso(now)?).await? {
        Some(mut health) => failed(handler, &mut health, attempt, now, false).await,
        None => Ok(Settled::Left),
    }
}

/// Whether a claim is still what its row says. The row stays locked.
async fn claimed(handler: &Handler<'_>, claim: &Claim) -> Result<bool, Error> {
    let Attempt {
        connection,
        generation,
        ..
    } = &claim.attempt;
    let rows = handler
        .rows(CLAIMED, &[connection, generation, &claim.lease])
        .await?;
    Ok(!rows.is_empty())
}

/// Records a failed attempt and when the next is due, which is never for a damaged
/// credential (`schedule.fail`). Where health does not take it, nothing is recorded.
async fn failed(
    handler: &mut Handler<'_>,
    health: &mut Health,
    attempt: &Attempt,
    now: i64,
    damaged: bool,
) -> Result<Settled, Error> {
    if !report(handler, health, attempt, Outcome::Failure).await? {
        return Ok(Settled::Left);
    }
    let (due, outcome) = match again(attempt.number, now) {
        _ if damaged => (None, "terminal"),
        Some(due) => (Some(iso(due)?), "retryable"),
        None => (None, "exhausted"),
    };
    let Attempt {
        connection,
        generation,
        number,
        ..
    } = attempt;
    handler
        .run(FAIL, &[connection, generation, number, &outcome, &due])
        .await?;
    Ok(if damaged {
        Settled::Failed(DAMAGED)
    } else {
        Settled::Tried
    })
}

/// Stores what eBay gave for `before`, whatever became of the attempt meanwhile. Only
/// a seller who disconnected, or tokens that others have replaced, make it worthless.
async fn store(
    handler: &mut Handler<'_>,
    keyring: &Keyring,
    claim: &Claim,
    before: &TokenSet,
    answer: &TokenSet,
    reporting: bool,
) -> Result<Settled, Error> {
    let attempt = &claim.attempt;
    let Attempt {
        account,
        connection,
        generation,
        cycle,
        ..
    } = attempt;
    let Some(credential) = current(handler, account, connection).await? else {
        return Ok(Settled::Left);
    };
    let envelope = &credential.envelope;
    let stored = keyring.open(envelope, &credential.sealed);
    if stored.ok().and_then(|tokens| tokens.encode()) == answer.encode() {
        // An earlier try was kept after all.
        return Ok(Settled::Stored);
    }
    if envelope.generation != *generation {
        return Ok(Settled::Left);
    }
    let ours = claimed(handler, claim).await?;
    let now = clock()?;
    let at = iso(now)?;
    let after = replace(handler, keyring, envelope, before, answer, &at).await?;
    let next = next_due(answer, now);
    let mut reported = false;
    if ours
        && reporting
        && let Some(mut health) = Health::open(handler, account, connection, &at).await?
    {
        let outcome = if next.is_some() {
            Outcome::Success
        } else {
            Outcome::Failure
        };
        reported = report(handler, &mut health, attempt, outcome).await?;
    }
    let (due, outcome) = match next {
        Some(next) if reported => (Some(iso(next)?), "succeeded"),
        // Health has not heard of it, so another refresh is due at once, to say so.
        Some(_) => (Some(at), "succeeded"),
        None if reported => (None, "terminal"),
        None => (Some(at), "retryable"),
    };
    let same = after.generation == *generation;
    let cycle = if same { cycle + 1 } else { 1 };
    handler
        .run(
            SCHEDULE_NEXT,
            &[connection, &after.generation, &cycle, &due, &outcome],
        )
        .await?;
    Ok(Settled::Stored)
}

/// Tells health what came of an attempt and keeps what it was told (`observe`). False
/// where health does not take it, and then nothing is kept.
async fn report(
    handler: &mut Handler<'_>,
    health: &mut Health,
    attempt: &Attempt,
    outcome: Outcome,
) -> Result<bool, Error> {
    let seen = Seen {
        reason: Attempt::REASON,
        work: attempt.work(),
        attempt: attempt.number.into(),
        fingerprint: attempt.fingerprint(health.reason(Attempt::REASON), outcome),
        outcome,
    };
    let Some(observation) = health.observe(handler, seen).await? else {
        return Ok(false);
    };
    let observation = serde_json::to_string(&observation).map_err(|_| Error::State)?;
    let Attempt {
        connection,
        generation,
        cycle,
        number,
        ..
    } = attempt;
    handler
        .run(
            RECORD,
            &[connection, generation, cycle, number, &observation],
        )
        .await?;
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
