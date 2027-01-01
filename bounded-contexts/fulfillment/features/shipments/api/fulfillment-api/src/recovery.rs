//! What became of a change to a sale's shipment whose answer was lost: `recoverShipmentMutation` in
//! `runtime.ts`, `mutation-attempt.ts` and `postage-operation-authority.ts`.

use crate::{Row, text};
use chase_sets_api_mounts::{
    Answer, Caller, Failed,
    rows::{Bind, all},
};
use chase_sets_event_store::Pool;
use chase_sets_fulfillment_order_source_runner::shipment::{Shipment, stream};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub(crate) const HISTORY: &str = "\
SELECT event_id, stream_version, global_position, event_type, tenant_id, for_account_id, payload
FROM event_store_events
WHERE stream_id = $1
ORDER BY stream_version";

/// `findPostageOperationByDigest` for a shipment, whose claim is compared with the clock that set it.
const LABEL_WORK: &str = "\
SELECT
  operation.operation_kind,
  operation.status,
  operation.closed_reason,
  operation.claim_token <> '' AND operation.claim_expires_at > now() AS is_claimed
FROM fulfillment_postage_label_operations AS operation
WHERE operation.tenant_id = $1
  AND operation.seller_account_id = $2
  AND operation.key_digest = $3
  AND operation.subject_kind = 'shipment'
  AND operation.subject_id = $4
  AND EXISTS (
    SELECT 1 FROM fulfillment_shipment_tenant_resolutions AS authority
    WHERE authority.shipment_id = operation.subject_id
      AND authority.status = 'resolved'
      AND authority.tenant_id = operation.tenant_id
      AND authority.seller_account_id = operation.seller_account_id
  )";

pub(crate) const NO_KEY: &str = "A canonical UUIDv4 Idempotency-Key is required.";
/// No shipment, or one of another tenant or seller. None of them is told from the others.
pub(crate) const UNAVAILABLE: &str = "Shipment mutation recovery is unavailable.";
pub(crate) const POISONED: &str = "Shipment mutation authority is unavailable.";
pub(crate) const CONFLICTING: &str =
    "Fulfillment mutation attempt conflicts with its immutable receipt.";
pub(crate) const FAILED: &str =
    "Something went wrong on our side. Try again, and contact support if it keeps happening.";

/// The types a finished attempt has been stored as.
pub(crate) const CLOSED: [&str; 2] = [
    "fulfillment.shipment.mutation-attempt-closed.v1",
    "fulfillment.mutation-attempt-closed.v1",
];

/// Why there is no answer, as the caller is told it.
type Said = &'static str;

