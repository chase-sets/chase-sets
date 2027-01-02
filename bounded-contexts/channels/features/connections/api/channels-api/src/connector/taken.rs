//! The work an extension takes: `reserveConnectorClaimedOperations` of `outbound-sync/api/store.ts`, over the
//! `reserveLiveExport` of its `live-export.ts`, the `reserveTrackingWriteBack` of its `tracking-writeback.ts` and the
//! sorting of its `held-raises.ts`. A reservation is one export of the seller's Live inventory, one order that has
//! shipped, or changes of listings that are all of one kind.

use super::{Connector, Refusal, finish, grants, unavailable};
use crate::{
    NAME as CHANNELS, Row, column, count,
    holds::Held,
    iso,
    manual::{bind::Said, compose::CUTOVER},
    millis, read_into, read_on, safe, text, told,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_channels_desired_state_runner::awaiting::parse;
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_channels_outbound_operations_runner::postgres::{
    held::{self, Cutover},
    time,
    writers::ConnectionHealth,
};
use chase_sets_channels_outbound_operations_runner::{
    bound::{RAISE_HELD, RECHECK},
    holds::{Source, reads_admitted},
    live_export,
    write_back::{self, WriteBack},
};
use chase_sets_event_store::{Client, Session, now};
use chase_sets_projection_runner::js;
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

const TCGPLAYER: &str = "tcgplayer";
pub const TRACKED: &str = "tcgplayer-tracking-writeback";
pub const UNTRACKED: &str = "tcgplayer-ship-without-tracking";
/// `outboundOperationKinds`
pub const CHANGES: [&str; 3] = ["publish", "update", "delist"];

/// `heldRaisesPerRound` and `heldRaiseRounds`
pub const ROUND: i64 = 1000;
pub const ROUNDS: usize = 10;
/// `lookAgainMinutes`
pub const AGAIN_MINUTES: i64 = 30;
/// `connectionWideStagedHolds`, as a change says them.
pub const FOR_ALL: [&str; 4] = [
    "staged-overflow",
    "staged-incomplete",
    "staged-signIn",
    "staged-unavailable",
];

/// Whose work it is, locked against an end.
pub const CONNECTION: &str = "SELECT connection_id, provider_key, environment, status
     FROM channel_connections
     WHERE connection_id = $1 FOR SHARE";
pub const EXPORT: &str =
    "SELECT operation_id, connection_id, operation_kind, export_id, schedule_generation, payload,
  payload_digest, status, revision, attempt_id, claim_generation, claimant_kind, claim_owner_id,
  reservation_id, claimed_until, outcome, enqueued_at FROM channel_live_export_operations
    WHERE connection_id = $1 AND status = 'pending' FOR UPDATE SKIP LOCKED";
pub const TAKE_EXPORT: &str = "UPDATE channel_live_export_operations
    SET status = 'in-flight', revision = revision + 1, attempt_id = $2, claim_generation = claim_generation + 1,
        claimant_kind = 'connector', claim_owner_id = $3, reservation_id = $4, claimed_until = $5,
        attempt_count = attempt_count + 1, first_claimed_at = COALESCE(first_claimed_at, $6)
    WHERE operation_id = $1 AND status = 'pending' AND revision = $7 AND claim_generation = $8 RETURNING claim_generation";
pub const LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('tracking-writeback:' || $1, 0))";
pub const SHIPPED: &str = "SELECT operation_id,connection_id,tenant_id,seller_account_id,package_id,record_id,external_order_reference,operation_kind,payload,payload_digest,status,
  revision,attempt_id,claim_generation,claimant_kind,claim_owner_id,reservation_id,claimed_until,outcome,enqueued_at FROM channel_tracking_writeback_operations
     WHERE connection_id=$1 AND status='pending'
       AND operation_kind = ANY($2::text[])
       AND NOT EXISTS (
         SELECT 1 FROM channel_tracking_writeback_operations AS active
          WHERE active.connection_id=channel_tracking_writeback_operations.connection_id
            AND active.external_order_reference=channel_tracking_writeback_operations.external_order_reference
            AND active.status='in-flight'
       )
     ORDER BY enqueued_at,operation_id LIMIT 1 FOR UPDATE SKIP LOCKED";
pub const TAKE_SHIPPED: &str = "UPDATE channel_tracking_writeback_operations
       SET status='in-flight',revision=revision+1,attempt_id=$2,claim_generation=claim_generation+1,
           claimant_kind='connector',claim_owner_id=$3,reservation_id=$4,claimed_until=$5,
           attempt_count=attempt_count+1,first_claimed_at=COALESCE(first_claimed_at,$6),
           payload=$8::jsonb,payload_digest=$9
     WHERE operation_id=$1 AND status='pending' AND revision=$7
     RETURNING claim_generation";
