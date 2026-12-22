//! The owner predicates a write must close first: the one Marketplace's event
//! store closes before it writes a listing, and any a handler names for a write
//! of its own (`Handler::predicate_write`). An exact repricing request reserves
//! what it decided on, and a write that changes it must first settle that
//! reservation: the request either committed already or never will.
//!
//! The incumbent's `withOwnerPredicateWrite` rolls the write back, settles, and
//! writes once more. Here the fact rolls back, `settle` runs on the pass's own
//! sessions, and the fact is applied again (see `Error::Unsettled`).
//!
//! A request's terminal is looked for in the target's own database, as
//! Marketplace's `consumerPool` is its own pool, unless the projection says its
//! source holds them (`Projection::SOURCE_TERMINALS`). The predicates the
//! Catalog and Pricing event stores enrol are not ported: an append that needs
//! one is refused.
use super::{Error, Handler, append::Decided};
use crate::{
    js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::collections::HashSet;
use tokio_postgres::{Client, Row, Statement, types::ToSql};

const LISTING_STREAM: &str = "marketplace.listing-";
/// `listingPredicateEvents`.
const LISTING_EVENTS: [&str; 9] = [
    "marketplace.listing.created",
    "marketplace.listing.price-updated",
    "marketplace.listing.quantity-cap-updated",
    "marketplace.listing.published",
    "marketplace.listing.paused",
    "marketplace.listing.auto-unlisted",
    "marketplace.listing.operator-unlisted",
    "marketplace.listing.withdrawn",
    "marketplace.listing.channel-activated",
];
const ITEM_STREAM: &str = "catalog.item-";
const ITEM_EVENTS: [&str; 2] = [
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
];
const POLICY_EVENTS: [&str; 2] = [
    "platform-policy.document.created",
    "platform-policy.document.revised",
];
/// `repricingEnginePolicy.policyKey`, the one policy Pricing enrols. Every
/// context keeps its own policies in these events.
const ENROLLED_POLICY: &str = "pricing.repricing-engine";

/// `boundStep`, for the rest of the open transaction.
const BOUND: &str =
    "SELECT set_config('statement_timeout', '5s', true), set_config('lock_timeout', '5s', true)";
const OWNER_LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('owner_stream:' || $1::text, 0))";
/// `beginOwnerStreamInvalidationInTransaction`: an unfinished generation stays
/// as it is. Otherwise the next one records the reservations open now.
const OPEN_INTENT: &str = "INSERT INTO event_owner_stream_invalidations AS intent (owner_stream_id, generation, status, affected_reservation_ids, created_at, updated_at) VALUES ($1, 1, 'PENDING', ARRAY(SELECT reservation_id FROM event_owner_stream_reservations WHERE owner_stream_id = $1 AND status = 'OPEN' ORDER BY reservation_id), now(), now()) ON CONFLICT (owner_stream_id) DO UPDATE SET generation = intent.generation + 1, status = EXCLUDED.status, affected_reservation_ids = EXCLUDED.affected_reservation_ids, updated_at = EXCLUDED.updated_at WHERE intent.status = 'APPLIED'";
/// `applyOwnerStreamInvalidationInTransaction`: nothing while a recorded
/// reservation has no final outcome.
const APPLY_INTENT: &str = "UPDATE event_owner_stream_invalidations AS intent SET status = 'APPLIED', updated_at = now() WHERE intent.owner_stream_id = $1 AND intent.status <> 'APPLIED' AND NOT EXISTS (SELECT 1 FROM unnest(intent.affected_reservation_ids) AS affected (id) WHERE NOT EXISTS (SELECT 1 FROM event_owner_stream_reservations AS reservation WHERE reservation.reservation_id = affected.id AND reservation.status = 'RELEASED' AND reservation.release_status IN ('COMMITTED', 'ABORTED')))";