/// `CANONICAL_UUID_V4_PATTERN`
pub fn is_key(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

pub async fn read(db: &Pool, caller: &Caller, shipment: &str, key: &str) -> Answer {
    let of = [&*caller.tenant_id, &*caller.account_id];
    match found(db, of, shipment, key).await {
        Ok(found) => Answer::ok(found),
        Err(said) => Answer::error(StatusCode::CONFLICT, "mutation_recovery_unavailable", said),
    }
}

/// What became of it, or what its caller is told.
pub(crate) async fn found(
    db: &Pool,
    [tenant, seller]: [&str; 2],
    shipment: &str,
    key: &str,
) -> Result<Value, Said> {
    let own = stream(shipment);
    let events = history(db, &own).await?;
    if !are_of(&events, tenant) || seller_of(&events) != Some(seller) {
        return Err(UNAVAILABLE);
    }
    let attempt = history(db, &attempt_stream(tenant, seller, key)).await?;
    let (status, receipt, command, result, actions) =
        if let Some(receipt) = receipt(&attempt, tenant, shipment)? {
            let status = receipt["resultClass"].clone();
            let actions = match status.as_str() {
                Some("failed-safe") => json!(["correct-and-new-attempt"]),
                _ => json!(["read-current-shipment"]),
            };
            let (command, response) = (&receipt["commandKind"], &receipt["response"]);
            let (command, response) = (command.clone(), response.clone());
            (status, "shipment-attempt", command, response, actions)
        } else {
            let digest = digest(tenant, seller, key);
            let work = [tenant, seller, &digest, shipment].map(Bind::Text);
            let work = all(db, LABEL_WORK, &work).await.map_err(|_| FAILED)?;
            match work.first() {
                Some(work) => {
                    let status = label_status(work)?;
                    let actions = match status {
                        "ambiguous" => json!(["read-status", "contact-support"]),
                        _ => json!(["read-current-shipment"]),
                    };
                    let kind = said(work, "operation_kind")?.into();
                    (
                        status.into(),
                        "postage-operation",
                        kind,
                        Value::Null,
                        actions,
                    )
                }
                None => {
                    let actions = json!(["refresh-status", "explicit-same-attempt-retry"]);
                    (
                        "confirming".into(),
                        "absent",
                        Value::Null,
                        Value::Null,
                        actions,
                    )
                }
            }
        };
    // Read again, and folded only now: the change may have been applied since.
    let events = history(db, &own).await?;
    let latest = events.last().ok_or(FAILED)?;
    let position = json!({
        "eventId": said(latest, "event_id")?,
        "globalPosition": said(latest, "global_position")?,
    });
    Ok(json!({
        "schemaVersion": 1,
        "shipmentId": shipment,
        "shipmentVersion": events.len(),
        "shipmentStatus": folded(&events)?.status().unwrap_or("unknown"),
        "commitReceipt": position,
        "status": status,
        "receiptKind": receipt,
        "commandKind": command,
        "result": result,
        "actions": actions,
    }))
}

/// Every event of a stream, which begins at 1 and has no gap.
async fn history(db: &Pool, stream: &str) -> Result<Vec<Row>, Said> {
    let events = stored(db, stream).await.map_err(|_| FAILED)?;
    if has_gap(&events) {
        return Err(FAILED);
    }
    Ok(events)
}

/// What is stored of a stream, in order.
pub(crate) async fn stored(db: &Pool, stream: &str) -> Result<Vec<Row>, Failed> {
    all(db, HISTORY, &[Bind::Text(stream)]).await
}

/// Whether an event is missing from a history before its last one.
pub(crate) fn has_gap(events: &[Row]) -> bool {
    let versions = events.iter().map(|event| said(event, "stream_version"));
    (1..)
        .zip(versions)
        .any(|(at, version): (usize, _)| version != Ok(at.to_string().as_str()))
}

pub(crate) fn said<'a>(row: &'a Row, column: &str) -> Result<&'a str, Said> {
    text(row, column).map_err(|_| FAILED)
}

pub(crate) fn payload(event: &Row) -> &Value {
    event.get("payload").unwrap_or(&Value::Null)
}

/// `assertCompleteHistoryTenant`
pub(crate) fn are_of(events: &[Row], tenant: &str) -> bool {
    let mut events = events.iter().peekable();
    events.peek().is_some() && events.all(|event| said(event, "tenant_id") == Ok(tenant))
}

/// Who sells what a history is of, by its first event. It is read before the rest, so that a shipment of
/// somebody else is refused alike whatever is stored for it.
pub(crate) fn seller_of(events: &[Row]) -> Option<&str> {
    payload(events.first()?)["sellerAccountId"].as_str()
}

fn folded(events: &[Row]) -> Result<Shipment, Said> {
    let mut shipment = Shipment::default();
    for event in events {
        let evolved = shipment.evolve(said(event, "event_type")?, payload(event));
        evolved.map_err(|_| FAILED)?;
    }
    Ok(shipment)
}

/// `fulfillmentMutationKeyDigest` of a shipment's change.
pub(crate) fn digest(tenant: &str, seller: &str, key: &str) -> String {
    hex(format!(
        "shipment-mutation-key/v1\n{tenant}\n{seller}\n{key}"
    ))
}

