use chase_sets_channels_ebay::{
    Custody, DISCONNECTED, PROVIDER, Status, closure,
    postgres::{CHANNELS, Credential, current},
    read_connection,
};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::{Context, Decided, now},
    job::Schedule,
    steps::{Completion, Steps, run_steps_to_end_fenced},
    sweeps::Failed,
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use serde_json::json;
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
/// Where a connector's grant is ended before its pairing is.
pub const AUTH: &str = "auth";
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

pub(crate) const LOCK_STREAM: &str =
    "SELECT stream_id FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
pub(crate) const LOCK_CONNECTION: &str =
    "SELECT connection_id FROM channel_connections WHERE connection_id=$1 FOR SHARE";
pub(crate) const PAIRING: &str =
    "SELECT pairing_id,account_id,user_id,state,revision,grant_id FROM channel_connector_pairings WHERE connection_id = $1
      ORDER BY created_sequence DESC LIMIT 1 FOR UPDATE";

/// What the incumbent's `close` does to a pairing, in its order but for the second, which
/// Auth has committed before.
pub(crate) const START_LIVENESS: &str = "INSERT INTO channel_connector_liveness_authority
      (connection_id,authority_generation,live_pairing_id,heartbeat_revision) VALUES ($1,1,$2,0)
     ON CONFLICT (connection_id) DO NOTHING RETURNING connection_id";
pub(crate) const LIVENESS: &str = "SELECT authority_generation FROM channel_connector_liveness_authority WHERE connection_id=$1 FOR UPDATE";
pub(crate) const END_LIVENESS: &str =
    "UPDATE channel_connector_liveness_authority SET authority_generation=authority_generation+1,
      live_pairing_id=$2, last_seen_at=NULL, served_poll_window_seconds=NULL,
      served_policy_identity=NULL, heartbeat_due_at=NULL
     WHERE connection_id=$1 AND authority_generation=$3 RETURNING connection_id";
pub(crate) const END_GRANT: &str = "UPDATE auth_connector_grants SET revoked_at = $5::text::timestamptz, revision = revision + 1,
        code_hash = NULL, access_hash = NULL, refresh_hash = NULL
        WHERE connection_id = $1 AND account_id = $2 AND pairing_id = $3 AND user_id = $4 AND revoked_at IS NULL";
pub(crate) const CLOSE_PAIRING: &str = "UPDATE channel_connector_pairings SET state = 'closed', closed_at = $1::text::timestamptz,
      code_hash = NULL, revision = revision + 1 WHERE pairing_id = $2 AND revision = $3 AND state = $4 RETURNING pairing_id";
/// Whose a Connection's first event is: a pairing's events are written as theirs.
pub(crate) const OPENING: &str = "SELECT tenant_id,for_account_id FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version LIMIT 1";
pub(crate) const PAIRING_CLOSED: &str = "channels.connector-pairing.closed";

/// What the incumbent's `disconnectEffect` does to a Connection, in its order. The
/// first is `credentials.delete`, whose other comparisons are with columns that take
/// one value.
pub(crate) const DROP_CREDENTIAL: &str = "DELETE FROM channels_connection_credentials
        WHERE row_id = $1 AND token_generation = $2 AND envelope_revision = $3 AND account_id = $4
        AND connection_id = $5 AND provider_key = $6 AND environment = $7 AND key_id = $8
        AND created_at = $9";
pub(crate) const FORGET: [&str; 7] = [
    "DELETE FROM channels_ebay_credential_refresh WHERE connection_id=$1",
    "DELETE FROM channels_ebay_order_reads WHERE connection_id=$1",
    "DELETE FROM channels_ebay_order_lines WHERE connection_id=$1",
    "DELETE FROM channels_ebay_sale_links WHERE connection_id=$1",
    "DELETE FROM channel_order_attention WHERE connection_id=$1",
    "UPDATE channel_fulfillment_orders SET provider_order_status=NULL,revision=revision+1
     WHERE connection_id=$1 AND provider_order_status->>'surface'='ebay' AND provider_order_status->>'value'<>'closed'",
    "DELETE FROM channels_ebay_new_listings WHERE connection_id=$1",
];
pub(crate) const FAIL_OPERATIONS: &str = "UPDATE channel_outbound_operations SET status='failed',revision=revision+1,terminal_reason='connection-disconnected',terminal_at=$2::text::timestamptz
        WHERE connection_id=$1 AND status IN ('pending','in-flight')";