/// The changes that may be taken now. Of each only what it is sorted by is read, since many may have to wait.
pub const WAITING: &str = "SELECT operation.operation_id, operation.revision, operation.channel_listing_id,
             operation.operation_kind, operation.payload->>'kind' = 'draft' AS is_draft,
             operation.payload#>'{draft,quantity}' AS quantity, operation.payload#>'{draft,price,amountMinor}' AS amount
           FROM channel_outbound_operations AS operation
           JOIN channel_outbound_lanes AS lane
             ON lane.connection_id = operation.connection_id
            AND lane.channel_listing_id = operation.channel_listing_id
           WHERE operation.connection_id = $1
             AND operation.operation_kind = ANY($4::text[])
             AND operation.status = 'pending'
             AND (operation.next_attempt_at <= $2 OR ($5 = 'manual' AND operation.staged_hold_count > 0)
               OR (operation.last_rejection_code = $7 AND ($5 = 'manual' OR $8))
               -- It waited for a newer read of Live, which has come.
               OR (operation.last_rejection_code = 'staged-liveSnapshot'
                 AND operation.staged_hold_revision = operation.revision
                 AND EXISTS (SELECT 1 FROM channel_inventory_snapshots AS live
                   WHERE live.connection_id = operation.connection_id AND live.provider_key = 'tcgplayer'
                     AND live.surface = 'live' AND live.captured_at > operation.staged_hold_at)))
             AND ($5 <> 'connector' OR NOT EXISTS (
               SELECT 1 FROM channel_outbound_operations AS pause
               WHERE pause.connection_id=$1 AND pause.status='pending' AND pause.next_attempt_at > $2
                 AND pause.last_rejection_code = ANY($6::text[])
             ))
             AND lane.blocked_operation_id IS NULL
             -- A blocked listing's last change stays queued until it wants a newer one. Claimed, it would be refused
             -- along with every other listing in the reservation, so it waits here instead.
             AND ($5 <> 'connector' OR NOT EXISTS (
               SELECT 1 FROM channels_channel_listing_links AS link
               WHERE link.connection_id=operation.connection_id AND link.listing_id=operation.listing_id
                 AND link.channel_listing_id=operation.channel_listing_id AND link.publish_state='blocked'
             ))
             -- Only the first waiting change of each listing. They are read once per query: asked for each
             -- change, the whole queue was read again every time while the server's statistics were older than a burst.
             -- As an array the server always expects few of them and looks them up by hash, whatever its statistics say.
             AND (operation.operation_id IN (SELECT unnest(ARRAY(
               SELECT DISTINCT ON (earliest.channel_listing_id) earliest.operation_id
               FROM channel_outbound_operations AS earliest
               WHERE earliest.connection_id=$1 AND earliest.status='pending'
               ORDER BY earliest.channel_listing_id, earliest.enqueued_at,
                        CASE earliest.operation_origin WHEN 'reconciliation-repair' THEN 1 ELSE 0 END,
                        earliest.operation_id
             )))) IS TRUE
             AND NOT EXISTS (
               SELECT 1 FROM channel_outbound_operations AS active
               WHERE active.connection_id = operation.connection_id
                 AND active.channel_listing_id = operation.channel_listing_id
                 AND active.status = 'in-flight'
             )
             AND operation.operation_id <> ALL($10::text[])
           -- While raises are held, those already looked at come last, the longest ago first. A lower quantity or a
           -- price behind any number of them is then found, and every one of them is looked at in turn.
           ORDER BY ($9 AND operation.last_rejection_code IS NOT DISTINCT FROM $7),
             CASE WHEN $9 AND operation.last_rejection_code = $7 THEN operation.next_attempt_at END,
             operation.enqueued_at, operation.operation_id
           LIMIT $3
           FOR UPDATE OF operation SKIP LOCKED";
/// They are looked at again in a while, because what TCGplayer shows can change.
pub const MARK: &str = "UPDATE channel_outbound_operations SET last_rejection_code=$2,staged_hold_count=0,revision=revision+1,
       next_attempt_at=$3::timestamptz+make_interval(mins=>$4)
     WHERE operation_id=ANY($1::text[]) AND status='pending'";
pub const LINKED: &str = "SELECT channel_listing_id,external_listing_id FROM channels_channel_listing_links
       WHERE connection_id=$1 AND channel_listing_id=ANY($2::text[]) AND external_listing_id IS NOT NULL";
