use chase_sets_channels_ebay::{
    Custody, PROVIDER, closure,
    disconnect::{AUTH, Pairing, Stand, disconnect, forget_seller, stand},
    postgres::{CHANNELS, current},
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Completion, Steps, run_steps_to_end_fenced},
    sweeps::Failed,
};
use std::{
    num::NonZeroU32,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use zeroize::Zeroizing;

/// The most receipts one page lists (`ebayReceiptRetention.batchSize`).
pub(crate) const BATCH: i64 = 500;
/// No receipt is started later in a pass than this, so one whose revocations take
/// their longest is still settled before the pass ends.
pub(crate) const STARTING: Duration = Duration::from_secs(10);
/// The databases a pass opens beside Channels' own: Marketplace's, which ends what it may
/// still write for a Connection that closes, and Auth's.
pub const FURTHER: &[&str] = &[closure::MARKETPLACE, AUTH];
/// How long a receipt is this pass's alone (`consumeLeaseTtlMs`).
pub(crate) const HELD: Duration = Duration::from_secs(60);

/// Public so the host's registry reads its schedule.
pub struct DeletionConsumer;

impl DeletionConsumer {
    pub const SCHEDULE: Schedule = Schedule {
        name: "channels.ebay-account-deletion-consumer",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// The incumbent's page, without the notices of people who never sold here.
pub(crate) const RECEIPTS: &str = "SELECT notification_id FROM channels_ebay_account_deletion_receipts receipt
            WHERE notification_id>$1 AND expires_at>statement_timestamp()
            AND NOT EXISTS (SELECT 1 FROM channels_ebay_account_deletion_completions completion
              WHERE completion.notification_id=receipt.notification_id)
            AND EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
              WHERE binding.subject_fingerprint=receipt.subject_fingerprint
              AND (binding.current_connection_id IS NOT NULL OR EXISTS (SELECT 1 FROM channels_ebay_disconnect_records record
                WHERE record.binding_id=binding.binding_id)))
            ORDER BY notification_id LIMIT $2";
/// The receipt's row lease (`row-lease.ts`), which the incumbent takes as well.
pub(crate) const TAKE: &str = "WITH swept AS (
       DELETE FROM channels_ebay_account_deletion_leases
       WHERE lease_key <> $1 AND expires_at <= clock_timestamp() - interval '1 hour'
     )
     INSERT INTO channels_ebay_account_deletion_leases AS lease (lease_key, holder_id, expires_at)
     VALUES ($1, gen_random_uuid()::text, clock_timestamp() + $2::double precision * interval '1 millisecond')
     ON CONFLICT (lease_key) DO UPDATE SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at
     WHERE lease.expires_at <= clock_timestamp()
     RETURNING holder_id";
pub(crate) const EXTEND: &str = "UPDATE channels_ebay_account_deletion_leases
       SET expires_at = clock_timestamp() + $3::double precision * interval '1 millisecond'
       WHERE lease_key = $1 AND holder_id = $2 AND expires_at > clock_timestamp()
       RETURNING holder_id";
pub(crate) const GIVE_BACK: &str =
    "DELETE FROM channels_ebay_account_deletion_leases WHERE lease_key = $1 AND holder_id = $2";
/// Not free while a consumer of an earlier release has the receipt.
pub(crate) const EARLIER: &str =
    "SELECT pg_try_advisory_xact_lock_shared(hashtextextended($1, 0)) AS free";
pub(crate) const RECEIPT: &str = "SELECT notification_id,subject_fingerprint FROM channels_ebay_account_deletion_receipts receipt
      WHERE notification_id=$1 AND expires_at>statement_timestamp()
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_account_deletion_completions completion
        WHERE completion.notification_id=receipt.notification_id)";
pub(crate) const LOCKED_RECEIPT: &str = "SELECT notification_id,subject_fingerprint FROM channels_ebay_account_deletion_receipts receipt
      WHERE notification_id=$1 AND expires_at>statement_timestamp()
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_account_deletion_completions completion
        WHERE completion.notification_id=receipt.notification_id) FOR UPDATE";