/// The SHA-256 of a text or of bytes.
pub(crate) fn hex(of: impl AsRef<[u8]>) -> String {
    let digest = Sha256::digest(of);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `fulfillmentMutationAttemptStreamId` of a shipment's change.
pub(crate) fn attempt_stream(tenant: &str, seller: &str, key: &str) -> String {
    let digest = digest(tenant, seller, key);
    format!("fulfillment.shipment-mutation-attempt-{tenant}-{seller}-{digest}")
}

/// `readFulfillmentMutationAttempt`: what the attempt with this key came to, if it was finished.
pub(crate) fn receipt<'a>(
    events: &'a [Row],
    tenant: &str,
    shipment: &str,
) -> Result<Option<&'a Value>, Said> {
    let Some(first) = events.first() else {
        return Ok(None);
    };
    let is_closed = CLOSED.contains(&said(first, "event_type")?);
    if events.len() != 1 || !is_closed || !are_of(events, tenant) {
        return Err(POISONED);
    }
    let receipt = payload(first);
    let subject = match receipt["receiptKind"].as_str() {
        Some("shipment-attempt") => &receipt["shipmentId"],
        Some("fulfillment-attempt") if receipt["subjectKind"] == "shipment" => {
            &receipt["subjectId"]
        }
        _ => &Value::Null,
    };
    if receipt["schemaVersion"].as_f64() != Some(1.0) || subject != shipment {
        return Err(CONFLICTING);
    }
    Ok(Some(receipt))
}

/// `postageOperationRecoveryStatus`
fn label_status(work: &Row) -> Result<&'static str, Said> {
    let of = |column: &str| work.get(column).unwrap_or(&Value::Null);
    Ok(match said(work, "status")? {
        "reserved" | "provider-succeeded" => "provider-pending",
        "invoking" if of("is_claimed") == true => "provider-pending",
        "invoking" | "ambiguous" => "ambiguous",
        "effect-applied" => "succeeded",
        "failed-safe" if of("closed_reason") == "active-target-conflict" => "conflict",
        "failed-safe" => "failed-safe",
        _ => return Err(FAILED),
    })
}

#[cfg(test)]
mod tests {
    use chase_sets_fulfillment_order_source_runner::shipment::CREATED;

    use super::*;

    const KEY: &str = "3f0c2a5e-1b7d-4c9a-8e21-0a1b2c3d4e5f";

    fn row(value: Value) -> Row {
        match value {
            Value::Object(row) => row,
            _ => panic!("no row"),
        }
    }

    fn event(kind: &str, payload: Value) -> Row {
        row(json!({ "event_type": kind, "tenant_id": "tnt_1", "payload": payload }))
    }

    #[test]
    fn a_key_is_a_canonical_random_uuid() {
        assert!(is_key(KEY));
        for other in [
            "",
            "3F0C2A5E-1B7D-4C9A-8E21-0A1B2C3D4E5F",
            "3f0c2a5e-1b7d-1c9a-8e21-0a1b2c3d4e5f",
            "3f0c2a5e-1b7d-4c9a-ce21-0a1b2c3d4e5f",
            "3f0c2a5e11b7d-4c9a-8e21-0a1b2c3d4e5f",
            "3f0c2a5e-1b7d-4c9a-8e21-0a1b2c3d4e5",
            "3f0c2a5e-1b7d-4c9a-8e21-0a1b2c3d4e5f ",
            "3f0c2a5e-1b7d-4c9a-8e21-0a1b2c3d4e5g",
        ] {
            assert!(!is_key(other), "{other}");
        }
    }

    /// The value is `fulfillmentMutationKeyDigest`'s for the same input.
    #[test]
    fn a_key_is_kept_as_its_digest() {
        assert_eq!(
            digest("tnt_1", "acc_1", KEY),
            "9d9bc868102cfc623fcf4e9eae4eb8bd107005cebe92653bd26862b22e9e91a3"
        );
    }