pub(crate) const RECORD: &str = "INSERT INTO channels_ebay_disconnect_records (connection_id,binding_id,account_id,remote_revocation,seller_instruction,disconnected_at)
        VALUES ($1,$2,$3,'unconfirmed','remove-chase-sets-access',$4::text::timestamptz)";
pub(crate) const UNBIND: &str = "UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL,capabilities='[]' WHERE binding_id=$1";

/// `withdrawSellerMarketEvidence`, in its order.
pub(crate) const NAME_ACCOUNT: &str = "INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING";
pub(crate) const LOCK_ACCOUNT: &str = "SELECT (closed_at IS NOT NULL) AS closed FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 FOR UPDATE";
pub(crate) const DROP_REQUESTS: &str =
    "DELETE FROM channel_seller_market_evidence_requests WHERE connection_id=$1 AND account_id=$2";
pub(crate) const FORGET_SCANNED: &str = "UPDATE channel_order_history_scans SET seller=NULL
     WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2) AND seller IS NOT NULL";
pub(crate) const DROP_SELLER: &str = "DELETE FROM channel_tcgplayer_seller_bindings WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2)";
pub(crate) const DROP_SUBJECT: &str =
    "DELETE FROM channel_seller_market_evidence_subjects WHERE connection_id=$1 AND account_id=$2
       RETURNING subject::text AS subject";
pub(crate) const QUEUE_WITHDRAWAL: &str = "INSERT INTO channel_seller_market_evidence_pending_withdrawals (subject,reason) VALUES ($1::text::uuid,'disconnected')
     ON CONFLICT (subject) DO NOTHING";

pub(crate) const DROP_CHECKS: &str = "DELETE FROM channels_ebay_listing_checks WHERE binding_id=$1";
pub(crate) const FORGET_SUBJECT: &str =
    "UPDATE channels_ebay_seller_bindings SET subject_fingerprint=NULL,subject_key_id=NULL,
                iv=NULL,ciphertext=NULL,tag=NULL WHERE binding_id=$1";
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
                match stand(handler, target).await? {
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
            let (stand, pairing) = stand(handler, target).await?;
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
                    disconnect(handler, target, version, &credential).await?;
                }
                Stand::Refused(code) => {
                    stopped = Some(Settled::Failed(target.connection.clone(), code));
                    return Err(Error::Handler);
                }
            }
            handler.run(DROP_CHECKS, &[&target.binding]).await?;
            handler.run(FORGET_SUBJECT, &[&target.binding]).await?;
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