const BEGIN: &str = "BEGIN; SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '5s'; SET LOCAL idle_in_transaction_session_timeout = '8s'";
const REQUEST_ABORT: &str = "UPDATE event_owner_stream_invalidations SET status = 'ABORT-REQUESTED', updated_at = now() WHERE owner_stream_id = $1 AND status <> 'APPLIED' RETURNING affected_reservation_ids";
const OPEN_RESERVATIONS: &str = "SELECT reservation_id, operation_id, owner_stream_id, purpose, resource_key, consumer_store_id, consumer_incarnation, request_id, seal_version, store_incarnation, target, command_fingerprint FROM event_owner_stream_reservations WHERE reservation_id = ANY($1::text[]) AND status = 'OPEN' ORDER BY reservation_id";
const TERMINAL_LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended('request_terminal:' || $1::text || ':' || $2::text, 0))";
const TERMINAL: &str = "SELECT status, binding FROM event_request_terminals WHERE consumer_store_id = $1 AND request_id = $2 AND EXISTS (SELECT 1 FROM event_configuration_store_identity WHERE singleton = true AND store_id = $1 AND incarnation = $3) FOR UPDATE";
const ABORT_TERMINAL: &str = "UPDATE event_request_terminals SET status = 'ABORTED', updated_at = now() WHERE consumer_store_id = $1 AND request_id = $2 AND status = 'OPEN'";
const RELEASE: &str = "UPDATE event_owner_stream_reservations SET status = 'RELEASED', release_status = $2, released_at = now() WHERE reservation_id = $1 AND status = 'OPEN'";

/// `assertText`'s limit, in UTF-16 units.
const TEXT_MAX: usize = 512;
/// `Number.MAX_SAFE_INTEGER`.
const SAFE_INTEGER_MAX: f64 = 9_007_199_254_740_991.0;
/// The longest window an exact preparation may span.
const WINDOW_MS: i64 = 60_000;

/// The predicate an append closes, if its event store enrols one for it.
pub(super) fn key(stream: &str, events: &[Decided]) -> Result<Option<String>, Error> {
    let writes = |kinds: &[&str]| events.iter().any(|event| kinds.contains(&event.kind));
    let policy = events.iter().any(|event| {
        POLICY_EVENTS.contains(&event.kind) && event.payload["policyKey"] == ENROLLED_POLICY
    });
    if (stream.starts_with(ITEM_STREAM) && writes(&ITEM_EVENTS)) || policy {
        return Err(Error::State);
    }
    Ok(stream
        .strip_prefix(LISTING_STREAM)
        .filter(|_| writes(&LISTING_EVENTS))
        .map(|listing| named("repricing-listing", &[listing])))
}

/// `ownerPredicateKey`.
fn named(kind: &str, parts: &[&str]) -> String {
    let parts: Vec<&str> = std::iter::once(kind).chain(parts.iter().copied()).collect();
    format!("predicate:{}", js::stringify(&json!(parts)))
}

impl Handler<'_> {
    /// `enrollOwnerPredicateWriteInTransaction` for one key. Its lock holds
    /// until the group's transaction ends, so no request can reserve the
    /// listing before the append commits.
    pub(super) async fn enrol(&mut self, key: &str) -> Result<(), Error> {
        self.rows(BOUND, &[]).await?;
        self.rows(OWNER_LOCK, &[&key]).await?;
        self.run(OPEN_INTENT, &[&key]).await?;
        if self.run(APPLY_INTENT, &[&key]).await? == 1 {
            return Ok(());
        }
        self.leave_unsettled(key);
        Err(Error::Unsettled)
    }

    /// The incumbent's `withOwnerPredicateWrite` around one statement a handler
    /// makes to its own table: the lock of the predicate `kind` over `parts`,
    /// the statement, and, only if it changed a row, the enrolment. Returns the
    /// rows changed. A predicate an open request reserved is
    /// `Error::Unsettled`, as for an append.
    pub async fn predicate_write(
        &mut self,
        kind: &str,
        parts: &[&str],
        statement: &Statement,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<u64, Error> {
        let key = named(kind, parts);
        self.rows(OWNER_LOCK, &[&key]).await?;
        let changed = self.execute(statement, params).await?;
        if changed > 0 {
            self.enrol(&key).await?;
        }
        Ok(changed)
    }
}