pub(crate) const MATCHES: &str = "SELECT binding_id,account_id,COALESCE(current_connection_id,
          (SELECT connection_id FROM channels_ebay_disconnect_records record
           WHERE record.binding_id=binding.binding_id ORDER BY disconnected_at DESC,connection_id LIMIT 1)) AS current_connection_id
        FROM channels_ebay_seller_bindings binding WHERE subject_fingerprint=$1
        ORDER BY binding_id";
pub(crate) const LOCKED_MATCHES: &str = "SELECT binding_id,account_id,COALESCE(current_connection_id,
          (SELECT connection_id FROM channels_ebay_disconnect_records record
           WHERE record.binding_id=binding.binding_id ORDER BY disconnected_at DESC,connection_id LIMIT 1)) AS current_connection_id
        FROM channels_ebay_seller_bindings binding WHERE subject_fingerprint=$1
        ORDER BY binding_id FOR UPDATE";
/// Starting and finishing a connection at eBay take this lock first too.
pub(crate) const HOLD_ATTEMPTS: &str = "LOCK TABLE channels_ebay_oauth_attempts IN EXCLUSIVE MODE";
pub(crate) const DROP_ATTEMPTS: &str = "DELETE FROM channels_ebay_oauth_attempts";

pub(crate) const COMPLETE: &str = "INSERT INTO channels_ebay_account_deletion_completions
                (notification_id,connection_id,acted_at,remote_revocation)
                VALUES ($1,$2,statement_timestamp(),'unconfirmed')";

/// One leased pass of `channels.ebay-account-deletion-consumer`. The host names the
/// eBay application and keyring (`chase_sets_channels_ebay::keep`) and `FURTHER`'s
/// databases before the first.
///
/// Of the pass it returns, `due` counts the receipts that match a seller, `ran` those
/// it was done with and `acted` the Connections it removed. `failed` names a
/// Connection of each other receipt, never the receipt.
pub async fn run_deletion_consumer(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let custody = chase_sets_channels_ebay::kept().ok_or(Error::Session)?;
    let sweep = async |steps: &mut Steps<'_>| {
        let mut tally = Tally::default();
        let whole = consume_all(steps, custody, &mut tally).await?;
        if !whole || tally.later {
            steps.complete_as(Completion::Skip);
        }
        Ok(tally.into())
    };
    run_steps_to_end_fenced(
        &DeletionConsumer::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        sweep,
    )
    .await
}

/// What came of one receipt.
enum Settled {
    /// How many Connections were removed for it.
    Done(u64),
    /// Another consumer has it, or the seller connected again meanwhile.
    Later,
    /// The Connection that is not removed, and why.
    Failed(String, &'static str),
}

/// The changes of a Connection wait for Marketplace, which could not be asked.
const PENDING: &str = "closure-pending";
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
    /// Whether a receipt is worth another try before the next hour.
    later: bool,
}

impl Tally {
    fn count(&mut self, settled: Settled) {
        match settled {
            Settled::Done(removed) => {
                self.ran += 1;
                self.acted += removed;
            }
            Settled::Later => self.later = true,
            Settled::Failed(connection, code) => {
                self.later |= matches!(code, PENDING | UNAVAILABLE);
                self.failed.push(Failed {
                    item: connection,
                    code: Some(code.into()),
                });
            }
        }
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

/// Settles each receipt that matches a seller. False when the pass has no time left
/// for all of them.
async fn consume_all(
    steps: &mut Steps<'_>,
    custody: &Custody,
    tally: &mut Tally,
) -> Result<bool, Error> {
    let mut after = String::new();
    loop {
        let page = receipts(steps, &after).await?;
        let Some(last) = page.last() else {
            return Ok(true);
        };
        after.clone_from(last);
        tally.due += page.len() as u64;
        for id in &page {
            if steps.elapsed() >= STARTING {
                return Ok(false);
            }
            tally.count(consume(steps, custody, id).await?);
        }
    }
}

async fn receipts(steps: &mut Steps<'_>, after: &str) -> Result<Vec<String>, Error> {
    steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let rows = handler.rows(RECEIPTS, &[&after, &BATCH]).await?;
            rows.iter()
                .map(|row| row.try_get(0).map_err(|_| Error::State))
                .collect()
        })
        .await
}

/// A receipt that is this pass's alone, until `HELD` has passed since it was last
/// taken or extended.
struct Lease<'a> {
    receipt: &'a str,
    holder: String,
}