/// What TCGplayer was seen to show of each: in the newest export of Live, by an upload of ours, and in a refused one.
pub const SEEN: &str = "WITH wanted AS (
         SELECT * FROM jsonb_to_recordset($2::jsonb) AS w(listing text,external_key text,condition text)
       ), live AS (
         SELECT snapshot_id,captured_at FROM channel_inventory_snapshots
         WHERE connection_id=$1 AND provider_key='tcgplayer' AND surface='live'
         ORDER BY snapshot_generation DESC LIMIT 1
       )
       SELECT w.listing AS channel_listing_id,r.total_quantity AS quantity,r.price_amount_minor::text AS price,
         live.captured_at AS at
       FROM wanted w CROSS JOIN live JOIN channel_inventory_snapshot_rows r
         ON r.snapshot_id=live.snapshot_id AND r.external_key=w.external_key AND r.condition_identity=w.condition
       UNION ALL
       SELECT w.listing,run.target_quantity,run.target_price_amount_minor::text,run.at
       FROM wanted w CROSS JOIN LATERAL (
         SELECT r.target_quantity,r.target_price_amount_minor,COALESCE(s.move_attempted_at,s.updated_at) AS at
         FROM channel_sync_run_rows r JOIN channel_sync_runs s ON s.run_id=r.run_id
         WHERE r.channel_listing_id=w.listing AND r.member_kind<>'refused' AND s.connection_id=$1
           AND r.external_key=w.external_key AND COALESCE(r.condition_text,'')=w.condition
           AND (s.state='applied' OR s.move_attempted_at IS NOT NULL)
         ORDER BY s.sequence DESC LIMIT 1) AS run
       UNION ALL
       SELECT o.channel_listing_id,o.shown_quantity,o.shown_price_amount_minor::text,o.shown_at
       FROM wanted w JOIN channel_outbound_operations o ON o.connection_id=$1 AND o.channel_listing_id=w.listing
         AND o.status='pending' AND o.shown_at IS NOT NULL";
/// What is sent at the quantity TCGplayer shows.
const PAYLOADS: &str = "SELECT operation_id,payload FROM channel_outbound_operations WHERE operation_id=ANY($1::text[])";
/// The claim of them all, each with an attempt of its own.
const TAKE: &str = "UPDATE channel_outbound_operations AS operation
     SET status = 'in-flight', revision = operation.revision + 1, attempt_id = taken.attempt_id,
         claim_generation = operation.claim_generation + 1, claimant_kind = 'connector',
         claim_owner_id = $2, reservation_id = $3, claimed_until = $4,
         attempt_count = operation.attempt_count + 1, first_claimed_at = COALESCE(operation.first_claimed_at, $5),
         last_rejection_code = CASE WHEN operation.last_rejection_code = ANY($6::text[]) THEN NULL
                                    ELSE operation.last_rejection_code END,
         sent_payload = taken.sent_payload, sent_payload_digest = taken.sent_digest,
         sent_claim_generation = CASE WHEN taken.sent_digest IS NOT NULL THEN operation.claim_generation + 1 END,
         no_raise_claim_generation = CASE WHEN $7::boolean THEN operation.claim_generation + 1 END
     FROM jsonb_to_recordset($1::jsonb)
       AS taken(operation_id text, revision bigint, attempt_id text, sent_payload jsonb, sent_digest text)
     WHERE operation.operation_id = taken.operation_id AND operation.status = 'pending'
       AND operation.revision = taken.revision
     RETURNING operation.operation_id, operation.attempt_id, operation.claim_generation, operation.channel_listing_id,
       operation.listing_id, operation.operation_kind, operation.listing_revision,
       operation.source_desired_state_sequence, COALESCE(operation.sent_payload, operation.payload) AS payload,
       COALESCE(operation.sent_payload_digest, operation.payload_digest) AS payload_digest,
       operation.source_occurred_at, operation.enqueued_at";

/// What an extension asks for, and until when its access lasts.
pub struct Wanted<'a> {
    pub connection: &'a str,
    pub pairing: &'a str,
    pub account: &'a str,
    /// What it can do now.
    pub kinds: Vec<&'static str>,
    pub most: i64,
    pub lease_ms: i64,
    /// What is taken has to be over before then.
    pub until: i64,
    /// It can send the buyer of a letter a message.
    pub has_letter_messages: bool,
    /// No quantity goes up before the seller's orders at TCGplayer are read.
    pub raises_wait: bool,
    /// It reads them next, so what nobody has seen at TCGplayer waits for that too.
    pub unseen_waits: bool,
}

impl Wanted<'_> {
    fn can(&self, kind: &str) -> bool {
        self.kinds.contains(&kind)
    }

    fn of(&self, kinds: &[&'static str]) -> Vec<&'static str> {
        let kinds = kinds.iter().copied();
        kinds.filter(|kind| self.can(kind)).collect()
    }
}

/// What is taken together, and until when.
struct Reservation<'a> {
    wanted: &'a Wanted<'a>,
    id: String,
    at: String,
    until: String,
    provider: Value,
}

impl Reservation<'_> {
    /// `ClaimedOperationReservation`
    fn of(&self, operations: Vec<Value>) -> Value {
        json!({
            "reservationId": self.id,
            "connectionId": self.wanted.connection,
            "providerIdentity": self.provider,
            "claimant": { "claimantKind": "connector", "claimantId": self.wanted.pairing },
            "reservedAt": self.at,
            "leaseExpiresAt": self.until,
            "operations": operations,
        })
    }
}