/// `settleOriginalTerminals` after the write that needed it has rolled back.
/// The closed generation is committed first, so no new request can reserve the
/// listing. Then each open reservation takes the outcome of its request, which
/// is aborted if it has none yet. A reservation whose request cannot be read
/// or matched stays open and blocking, as in the incumbent.
///
/// `client` holds the predicate and its reservations, `terminals` the requests:
/// one session for both, or the target's and the source's.
///
/// Each step is a transaction of its own and never holds the predicate's lock
/// while it takes a request's. Any error but `Drain` leaves no transaction open.
pub(super) async fn settle(
    client: &Client,
    terminals: &Client,
    active: &dyn Fn() -> bool,
    key: &str,
) -> Result<(), Error> {
    begin(client, active).await?;
    let closed = close(client, key).await;
    for reservation in end(client, closed).await? {
        begin(terminals, active).await?;
        let outcome = finalise(terminals, &reservation).await;
        let outcome = match end(terminals, outcome).await {
            Ok(Some(outcome)) => outcome,
            Err(Error::Drain) => return Err(Error::Drain),
            Ok(None) | Err(_) => continue,
        };
        begin(client, active).await?;
        let released = client
            .execute(RELEASE, &[&reservation.id, &outcome])
            .await
            .map_err(|_| Error::Database);
        end(client, released).await?;
    }
    Ok(())
}

async fn begin(client: &Client, active: &dyn Fn() -> bool) -> Result<(), Error> {
    if !active() {
        return Err(Error::Lease);
    }
    client.batch_execute(BEGIN).await.map_err(|_| Error::Drain)
}

/// Commits a step that succeeded and rolls back one that failed.
async fn end<T>(client: &Client, step: Result<T, Error>) -> Result<T, Error> {
    let sql = if step.is_ok() { "COMMIT" } else { "ROLLBACK" };
    client.batch_execute(sql).await.map_err(|_| Error::Drain)?;
    step
}

/// Records the closed generation and reads the reservations it still waits on.
async fn close(client: &Client, key: &str) -> Result<Vec<Reservation>, Error> {
    let failed = |_| Error::Database;
    client
        .query_one(OWNER_LOCK, &[&key])
        .await
        .map_err(failed)?;
    client.execute(OPEN_INTENT, &[&key]).await.map_err(failed)?;
    let members: Vec<String> = client
        .query_one(REQUEST_ABORT, &[&key])
        .await
        .and_then(|row| row.try_get(0))
        .map_err(failed)?;
    let rows = client
        .query(OPEN_RESERVATIONS, &[&members])
        .await
        .map_err(failed)?;
    Ok(rows.iter().filter_map(reservation).collect())
}

/// The final status of the request a reservation belongs to, after aborting one
/// still open. `None` when no terminal of that request owns the reservation.
async fn finalise(
    client: &Client,
    reservation: &Reservation,
) -> Result<Option<&'static str>, Error> {
    let failed = |_| Error::Database;
    let Reservation {
        store,
        incarnation,
        request,
        ..
    } = reservation;
    client
        .query_one(TERMINAL_LOCK, &[store, request])
        .await
        .map_err(failed)?;
    let Some(row) = client
        .query_opt(TERMINAL, &[store, request, incarnation])
        .await
        .map_err(failed)?
    else {
        return Ok(None);
    };
    let status: String = row.try_get(0).map_err(failed)?;
    let binding: Value = row.try_get(1).map_err(failed)?;
    if !owns(&binding, &reservation.input) {
        return Ok(None);
    }
    match status.as_str() {
        "COMMITTED" => Ok(Some("COMMITTED")),
        "ABORTED" => Ok(Some("ABORTED")),
        "OPEN" => {
            let aborted = client
                .execute(ABORT_TERMINAL, &[store, request])
                .await
                .map_err(failed)?;
            (aborted == 1)
                .then_some(Some("ABORTED"))
                .ok_or(Error::State)
        }
        _ => Ok(None),
    }
}

/// One stored reservation, with `reservationInput` of it.
struct Reservation {
    id: String,
    store: String,
    incarnation: String,
    request: String,
    input: Value,
}

