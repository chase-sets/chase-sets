//! The owner of a stream or a predicate, and the reservations others made on what it was: a decision in
//! another database rests on it until its request is committed or aborted. A write closes the key first,
//! and meets no reservation, or has the open ones settled before it is made once more.
//!
//! The rules of a request's binding are also in `predicate.rs` of `native-projection-runner`, which does
//! the same for the native worker over its own connections.

use crate::{
    Failure,
    transaction::{self, bound, execute, rows},
};
use chase_sets_event_store::{Pool, Row, Session, Type, column};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) const LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('owner_stream:' || $1::text, 0))";
/// `beginOwnerStreamInvalidationInTransaction`: a generation that is not finished stays as it is. The
/// next one holds the reservations that are open now.
pub(crate) const OPEN: &str = "INSERT INTO event_owner_stream_invalidations AS intent \
    (owner_stream_id, generation, status, affected_reservation_ids, created_at, updated_at) \
    VALUES ($1, 1, 'PENDING', ARRAY(SELECT reservation_id FROM event_owner_stream_reservations \
        WHERE owner_stream_id = $1 AND status = 'OPEN' ORDER BY reservation_id), now(), now()) \
    ON CONFLICT (owner_stream_id) DO UPDATE SET generation = intent.generation + 1, status = EXCLUDED.status, \
        affected_reservation_ids = EXCLUDED.affected_reservation_ids, updated_at = EXCLUDED.updated_at \
    WHERE intent.status = 'APPLIED'";
/// Whether every reservation of a generation has a final outcome.
macro_rules! settled {
    () => {
        "NOT EXISTS (SELECT 1 FROM unnest(intent.affected_reservation_ids) AS affected (id) \
            WHERE NOT EXISTS (SELECT 1 FROM event_owner_stream_reservations AS reservation \
                WHERE reservation.reservation_id = affected.id AND reservation.status = 'RELEASED' \
                    AND reservation.release_status IN ('COMMITTED', 'ABORTED')))"
    };
}
/// `applyOwnerStreamInvalidationInTransaction`
pub(crate) const APPLY: &str = concat!(
    "UPDATE event_owner_stream_invalidations AS intent SET status = 'APPLIED', updated_at = now() \
    WHERE intent.owner_stream_id = $1 AND intent.status <> 'APPLIED' AND ",
    settled!()
);
pub(crate) const IS_SETTLED: &str = concat!(
    "SELECT intent.status = 'APPLIED' OR ",
    settled!(),
    " FROM event_owner_stream_invalidations AS intent WHERE intent.owner_stream_id = $1 AND intent.generation = $2"
);
pub(crate) const INTENT: &str = "SELECT generation, status, affected_reservation_ids \
    FROM event_owner_stream_invalidations WHERE owner_stream_id = $1";
pub(crate) const REQUEST_ABORT: &str = "UPDATE event_owner_stream_invalidations \
    SET status = 'ABORT-REQUESTED', updated_at = now() WHERE owner_stream_id = $1";
pub(crate) const RESERVATIONS: &str = "SELECT reservation_id, operation_id, owner_stream_id, purpose, \
    resource_key, consumer_store_id, consumer_incarnation, request_id, seal_version, store_incarnation, target, \
    command_fingerprint FROM event_owner_stream_reservations WHERE reservation_id = ANY($1::text[]) \
    AND status = 'OPEN' ORDER BY reservation_id";
pub(crate) const TERMINAL_LOCK: &str = "SELECT pg_advisory_xact_lock(\
    hashtextextended('request_terminal:' || $1::text || ':' || $2::text, 0))";
pub(crate) const TERMINAL: &str = "SELECT status, binding FROM event_request_terminals \
    WHERE consumer_store_id = $1 AND request_id = $2 AND EXISTS (SELECT 1 FROM event_configuration_store_identity \
        WHERE singleton = true AND store_id = $1 AND incarnation = $3) FOR UPDATE";
pub(crate) const ABORT: &str = "UPDATE event_request_terminals SET status = 'ABORTED', updated_at = now() \
    WHERE consumer_store_id = $1 AND request_id = $2 AND status = 'OPEN'";
pub(crate) const RELEASE: &str = "UPDATE event_owner_stream_reservations \
    SET status = 'RELEASED', release_status = $2, released_at = now() WHERE reservation_id = $1 AND status = 'OPEN'";