fn attempt() -> Result<String, Failed> {
    Ok(format!("coa_{}", grants::uuid()?))
}

const fn flag(is: bool) -> &'static str {
    if is { "true" } else { "false" }
}

/// What there was to take.
pub enum Taken {
    /// None where nothing may be taken now.
    Given(Option<Value>),
    /// The connection's own events let the extension in, but its row is not written yet, for example during a release.
    /// Nothing can be handed out until it is there, and the extension asks again.
    TooSoon,
}

impl Connector {
    /// What the connection's health was found to be stays, whatever is taken.
    pub async fn take(&self, wanted: &Wanted<'_>) -> Result<Taken, Refusal> {
        let of = [Bind::Text(wanted.account)];
        let switching = rows::all(&self.inventory, CUTOVER, &of).await?;
        let is_switching = match switching.first() {
            Some(row) => text(row, "status")? != "active",
            None => false,
        };
        let mut db = self.db.session().await?;
        db.begin().await?;
        let environment = match standing(&mut db, wanted.connection).await {
            Ok(Some(environment)) => environment,
            Ok(None) => {
                // It passes, unless what writes the rows has stopped.
                let connection = wanted.connection;
                tracing::warn!(
                    r#type = "channel-connector.too-soon",
                    connection,
                    "An extension came before its connection's row."
                );
                return finish(db, Ok(Taken::TooSoon)).await;
            }
            Err(refusal) => return finish(db, Err(refusal)).await,
        };
        let connection = wanted.connection.to_owned();
        let wakes = self.db.wakes().is_some();
        let holds = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, CHANNELS, wakes);
            let at = time::now()?;
            let stopped = held::kill_switch(&handler, &at).await?;
            let of = (connection.as_str(), TCGPLAYER);
            let (health, cutover) = (&mut ConnectionHealth, Cutover::Unbound);
            held::sources(&mut handler, health, cutover, stopped.as_ref(), of, &at).await
        };
        let (mut db, sources): (_, Result<_, Error>) = db.lend(holds).await?;
        let given = match sources {
            Ok(mut sources) => {
                sources.extend(is_switching.then_some(Source::Cutover));
                let given = given(&mut db, wanted, &environment, &sources).await;
                given.map(Taken::Given)
            }
            Err(why) => Err(unavailable(format_args!("{why:?}"))),
        };
        finish(db, given).await
    }
}

/// The environment of a connection that works, or none of one without a row. Only TCGplayer's are for an extension.
async fn standing(db: &mut Session, connection: &str) -> Result<Option<String>, Refusal> {
    let found = read_on(db, CONNECTION, &Said::all(&[connection.into()])).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    if text(row, "status")? != "active" {
        return Err(Refusal::NotAllowed);
    }
    if text(row, "provider_key")? != TCGPLAYER {
        return Err(unavailable("the connection is not one of TCGplayer's"));
    }
    Ok(Some(text(row, "environment")?.to_owned()))
}

/// `reserveClaimedOutboundOperations`. Under some holds the inventory is still read, which is how they end.
async fn given(
    db: &mut Session,
    wanted: &Wanted<'_>,
    environment: &str,
    sources: &[Source],
) -> Result<Option<Value>, Refusal> {
    let is_held = !sources.is_empty();
    let reads = reads_admitted(sources).0 && wanted.can(live_export::KIND);
    if is_held && !reads {
        return Ok(None);
    }
    let at = now();
    let until = millis(&at)? + wanted.lease_ms;
    if until >= wanted.until {
        return Ok(None);
    }
    let reservation = Reservation {
        wanted,
        id: format!("cor_{}", grants::uuid()?),
        at,
        until: iso(until)?,
        provider: json!({ "providerKey": TCGPLAYER, "environment": environment }),
    };
    if reads && let Some(export) = export(db, &reservation).await? {
        return Ok(Some(reservation.of(vec![export])));
    }
    if is_held {
        return Ok(None);
    }
    let kinds = wanted.of(&[TRACKED, UNTRACKED]);
    if !kinds.is_empty()
        && let Some(shipped) = shipped(db, &reservation, kinds).await?
    {
        return Ok(Some(reservation.of(vec![shipped])));
    }
    let kinds = wanted.of(&CHANGES);
    if kinds.is_empty() {
        return Ok(None);
    }
    let changes = changes(db, &reservation, kinds).await?;
    Ok((!changes.is_empty()).then(|| reservation.of(changes)))
}