    #[test]
    fn a_finished_attempt_is_read_in_both_shapes() {
        let old =
            json!({ "schemaVersion": 1, "receiptKind": "shipment-attempt", "shipmentId": "shp_1" });
        let new = json!({ "schemaVersion": 1, "receiptKind": "fulfillment-attempt", "subjectKind": "shipment", "subjectId": "shp_1" });
        let with = |stored: &Value, field: &str, value: Value| {
            let mut stored = stored.clone();
            stored[field] = value;
            stored
        };
        for (kind, stored, said) in [
            (CLOSED[0], old.clone(), None),
            (CLOSED[1], new.clone(), None),
            (CLOSED[1], with(&new, "schemaVersion", json!(1.0)), None),
            (
                CLOSED[1],
                with(&new, "schemaVersion", json!(2)),
                Some(CONFLICTING),
            ),
            (
                CLOSED[1],
                with(&new, "subjectId", json!("shp_2")),
                Some(CONFLICTING),
            ),
            (
                CLOSED[1],
                with(&new, "subjectKind", json!("channel-fulfillment-record")),
                Some(CONFLICTING),
            ),
            (
                CLOSED[0],
                with(&old, "shipmentId", json!("shp_2")),
                Some(CONFLICTING),
            ),
            (
                CLOSED[0],
                with(&old, "receiptKind", Value::Null),
                Some(CONFLICTING),
            ),
            ("fulfillment.shipment.created", new.clone(), Some(POISONED)),
        ] {
            let events = [event(kind, stored.clone())];
            let read = receipt(&events, "tnt_1", "shp_1");
            assert_eq!(read, said.map_or(Ok(Some(&stored)), Err), "{kind} {stored}");
        }
        let twice = [event(CLOSED[1], new.clone()), event(CLOSED[1], new)];
        assert_eq!(receipt(&twice, "tnt_1", "shp_1"), Err(POISONED));
        assert_eq!(receipt(&twice[..1], "tnt_2", "shp_1"), Err(POISONED));
        assert_eq!(receipt(&[], "tnt_1", "shp_1"), Ok(None));
    }

    #[test]
    fn work_on_a_label_is_told_by_its_status() {
        let work = |status: &str, reason: Value, is_claimed: Value| {
            label_status(&row(json!({
                "status": status, "closed_reason": reason, "is_claimed": is_claimed,
            })))
        };
        for (status, told) in [
            ("reserved", "provider-pending"),
            ("provider-succeeded", "provider-pending"),
            ("ambiguous", "ambiguous"),
            ("effect-applied", "succeeded"),
            ("failed-safe", "failed-safe"),
        ] {
            assert_eq!(work(status, Value::Null, Value::Null), Ok(told), "{status}");
        }
        for (is_claimed, told) in [
            (json!(true), "provider-pending"),
            (json!(false), "ambiguous"),
            (json!(null), "ambiguous"),
        ] {
            assert_eq!(work("invoking", Value::Null, is_claimed), Ok(told));
        }
        let taken = json!("active-target-conflict");
        assert_eq!(work("failed-safe", taken, Value::Null), Ok("conflict"));
        assert_eq!(work("other", Value::Null, Value::Null), Err(FAILED));
    }

    #[test]
    fn a_history_is_its_sellers_own() {
        let created = |seller: &str| event(CREATED, json!({ "sellerAccountId": seller }));
        let events = [
            created("acc_1"),
            created("acc_2"),
            event("other", json!({})),
        ];
        assert_eq!(seller_of(&events), Some("acc_1"));
        assert_eq!(seller_of(&events[2..]), None);
        assert_eq!(seller_of(&[]), None);
        assert!(are_of(&events, "tnt_1"));
        assert!(!are_of(&events, "tnt_2"));
        assert!(!are_of(&[], "tnt_1"));
    }
}