const NOT_OPENED: Failure = Failure::Conflict("Owner-stream invalidation has not been opened.");
const MOVED: Failure = Failure::Conflict("Invalidation generation changed during settlement.");
/// `assertText`'s limit, in UTF-16 units.
const TEXT_MAX: usize = 512;
/// `Number.MAX_SAFE_INTEGER`
const SAFE_INTEGER_MAX: f64 = 9_007_199_254_740_991.0;
/// The longest window an exact preparation may span.
const WINDOW_MS: i64 = 60_000;

/// The keys once each, in the order everybody locks them in.
pub(crate) fn ordered(keys: &[String]) -> Vec<String> {
    let mut keys = keys.to_vec();
    js::sort(&mut keys);
    keys.dedup();
    keys
}

async fn lock(session: &mut Session, keys: &[String]) -> Result<(), Failure> {
    bound(session).await?;
    for key in keys {
        rows(session, LOCK, &[(key as _, Type::TEXT)]).await?;
    }
    Ok(())
}

/// Closes the keys in the transaction of the write, and answers with those that somebody still has a
/// reservation on, in the order of their names. Their caller rolls back what it wrote, keeps their
/// generation with [`open`], settles them with [`drive`] and writes once more.
pub async fn close(session: &mut Session, keys: &[String]) -> Result<Vec<String>, Failure> {
    let keys = ordered(keys);
    lock(session, &keys).await?;
    let mut reserved = Vec::new();
    for key in keys {
        let of = [(&key as _, Type::TEXT)];
        execute(session, OPEN, &of).await?;
        if execute(session, APPLY, &of).await? != 1 {
            reserved.push(key);
        }
    }
    Ok(reserved)
}

/// Opens the next generation of the keys. Until it is applied nobody can reserve them.
pub async fn open(session: &mut Session, keys: &[String]) -> Result<(), Failure> {
    let keys = ordered(keys);
    lock(session, &keys).await?;
    for key in &keys {
        execute(session, OPEN, &[(key as _, Type::TEXT)]).await?;
    }
    Ok(())
}

/// Settles the generation of a key that was opened and committed, and says whether it can be applied
/// now: `driveInvalidation` without its last step. Its caller holds no transaction in either database.
pub async fn drive(owner: &Pool, consumer: Option<&Pool>, key: &str) -> Result<bool, Failure> {
    let generation = settle(owner, consumer, key).await?;
    transaction::run(owner, async |session| {
        rows(session, LOCK, &[(&key as _, Type::TEXT)]).await?;
        let of = [(&key as _, Type::TEXT), (&generation as _, Type::INT8)];
        let rows = rows(session, IS_SETTLED, &of).await?;
        Ok(column(rows.first().ok_or(MOVED)?, 0)?)
    })
    .await
}

/// `settleOriginalTerminals`: each open reservation of the generation takes the outcome of its request,
/// which is aborted when it has none. One whose request cannot be read, or does not know it, stays open
/// and in the way. Answers with the generation.
pub(crate) async fn settle(
    owner: &Pool,
    consumer: Option<&Pool>,
    key: &str,
) -> Result<i64, Failure> {
    let (generation, status, members) = transaction::run(owner, async |session| {
        let of = [(&key as _, Type::TEXT)];
        rows(session, LOCK, &of).await?;
        let intents = rows(session, INTENT, &of).await?;
        let intent = intents.first().ok_or(NOT_OPENED)?;
        let generation: i64 = column(intent, 0)?;
        let status: String = column(intent, 1)?;
        let members: Vec<String> = column(intent, 2)?;
        if status != "APPLIED" {
            execute(session, REQUEST_ABORT, &of).await?;
        }
        Ok((generation, status, members))
    })
    .await?;
    let Some(consumer) = consumer.filter(|_| status != "APPLIED") else {
        return Ok(generation);
    };
    let reservations = transaction::run(owner, async |session| {
        rows(session, RESERVATIONS, &[(&members as _, Type::TEXT_ARRAY)]).await
    })
    .await?;
    for reservation in reservations.iter().filter_map(Reservation::read) {
        // Nothing of the owner is locked while the request is asked for.
        let outcome = transaction::run(consumer, async |session| {
            finalise(session, &reservation).await
        });
        // What is not known stays in the way.
        let Ok(Some(outcome)) = outcome.await else {
            continue;
        };
        transaction::run(owner, async |session| {
            let of = [
                (&reservation.id as _, Type::TEXT),
                (&outcome as _, Type::TEXT),
            ];
            execute(session, RELEASE, &of).await
        })
        .await?;
    }
    Ok(generation)
}