/// `reserveLiveExport`. None where the time is too short for one.
async fn export(db: &mut Session, of: &Reservation<'_>) -> Result<Option<Value>, Refusal> {
    let connection = of.wanted.connection;
    let found = read_on(db, EXPORT, &Said::all(&[connection.into()])).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    if !live_export::is_as_asked(row) {
        return Err(unavailable(
            "an export that waits is not as it was asked for",
        ));
    }
    if !live_export::fits_lease(of.wanted.lease_ms) {
        return Ok(None);
    }
    let (operation, attempt) = (text(row, "operation_id")?, attempt()?);
    let (revision, generation) = (count(row, "revision")?, count(row, "claim_generation")?);
    let (revision, before) = (revision.to_string(), generation.to_string());
    let params = [
        operation,
        &attempt,
        of.wanted.pairing,
        &of.id,
        &of.until,
        &of.at,
        &revision,
        &before,
    ]
    .map(Said::from);
    if db.query(TAKE_EXPORT, &Said::all(&params)).await?.len() != 1 {
        return Err(unavailable("an export changed while it was taken"));
    }
    Ok(Some(json!({
        "operationId": operation,
        "attemptId": attempt,
        "claimGeneration": generation + 1,
        "connectionId": connection,
        "providerIdentity": of.provider,
        "subject": { "kind": "connection", "connectionId": connection },
        "operationKind": live_export::KIND,
        "exportId": told(row, "export_id")?,
        "scheduleGeneration": count(row, "schedule_generation")?,
        "payload": told(row, "payload")?,
        "payloadDigest": told(row, "payload_digest")?,
        "enqueuedAt": told(row, "enqueued_at")?,
    })))
}

/// `reserveTrackingWriteBack`. What is handed out stays on the row, because a report is held against that.
async fn shipped(
    db: &mut Session,
    of: &Reservation<'_>,
    kinds: Vec<&'static str>,
) -> Result<Option<Value>, Refusal> {
    let connection = of.wanted.connection;
    db.query(LOCK, &Said::all(&[connection.into()])).await?;
    let kinds = Said::list(kinds);
    let params = [connection, &kinds].map(Said::from);
    let found = read_on(db, SHIPPED, &Said::all(&params)).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    if WriteBack::read(row).is_none() {
        return Err(unavailable("how an order is sent cannot be read"));
    }
    let payload = column(row, "payload")?.as_object();
    let mut payload = payload
        .ok_or_else(|| unavailable("how an order is sent cannot be read"))?
        .clone();
    let kind = text(row, "operation_kind")?;
    if kind == UNTRACKED && !of.wanted.has_letter_messages {
        payload = write_back::without_message(payload);
    }
    let digest = write_back::digest(&payload);
    let payload = Value::Object(payload);
    let (operation, attempt) = (text(row, "operation_id")?, attempt()?);
    let revision = count(row, "revision")?.to_string();
    let stored = payload.to_string();
    let params = [
        operation,
        &attempt,
        of.wanted.pairing,
        &of.id,
        &of.until,
        &of.at,
        &revision,
        &stored,
        &digest,
    ]
    .map(Said::from);
    if db.query(TAKE_SHIPPED, &Said::all(&params)).await?.len() != 1 {
        return Err(unavailable(
            "how an order is sent changed while it was taken",
        ));
    }
    Ok(Some(json!({
        "operationId": operation,
        "attemptId": attempt,
        "claimGeneration": count(row, "claim_generation")? + 1,
        "connectionId": connection,
        "providerIdentity": of.provider,
        "subject": { "kind": "connection", "connectionId": connection },
        "operationKind": kind,
        "packageId": told(row, "package_id")?,
        "recordId": told(row, "record_id")?,
        "externalOrderReference": told(row, "external_order_reference")?,
        "payload": payload,
        "payloadDigest": digest,
        "enqueuedAt": told(row, "enqueued_at")?,
    })))
}

/// A change that waits, as far as it is sorted by it.
#[derive(Clone, Debug, PartialEq)]
struct Waiting {
    operation: String,
    revision: i64,
    listing: String,
    kind: String,
    /// The quantity and the price that a listing on sale is to have.
    draft: Option<(i64, i64)>,
    /// The quantity it is sent with instead.
    shown: Option<i64>,
}

impl Waiting {
    fn read(row: &Row) -> Result<Self, Failed> {
        let number = |name| {
            let number = column(row, name)?.as_f64().and_then(safe);
            number.ok_or_else(rows::unread)
        };
        let draft = match column(row, "is_draft")? {
            Value::Bool(true) => Some((number("quantity")?, number("amount")?)),
            _ => None,
        };
        Ok(Self {
            operation: text(row, "operation_id")?.to_owned(),
            revision: count(row, "revision")?,
            listing: text(row, "channel_listing_id")?.to_owned(),
            kind: text(row, "operation_kind")?.to_owned(),
            draft,
            shown: None,
        })
    }
}

/// What TCGplayer shows of a listing, the newest that is known.
#[derive(Clone, Debug, PartialEq)]
struct Shown {
    quantity: i64,
    amount: Option<i64>,
    at: i64,
}