impl Lease<'_> {
    /// False when another consumer may have it.
    async fn extend(&self, handler: &Handler<'_>) -> Result<bool, Error> {
        let extended = handler
            .rows(EXTEND, &[&self.receipt, &self.holder, &millis(HELD)])
            .await?;
        if extended.is_empty() {
            return Ok(false);
        }
        let earlier = format!("ebay-deletion:{}", self.receipt);
        let rows = handler.rows(EARLIER, &[&earlier]).await?;
        let row = rows.first().ok_or(Error::State)?;
        row.try_get(0).map_err(|_| Error::State)
    }
}

fn millis(of: Duration) -> f64 {
    of.as_secs_f64() * 1000.0
}

/// A seller's binding that a receipt matches, and its current Connection or else the
/// last it had.
struct Target {
    binding: String,
    account: String,
    connection: String,
}

impl Target {
    async fn stand(&self, handler: &Handler<'_>) -> Result<(Stand, Option<Pairing>), Error> {
        stand(handler, &self.account, PROVIDER, &self.connection).await
    }
}

/// Settles one receipt (`consume`). An error is the pass's own.
async fn consume(steps: &mut Steps<'_>, custody: &Custody, id: &str) -> Result<Settled, Error> {
    let taken = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let rows = handler.rows(TAKE, &[&id, &millis(HELD)]).await?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            let holder: String = row.try_get(0).map_err(|_| Error::State)?;
            let targets = match subject_of(handler, RECEIPT, id).await? {
                Some(subject) => matches(handler, MATCHES, &subject).await?,
                None => Vec::new(),
            };
            Ok(Some((holder, targets)))
        })
        .await?;
    let Some((holder, targets)) = taken else {
        return Ok(Settled::Later);
    };
    let lease = Lease {
        receipt: id,
        holder,
    };
    let removed = match targets.first() {
        None => Ok(Settled::Done(0)),
        Some(first) => match remove(steps, custody, &lease, &targets).await {
            Err(Error::Handler | Error::State) => {
                Ok(Settled::Failed(first.connection.clone(), REFUSED))
            }
            Err(ends @ (Error::Lease | Error::Drain)) => Err(ends),
            Err(_) => Ok(Settled::Failed(first.connection.clone(), UNAVAILABLE)),
            settled => settled,
        },
    };
    if removed.as_ref().err() != Some(&Error::Drain) {
        let give_back = async |handler: &mut Handler<'_>| {
            handler
                .run(GIVE_BACK, &[&lease.receipt, &lease.holder])
                .await
        };
        // One that is not given back is free again once its time is up.
        if steps.settle(CHANNELS, give_back).await == Err(Error::Drain) {
            return Err(Error::Drain);
        }
    }
    removed
}

/// The seller a receipt is about, unless it has lapsed or was settled (`receipt`).
async fn subject_of(
    handler: &Handler<'_>,
    sql: &'static str,
    id: &str,
) -> Result<Option<String>, Error> {
    let rows = handler.rows(sql, &[&id]).await?;
    rows.first()
        .map(|row| row.try_get(1).map_err(|_| Error::State))
        .transpose()
}

/// `matches`. A binding that never had a Connection has nothing to remove.
async fn matches(
    handler: &Handler<'_>,
    sql: &'static str,
    subject: &str,
) -> Result<Vec<Target>, Error> {
    let mut targets = Vec::new();
    for row in handler.rows(sql, &[&subject]).await? {
        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
        if let Some(connection) = row.try_get(2).map_err(|_| Error::State)? {
            targets.push(Target {
                binding: text(0)?,
                account: text(1)?,
                connection,
            });
        }
    }
    Ok(targets)
}