/// What became of the request a reservation is for, after aborting one that is open. None when no
/// request owns it.
async fn finalise(
    session: &mut Session,
    reservation: &Reservation,
) -> Result<Option<&'static str>, Failure> {
    let of = [
        (&reservation.store as _, Type::TEXT),
        (&reservation.request as _, Type::TEXT),
        (&reservation.incarnation as _, Type::TEXT),
    ];
    rows(session, TERMINAL_LOCK, &of[..2]).await?;
    let terminals = rows(session, TERMINAL, &of).await?;
    let Some(terminal) = terminals.first() else {
        return Ok(None);
    };
    let status: String = column(terminal, 0)?;
    let binding: Value = column(terminal, 1)?;
    if !owns(&binding, &reservation.input) {
        return Ok(None);
    }
    Ok(match status.as_str() {
        "COMMITTED" => Some("COMMITTED"),
        "ABORTED" => Some("ABORTED"),
        "OPEN" => (execute(session, ABORT, &of[..2]).await? == 1).then_some("ABORTED"),
        _ => None,
    })
}

/// A stored reservation, with `reservationInput` of it.
struct Reservation {
    id: String,
    store: String,
    incarnation: String,
    request: String,
    input: Value,
}

impl Reservation {
    /// None for one that cannot be read, which stays in the way.
    fn read(row: &Row) -> Option<Self> {
        let text = |at: usize| column::<String>(row, at).ok();
        let (id, store, incarnation, request) = (text(0)?, text(5)?, text(6)?, text(7)?);
        let version: i64 = column(row, 8).ok()?;
        let target: Value = column(row, 10).ok()?;
        let input = json!({
            "reservationId": id,
            "operationId": text(1)?,
            "ownerStreamId": text(2)?,
            "purpose": text(3)?,
            "resourceKey": text(4)?,
            "consumer": { "storeId": store, "incarnation": incarnation, "requestId": request },
            "seal": { "version": version, "storeIncarnation": text(9)? },
            "target": target,
            "commandFingerprint": text(11)?,
        });
        Some(Self {
            id,
            store,
            incarnation,
            request,
            input,
        })
    }
}

/// `terminalOwnsReservation`, which first asserts the whole binding.
fn owns(binding: &Value, reservation: &Value) -> bool {
    let reservation = js::identity(reservation);
    let is_it = |member: &Value| js::identity(member) == reservation;
    is_whole(binding) && members(binding).iter().any(is_it)
}

fn members(binding: &Value) -> &[Value] {
    let members = binding["reservations"].as_array();
    members.map_or(&[], Vec::as_slice)
}

/// `assertRequestTerminalBinding`
fn is_whole(binding: &Value) -> bool {
    let members = members(binding);
    let ids: HashSet<_> = members
        .iter()
        .filter_map(|member| member["reservationId"].as_str())
        .collect();
    let texts = [
        "consumerStoreId",
        "consumerIncarnation",
        "requestId",
        "commandFingerprint",
    ];
    texts.iter().all(|name| is_text(&binding[*name]))
        && has_window(binding)
        && !ids.is_empty()
        && ids.len() == members.len()
        && members.iter().all(|member| belongs(member, binding))
}

/// Whether a member is a whole reservation, and of the request of the binding.
fn belongs(member: &Value, binding: &Value) -> bool {
    let texts = [
        "reservationId",
        "operationId",
        "ownerStreamId",
        "purpose",
        "resourceKey",
    ];
    let version = member["seal"]["version"].as_f64();
    let is_safe = |it: f64| it.fract() == 0.0 && (0.0..=SAFE_INTEGER_MAX).contains(&it);
    texts.iter().all(|name| is_text(&member[*name]))
        && is_text(&member["seal"]["storeIncarnation"])
        && version.is_some_and(is_safe)
        && member["consumer"]["storeId"] == binding["consumerStoreId"]
        && member["consumer"]["incarnation"] == binding["consumerIncarnation"]
        && member["consumer"]["requestId"] == binding["requestId"]
        && member["commandFingerprint"] == binding["commandFingerprint"]
        && match (member.get("target"), binding.get("target")) {
            (Some(member), Some(binding)) => js::identity(member) == js::identity(binding),
            _ => false,
        }
}