/// Each listing by what it is called at TCGplayer, with what is shown of it.
type Listings = HashMap<String, (String, Option<Shown>)>;

#[derive(Debug, Default, PartialEq)]
struct Sorted {
    sent: Vec<Waiting>,
    held: Vec<String>,
    unseen: Vec<String>,
}

/// `sortHeldRaises`: what asks for more than TCGplayer shows waits, unless its price is another too. Then it is sent
/// with the quantity that is shown. One that nobody has seen there is judged by what the extension reads.
fn sorted(hold: &Held, waiting: Vec<Waiting>, listings: &Listings, unseen_waits: bool) -> Sorted {
    let mut sorted = Sorted::default();
    for mut change in waiting {
        let listing = listings.get(&change.listing);
        let shown = listing.and_then(|(external, shown)| Some((external, shown.as_ref()?)));
        match (change.draft, shown) {
            (Some(_), None) if unseen_waits => sorted.unseen.push(change.operation),
            (Some((quantity, amount)), Some((external, shown)))
                if quantity > shown.quantity && hold.names(external) =>
            {
                if shown.quantity == 0 || shown.amount == Some(amount) {
                    sorted.held.push(change.operation);
                } else {
                    change.shown = Some(shown.quantity);
                    sorted.sent.push(change);
                }
            }
            _ => sorted.sent.push(change),
        }
    }
    sorted
}

/// `readShownListings`
async fn listings(
    db: &mut Session,
    connection: &str,
    waiting: &[Waiting],
) -> Result<Listings, Failed> {
    let ids = waiting.iter().map(|change| &*change.listing);
    let ids = Said::list(ids.collect());
    let params = [connection, &ids].map(Said::from);
    let (mut listings, mut wanted) = (Listings::new(), Vec::new());
    let linked = |row: Row| {
        let listing = text(&row, "channel_listing_id")?.to_owned();
        Ok((listing, text(&row, "external_listing_id")?.to_owned()))
    };
    for (listing, external) in read_into(db, LINKED, &Said::all(&params), linked).await? {
        let Some((key, condition)) = parse(&external) else {
            continue;
        };
        wanted.push(json!({
            "listing": listing,
            "external_key": key,
            "condition": condition.unwrap_or_default(),
        }));
        listings.insert(listing, (external, None));
    }
    if wanted.is_empty() {
        return Ok(listings);
    }
    let wanted = Value::Array(wanted).to_string();
    let params = [connection, &wanted].map(Said::from);
    let seen = |row: Row| {
        let seen = Shown {
            quantity: count(&row, "quantity")?,
            amount: match column(&row, "price")? {
                Value::Null => None,
                _ => Some(count(&row, "price")?),
            },
            at: millis(text(&row, "at")?)?,
        };
        Ok((text(&row, "channel_listing_id")?.to_owned(), seen))
    };
    for (listing, seen) in read_into(db, SEEN, &Said::all(&params), seen).await? {
        if let Some((_, shown)) = listings.get_mut(&listing)
            && shown.as_ref().is_none_or(|shown| seen.at >= shown.at)
        {
            *shown = Some(seen);
        }
    }
    Ok(listings)
}

/// The changes that may be sent. They are all of the first one's kind, because one part of the extension sends them
/// together.
async fn changes(
    db: &mut Session,
    of: &Reservation<'_>,
    kinds: Vec<&'static str>,
) -> Result<Vec<Value>, Refusal> {
    let wanted = of.wanted;
    let lasting = Held::since(db, wanted.connection, &of.at).await?;
    // A read that is about to finish is no hold to show the seller, so what waits for it alone is not marked.
    let is_marked = !wanted.raises_wait || lasting.as_ref().is_some_and(Held::is_of_all);
    let hold = match wanted.raises_wait {
        true => Some(Held::of_all()),
        false => lasting,
    };
    let kinds = Said::list(kinds);
    let (mut aside, mut sent) = (Vec::new(), Vec::new());
    // Many raises can wait in front of a lower quantity or a price, so each round looks past those before it.
    for _ in 0..ROUNDS {
        let waiting = waiting(db, of, &kinds, hold.as_ref(), &aside).await?;
        let Some(hold) = hold.as_ref().filter(|_| !waiting.is_empty()) else {
            sent = waiting;
            break;
        };
        let listings = listings(db, wanted.connection, &waiting).await?;
        let sorted = sorted(hold, waiting, &listings, wanted.unseen_waits);
        if is_marked && !sorted.held.is_empty() {
            mark(db, &sorted.held, &of.at).await?;
        }
        let waits = !sorted.held.is_empty() || !sorted.unseen.is_empty();
        aside.extend(sorted.held);
        aside.extend(sorted.unseen);
        sent = sorted.sent;
        if !sent.is_empty() || !waits {
            break;
        }
    }
    sent.truncate(usize::try_from(wanted.most).unwrap_or_default());
    let Some(kind) = sent.first().map(|change| change.kind.clone()) else {
        return Ok(Vec::new());
    };
    sent.retain(|change| change.kind == kind);
    taken(db, of, &sent).await
}