/// Asks eBay to revoke each seller's grant and removes their Connections.
async fn remove(
    steps: &mut Steps<'_>,
    custody: &Custody,
    lease: &Lease<'_>,
    targets: &[Target],
) -> Result<Settled, Error> {
    // Nothing is revoked unless all of it can be removed as it stands.
    let found = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let mut paired = Vec::new();
            for target in targets {
                match target.stand(handler).await? {
                    (Stand::Refused(code), _) => {
                        return Ok(Err(Settled::Failed(target.connection.clone(), code)));
                    }
                    (_, pairing) => paired.extend(pairing),
                }
            }
            Ok(Ok(paired))
        })
        .await?;
    let paired = match found {
        Ok(paired) => paired,
        Err(refused) => return Ok(refused),
    };
    for target in targets {
        let begun = Instant::now();
        let (held, token) = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                if !lease.extend(handler).await? {
                    return Ok((false, None));
                }
                Ok((true, refresh_token(handler, custody, target).await?))
            })
            .await?;
        if !held || begun.elapsed() >= HELD {
            return Ok(Settled::Later);
        }
        if let (Some(ebay), Some(token)) = (&custody.ebay, token) {
            ebay.revoke(&token).await;
        }
    }
    // Auth commits first. What fails after it may leave a pairing whose grants have
    // ended. A pairing that is authorized meanwhile may keep its new grant, which opens
    // nothing once the pairing is closed.
    for pairing in &paired {
        let end = async |handler: &mut Handler<'_>| pairing.end_grant(handler).await;
        steps.on(AUTH, end).await?;
    }
    let connections: Vec<String> = targets.iter().map(|t| t.connection.clone()).collect();
    // Why nothing was kept, where that is not an error.
    let mut stopped = None;
    let removal = async |handler: &mut Handler<'_>| {
        if !lease.extend(handler).await? {
            stopped = Some(Settled::Later);
            return Err(Error::Handler);
        }
        handler.run(HOLD_ATTEMPTS, &[]).await?;
        let Some(subject) = subject_of(handler, LOCKED_RECEIPT, lease.receipt).await? else {
            return Ok(Settled::Done(0));
        };
        handler.run(DROP_ATTEMPTS, &[]).await?;
        let live = matches(handler, LOCKED_MATCHES, &subject).await?;
        // A Connection made since is not covered by this closure.
        if live.iter().any(|t| !connections.contains(&t.connection)) {
            return Ok(Settled::Later);
        }
        for target in &live {
            let (stand, pairing) = target.stand(handler).await?;
            if let Some(pairing) = pairing {
                // One that was made or used since may still have its grant.
                if !paired.contains(&pairing) {
                    stopped = Some(Settled::Later);
                    return Err(Error::Handler);
                }
                pairing.close(handler).await?;
            }
            match stand {
                Stand::Ended => {}
                Stand::Connected(version, credential) => {
                    let Target {
                        account,
                        connection,
                        ..
                    } = target;
                    disconnect(handler, account, connection, version, credential.as_deref())
                        .await?;
                }
                Stand::Refused(code) => {
                    stopped = Some(Settled::Failed(target.connection.clone(), code));
                    return Err(Error::Handler);
                }
            }
            forget_seller(handler, &target.binding).await?;
            handler
                .run(COMPLETE, &[&lease.receipt, &target.connection])
                .await?;
        }
        Ok(Settled::Done(live.len() as u64))
    };
    let removed = closure::change(steps, &connections, removal).await;
    match (removed, stopped) {
        (Ok(Some(settled)), _) => Ok(settled),
        (Ok(None), _) => Ok(Settled::Failed(connections[0].clone(), PENDING)),
        (Err(Error::Handler), Some(settled)) => Ok(settled),
        (Err(error), _) => Err(error),
    }
}

/// The refresh token to revoke, if there is one that eBay may be asked about here
/// (`prepareAccountDeletionDisconnect`).
async fn refresh_token(
    handler: &Handler<'_>,
    custody: &Custody,
    target: &Target,
) -> Result<Option<Zeroizing<String>>, Error> {
    let (Some(_), Some(keyring)) = (&custody.ebay, &custody.keyring) else {
        return Ok(None);
    };
    let credential = current(handler, &target.account, &target.connection).await?;
    let Some(credential) = credential.filter(|c| custody.issued(&c.envelope)) else {
        return Ok(None);
    };
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = since.map_err(|_| Error::State)?.as_millis();
    let now = i64::try_from(now).map_err(|_| Error::State)?;
    let tokens = keyring.open(&credential.envelope, &credential.sealed);
    Ok(tokens.ok().and_then(|tokens| {
        let token = tokens.refresh_token(now)?;
        Some(Zeroizing::new(token.to_owned()))
    }))
}