/// How a Connection stands to being removed.
enum Stand {
    /// It was disconnected before and has no credential any more.
    Ended,
    /// The length of its history, and its credential.
    Connected(i64, Box<Credential>),
    Refused(&'static str),
}

/// A connector's pairing with a Connection that is not closed.
#[derive(PartialEq, Eq)]
struct Pairing {
    connection: String,
    id: String,
    account: String,
    user: String,
    state: String,
    revision: i32,
    grant: Option<String>,
}

impl Pairing {
    /// The Connection's last pairing, unless it is closed (`latest`).
    async fn open(handler: &Handler<'_>, connection: &str) -> Result<Option<Self>, Error> {
        let rows = handler.rows(PAIRING, &[&connection]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
        let pairing = Self {
            connection: connection.to_owned(),
            id: text(0)?,
            account: text(1)?,
            user: text(2)?,
            state: text(3)?,
            revision: row.try_get(4).map_err(|_| Error::State)?,
            grant: row.try_get(5).map_err(|_| Error::State)?,
        };
        Ok((pairing.state != "closed").then_some(pairing))
    }

    /// Ends the connector's access (`revokeConnectorPairing`). Doing so twice changes nothing.
    async fn end_grant(&self, handler: &Handler<'_>) -> Result<(), Error> {
        let Self {
            connection,
            account,
            id,
            user,
            ..
        } = self;
        handler
            .run(END_GRANT, &[connection, account, id, user, &now()?])
            .await?;
        Ok(())
    }

    /// Closes it, once its grant has ended (`close`).
    async fn close(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        let connection = &self.connection;
        let nobody: Option<&str> = None;
        let started = handler.rows(START_LIVENESS, &[connection, &nobody]).await?;
        if started.is_empty() {
            let rows = handler.rows(LIVENESS, &[connection]).await?;
            let row = rows.first().ok_or(Error::State)?;
            let generation: i64 = row.try_get(0).map_err(|_| Error::State)?;
            let ended = handler
                .rows(END_LIVENESS, &[connection, &nobody, &generation])
                .await?;
            if ended.len() != 1 {
                return Err(Error::State);
            }
        }
        let at = now()?;
        let closed = handler
            .rows(CLOSE_PAIRING, &[&at, &self.id, &self.revision, &self.state])
            .await?;
        if closed.len() != 1 {
            return Err(Error::State);
        }

        let rows = handler.rows(OPENING, &[&stream(connection)]).await?;
        let opening = rows.first().ok_or(Error::State)?;
        let text = |at: usize| opening.try_get(at).map_err(|_| Error::State);
        let context = Context {
            audit: Audit {
                performed_by_user_id: self.user.clone(),
                for_account_id: text(1)?,
                tenant_id: text(0)?,
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        };
        let event = Decided {
            kind: PAIRING_CLOSED,
            payload: json!({
                "pairingId": self.id,
                "connectionId": connection,
                "accountId": self.account,
                "userId": self.user,
                "state": "closed",
                "revision": self.revision + 1,
                "grantId": self.grant,
                "occurredAt": at,
            }),
        };
        // Each revision of a pairing is one event of its stream.
        let stream = format!("channels.connector-pairing-{}", self.id);
        handler
            .append(&context, &stream, self.revision.into(), &[event])
            .await
    }
}

/// Locks a Connection as the incumbent's `transact` does and finds how it stands, and its
/// pairing if that is open.
async fn stand(handler: &Handler<'_>, target: &Target) -> Result<(Stand, Option<Pairing>), Error> {
    let connection = &target.connection;
    let credential = current(handler, &target.account, connection).await?;
    let stream = stream(connection);
    handler.rows(LOCK_STREAM, &[&stream]).await?;
    let history = handler.target_stream(&stream).await?;
    let Some(state) = read_connection(&history, connection)
        .filter(|state| state.account == target.account && state.provider == PROVIDER)
    else {
        return Ok((Stand::Refused("history-refused"), None));
    };
    handler.rows(LOCK_CONNECTION, &[connection]).await?;
    let pairing = Pairing::open(handler, connection).await?;
    let stand = match (state.status, credential) {
        (Status::Disconnected, None) => Stand::Ended,
        (Status::Disconnected, Some(_)) | (_, None) => Stand::Refused("credential-mismatch"),
        (_, Some(credential)) => Stand::Connected(state.version, Box::new(credential)),
    };
    Ok((stand, pairing))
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

/// Disconnects a Connection and forgets what was kept for it.
async fn disconnect(
    handler: &mut Handler<'_>,
    target: &Target,
    version: i64,
    credential: &Credential,
) -> Result<(), Error> {
    let at = now()?;
    let Target {
        account,
        connection,
        ..
    } = target;
    let envelope = &credential.envelope;
    let dropped = handler
        .run(
            DROP_CREDENTIAL,
            &[
                &envelope.row_id,
                &envelope.generation,
                &envelope.revision,
                &envelope.account,
                &envelope.connection,
                &envelope.provider,
                &envelope.environment,
                &envelope.key_id,
                &envelope.created_at,
            ],
        )
        .await?;
    if dropped != 1 {
        return Err(Error::State);
    }
    for sql in FORGET {
        handler.run(sql, &[connection]).await?;
    }
    handler.run(FAIL_OPERATIONS, &[connection, &at]).await?;
    let binding = &credential.binding_id;
    handler
        .run(RECORD, &[connection, binding, account, &at])
        .await?;
    handler.run(UNBIND, &[binding]).await?;

    handler.run(NAME_ACCOUNT, &[account]).await?;
    handler.rows(LOCK_ACCOUNT, &[account]).await?;
    handler.run(DROP_REQUESTS, &[connection, account]).await?;
    handler.run(FORGET_SCANNED, &[account, connection]).await?;
    handler.run(DROP_SELLER, &[account, connection]).await?;
    for row in handler.rows(DROP_SUBJECT, &[connection, account]).await? {
        let subject: String = row.try_get(0).map_err(|_| Error::State)?;
        handler.run(QUEUE_WITHDRAWAL, &[&subject]).await?;
    }

    let event = Decided {
        kind: DISCONNECTED,
        payload: json!({ "connectionId": connection }),
    };
    handler
        .append(&acting(account), &stream(connection), version, &[event])
        .await
}

fn stream(connection: &str) -> String {
    format!("channels.connection-{connection}")
}

/// `accountScopedWorkerContext`.
fn acting(account: &str) -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: "usr_channels_worker".into(),
            for_account_id: account.into(),
            tenant_id: "tnt_channels_worker".into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}