/// `readCandidates`, past those that are set aside.
async fn waiting(
    db: &mut Session,
    of: &Reservation<'_>,
    kinds: &str,
    hold: Option<&Held>,
    aside: &[String],
) -> Result<Vec<Waiting>, Failed> {
    let most = match hold {
        Some(_) => of.wanted.most.max(ROUND),
        None => of.wanted.most,
    };
    let most = most.to_string();
    let for_all = Said::list(FOR_ALL.to_vec());
    let aside = Said::list(aside.iter().map(String::as_str).collect());
    let params = [
        of.wanted.connection,
        &of.at,
        &most,
        kinds,
        "connector",
        &for_all,
        RAISE_HELD,
        flag(hold.is_none_or(|hold| !hold.is_of_all())),
        flag(hold.is_some()),
        &aside,
    ]
    .map(Said::from);
    // A claim may look at thousands that it does not take.
    read_into(db, WAITING, &Said::all(&params), |row| Waiting::read(&row)).await
}

/// `markHeldRaises`
async fn mark(db: &mut Session, held: &[String], at: &str) -> Result<(), Failed> {
    let held = Said::list(held.iter().map(String::as_str).collect());
    let minutes = AGAIN_MINUTES.to_string();
    let params = [&*held, RAISE_HELD, at, &minutes].map(Said::from);
    db.query(MARK, &Said::all(&params)).await?;
    Ok(())
}

/// Takes these, and tells what each is to come to. One that is no longer as it was read ends the claim.
async fn taken(
    db: &mut Session,
    of: &Reservation<'_>,
    sent: &[Waiting],
) -> Result<Vec<Value>, Refusal> {
    let lowered = lowered(db, sent).await?;
    let mut place = HashMap::with_capacity(sent.len());
    let mut takes = Vec::with_capacity(sent.len());
    for (at, change) in sent.iter().enumerate() {
        place.insert(change.operation.as_str(), at);
        let mut take = json!({
            "operation_id": change.operation,
            "revision": change.revision,
            "attempt_id": attempt()?,
        });
        if let Some((payload, digest)) = lowered.get(&change.operation) {
            take["sent_payload"] = payload.clone();
            take["sent_digest"] = digest.as_str().into();
        }
        takes.push(take);
    }
    let takes = Value::Array(takes).to_string();
    let codes = Said::list(vec![RAISE_HELD, RECHECK]);
    let params = [
        &*takes,
        of.wanted.pairing,
        &of.id,
        &of.until,
        &of.at,
        &codes,
        flag(of.wanted.raises_wait),
    ]
    .map(Said::from);
    let claimed = read_on(db, TAKE, &Said::all(&params)).await?;
    if claimed.len() != sent.len() {
        return Err(unavailable(
            "a change of a listing changed while it was taken",
        ));
    }
    let mut told = Vec::with_capacity(claimed.len());
    for mut row in claimed {
        let at = place.get(text(&row, "operation_id")?).copied();
        told.push((at, operation(of, &mut row)?));
    }
    told.sort_by_key(|(at, _)| *at);
    Ok(told.into_iter().map(|(_, told)| told).collect())
}

/// `ClaimedOutboundOperation`
fn operation(of: &Reservation<'_>, row: &mut Row) -> Result<Value, Failed> {
    let payload = row.remove("payload").ok_or_else(rows::unread)?;
    Ok(json!({
        "operationId": told(row, "operation_id")?,
        "attemptId": told(row, "attempt_id")?,
        "claimGeneration": count(row, "claim_generation")?,
        "connectionId": of.wanted.connection,
        "providerIdentity": of.provider,
        "channelListingId": told(row, "channel_listing_id")?,
        "listingId": told(row, "listing_id")?,
        "operationKind": told(row, "operation_kind")?,
        "listingRevision": count(row, "listing_revision")?,
        "desiredStateSequence": count(row, "source_desired_state_sequence")?,
        "payload": payload,
        "payloadDigest": told(row, "payload_digest")?,
        "sourceOccurredAt": told(row, "source_occurred_at")?,
        "enqueuedAt": told(row, "enqueued_at")?,
    }))
}

/// What is sent at the quantity that is shown, with its digest.
async fn lowered(
    db: &mut Session,
    sent: &[Waiting],
) -> Result<HashMap<String, (Value, String)>, Failed> {
    let shown = sent.iter();
    let shown = shown.filter_map(|change| Some((&*change.operation, change.shown?)));
    let shown: HashMap<&str, i64> = shown.collect();
    let mut lowered = HashMap::with_capacity(shown.len());
    if shown.is_empty() {
        return Ok(lowered);
    }
    let ids = Said::list(shown.keys().copied().collect());
    for row in read_on(db, PAYLOADS, &Said::all(&[ids.as_str().into()])).await? {
        let id = text(&row, "operation_id")?;
        let quantity = shown.get(id).ok_or_else(rows::unread)?;
        let draft = column(&row, "payload")?.get("draft");
        let draft = draft.and_then(Value::as_object).ok_or_else(rows::unread)?;
        let payload = at_quantity(draft, *quantity);
        let digest = sha256(&js::identity(&payload));
        lowered.insert(id.to_owned(), (payload, digest));
    }
    Ok(lowered)
}