/// `assertText`
fn is_text(value: &Value) -> bool {
    let fits = |text: &str| (1..=TEXT_MAX).contains(&js::length(text)) && !text.contains('\0');
    value.as_str().is_some_and(fits)
}

/// The times of a preparation. One in a form that `time::parse` does not read is refused, so the
/// reservation stays in the way.
fn has_window(binding: &Value) -> bool {
    // The time, and whether it is written as `toISOString` writes it.
    let at = |name: &str| {
        let text = binding[name].as_str()?;
        match time::parse(text) {
            Parsed::Ms(ms) => Some((ms, time::iso(ms).as_deref() == Some(text))),
            Parsed::NaN | Parsed::Unknown => None,
        }
    };
    let Some((end, ends_exact)) = at("preparationDeadline") else {
        return false;
    };
    let fits = |(start, starts_exact): (i64, bool)| {
        starts_exact && ends_exact && start < end && end - start <= WINDOW_MS
    };
    binding.get("preparationNotBefore").is_none() || at("preparationNotBefore").is_some_and(fits)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reservation(id: &str) -> Value {
        json!({
            "reservationId": id, "operationId": "op", "ownerStreamId": "predicate:x", "purpose": "p",
            "resourceKey": "predicate:x", "consumer": { "storeId": "s", "incarnation": "i", "requestId": "r" },
            "seal": { "version": 3, "storeIncarnation": "o" }, "target": { "b": 1, "a": [1.5, null] },
            "commandFingerprint": "f",
        })
    }

    fn binding() -> Value {
        json!({
            "consumerStoreId": "s", "consumerIncarnation": "i", "requestId": "r", "commandFingerprint": "f",
            "target": { "a": [1.5, null], "b": 1 }, "reservations": [reservation("1"), reservation("2")],
            "preparationDeadline": "2026-01-01T00:01:00.000Z", "preparationNotBefore": "2026-01-01T00:00:00.000Z",
        })
    }

    #[test]
    fn a_request_owns_the_reservations_it_names() {
        assert!(owns(&binding(), &reservation("2")));
        assert!(!owns(&binding(), &reservation("3")));
        let mut other = reservation("2");
        other["seal"]["version"] = json!(4);
        assert!(!owns(&binding(), &other));
    }

    #[test]
    fn a_binding_that_is_not_whole_owns_nothing() {
        for (path, value) in [
            ("/consumerStoreId", json!("")),
            ("/requestId", json!("x".repeat(513))),
            ("/commandFingerprint", json!("g")),
            ("/target/b", json!(2)),
            ("/reservations/0/reservationId", json!("2")),
            ("/reservations/0/seal/version", json!(-1)),
            ("/reservations/0/seal/version", json!(0.5)),
            ("/reservations/0/consumer/requestId", json!("q")),
            ("/reservations/0/purpose", json!("a\0")),
            ("/preparationDeadline", json!("soon")),
            ("/preparationDeadline", json!("2026-01-01T00:01:00Z")),
            ("/preparationDeadline", json!("2026-01-01T00:01:00.001Z")),
            ("/preparationNotBefore", json!("2026-01-01T00:01:00.000Z")),
        ] {
            let mut binding = binding();
            *binding.pointer_mut(path).unwrap() = value;
            assert!(!owns(&binding, &reservation("2")), "{path}");
        }
        let mut legacy = binding();
        legacy
            .as_object_mut()
            .unwrap()
            .remove("preparationNotBefore");
        legacy["preparationDeadline"] = json!("2026-01-01T00:01:00Z");
        assert!(owns(&legacy, &reservation("2")));
        let mut none = binding();
        none["reservations"] = json!([]);
        assert!(!is_whole(&none));
    }

    #[test]
    fn keys_are_locked_once_and_as_javascript_sorts_them() {
        let keys = ["b", "a", "\u{ff5e}", "\u{1f0a1}", "a"].map(str::to_owned);
        assert_eq!(ordered(&keys), ["a", "b", "\u{1f0a1}", "\u{ff5e}"]);
    }
}