/// `None` for a target JSON this port cannot read, which stays blocking.
fn reservation(row: &Row) -> Option<Reservation> {
    let text = |at: usize| row.try_get::<_, String>(at).ok();
    let id = text(0)?;
    let store = text(5)?;
    let incarnation = text(6)?;
    let request = text(7)?;
    let input = json!({
        "reservationId": id,
        "operationId": text(1)?,
        "ownerStreamId": text(2)?,
        "purpose": text(3)?,
        "resourceKey": text(4)?,
        "consumer": { "storeId": store, "incarnation": incarnation, "requestId": request },
        "seal": { "version": row.try_get::<_, i64>(8).ok()?, "storeIncarnation": text(9)? },
        "target": row.try_get::<_, Value>(10).ok()?,
        "commandFingerprint": text(11)?,
    });
    Some(Reservation {
        id,
        store,
        incarnation,
        request,
        input,
    })
}

/// `terminalOwnsReservation`, which first asserts the whole binding.
fn owns(binding: &Value, reservation: &Value) -> bool {
    valid(binding)
        && members(binding)
            .iter()
            .any(|member| same(member, reservation))
}

fn members(binding: &Value) -> &[Value] {
    binding["reservations"]
        .as_array()
        .map_or(&[], Vec::as_slice)
}

/// Whether `assertRequestTerminalBinding` accepts a stored binding.
fn valid(binding: &Value) -> bool {
    let ids: HashSet<_> = members(binding)
        .iter()
        .filter_map(|member| member["reservationId"].as_str())
        .collect();
    let named = [
        "consumerStoreId",
        "consumerIncarnation",
        "requestId",
        "commandFingerprint",
    ];
    named.iter().all(|name| text(&binding[*name]))
        && windowed(binding)
        && !ids.is_empty()
        && ids.len() == members(binding).len()
        && members(binding)
            .iter()
            .all(|member| belongs(member, binding))
}

/// Whether one member is a valid reservation input of the binding's request.
fn belongs(member: &Value, binding: &Value) -> bool {
    let named = [
        "reservationId",
        "operationId",
        "ownerStreamId",
        "purpose",
        "resourceKey",
    ];
    let version = member["seal"]["version"].as_f64();
    named.iter().all(|name| text(&member[*name]))
        && text(&member["seal"]["storeIncarnation"])
        && version.is_some_and(|v| v.fract() == 0.0 && (0.0..=SAFE_INTEGER_MAX).contains(&v))
        && member["consumer"]["storeId"] == binding["consumerStoreId"]
        && member["consumer"]["incarnation"] == binding["consumerIncarnation"]
        && member["consumer"]["requestId"] == binding["requestId"]
        && member["commandFingerprint"] == binding["commandFingerprint"]
        && match (member.get("target"), binding.get("target")) {
            (Some(ours), Some(theirs)) => same(ours, theirs),
            _ => false,
        }
}

/// `assertText`.
fn text(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|text| (1..=TEXT_MAX).contains(&js::length(text)) && !text.contains('\0'))
}

/// The binding's preparation times. A deadline in a form `time::parse` does not
/// evaluate is refused, so its reservation stays blocking.
fn windowed(binding: &Value) -> bool {
    // The time, and whether it is written as `toISOString` writes it.
    let at = |name: &str| match time::parse(binding[name].as_str()?) {
        Parsed::Ms(ms) => Some((ms, time::iso(ms).as_deref() == binding[name].as_str())),
        Parsed::NaN | Parsed::Unknown => None,
    };
    let Some((end, exact)) = at("preparationDeadline") else {
        return false;
    };
    if binding.get("preparationNotBefore").is_none() {
        return true;
    }
    matches!(at("preparationNotBefore"),
        Some((start, true)) if exact && start < end && end - start <= WINDOW_MS)
}

/// Whether two JSON values have one `reservationIdentity`: numbers are doubles
/// and key order does not count.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(name, a)| b.get(name).is_some_and(|b| same(a, b)))
        }
        _ => a == b,
    }
}

#[cfg(test)]
#[path = "predicate_tests.rs"]
mod tests;