fn at_quantity(draft: &Map<String, Value>, quantity: i64) -> Value {
    let mut draft = draft.clone();
    draft.insert("quantity".into(), quantity.into());
    json!({ "kind": "draft", "draft": draft })
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXTERNAL: &str = "tcgplayer:3:501:9:Near Mint";

    fn change(operation: &str, draft: Option<(i64, i64)>) -> Waiting {
        Waiting {
            operation: operation.into(),
            revision: 1,
            listing: "chl_1".into(),
            kind: "update".into(),
            draft,
            shown: None,
        }
    }

    fn shown(quantity: i64, amount: Option<i64>) -> Listings {
        let shown = Shown {
            quantity,
            amount,
            at: 1,
        };
        HashMap::from([("chl_1".to_owned(), (EXTERNAL.to_owned(), Some(shown)))])
    }

    /// `sent` or `sent at <quantity>`, `held` or `unseen`.
    fn comes(hold: &Held, draft: Option<(i64, i64)>, listings: &Listings, unseen: bool) -> String {
        let sorted = sorted(hold, vec![change("cop_1", draft)], listings, unseen);
        match (&sorted.sent[..], sorted.held.len(), sorted.unseen.len()) {
            ([sent], 0, 0) => sent
                .shown
                .map_or("sent".into(), |shown| format!("sent at {shown}")),
            ([], 1, 0) => "held".into(),
            ([], 0, 1) => "unseen".into(),
            _ => "nothing".into(),
        }
    }

    #[test]
    fn only_a_raise_waits() {
        let all = Held::of_all();
        let of = |draft, listings: &Listings| comes(&all, draft, listings, false);
        let three = shown(3, Some(500));
        assert_eq!(of(Some((4, 500)), &three), "held");
        assert_eq!(of(Some((3, 500)), &three), "sent");
        assert_eq!(of(Some((2, 900)), &three), "sent");
        assert_eq!(of(None, &three), "sent");
        // Its price is sent, at the quantity that is there.
        assert_eq!(of(Some((4, 501)), &three), "sent at 3");
        assert_eq!(of(Some((4, 500)), &shown(3, None)), "sent at 3");
        // Nothing is for sale, so there is nothing to price.
        assert_eq!(of(Some((4, 501)), &shown(0, Some(500))), "held");
    }

    #[test]
    fn what_nobody_has_seen_waits_only_for_orders_that_are_read_next() {
        let all = Held::of_all();
        let unseen = HashMap::from([("chl_1".to_owned(), (EXTERNAL.to_owned(), None))]);
        for listings in [Listings::new(), unseen] {
            assert_eq!(comes(&all, Some((4, 500)), &listings, false), "sent");
            assert_eq!(comes(&all, Some((4, 500)), &listings, true), "unseen");
            assert_eq!(comes(&all, None, &listings, true), "sent");
        }
    }

    #[test]
    fn a_sale_that_is_not_recorded_holds_its_own_card() {
        let three = shown(3, Some(500));
        let of = |skus: &[&str]| comes(&Held::of_skus(skus), Some((4, 500)), &three, false);
        assert_eq!(of(&["501"]), "held");
        assert_eq!(of(&["502", ""]), "sent");
    }

    #[test]
    fn a_lower_quantity_changes_nothing_else() {
        let draft = json!({ "quantity": 4, "price": { "amountMinor": 501 }, "title": "Card" });
        let lowered = at_quantity(draft.as_object().unwrap(), 3);
        let text =
            r#"{"draft":{"price":{"amountMinor":501},"quantity":3,"title":"Card"},"kind":"draft"}"#;
        assert_eq!(js::identity(&lowered), text);
    }

    #[test]
    fn a_change_is_read_as_far_as_it_is_sorted_by() {
        let mut row = json!({
            "operation_id": "cop_1", "revision": "1", "channel_listing_id": "chl_1", "operation_kind": "update",
            "is_draft": true, "quantity": 4, "amount": 500,
        });
        let read = |row: &Value| Waiting::read(row.as_object().unwrap());
        assert_eq!(read(&row).unwrap(), change("cop_1", Some((4, 500))));
        row["quantity"] = Value::Null;
        assert!(read(&row).is_err());
        row["is_draft"] = false.into();
        assert_eq!(read(&row).unwrap(), change("cop_1", None));
    }
}
