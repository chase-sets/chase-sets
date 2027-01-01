//! Parcels a facility waits for, those it took in, and those nobody could name: `route.ts`,
//! `runtime.ts` and `queries.ts` of `return-shipments`.

use crate::{Row, text};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// `operatorColumns`
macro_rules! returns {
    ($more:literal, $rest:literal) => {
        concat!(
            "\
SELECT
  page.return_shipment_id,
  page.remedy_id,
  page.support_request_id,
  page.order_id,
  page.outbound_shipment_id,
  page.affected_order_line_ids,
  page.return_directive,
  page.status,
  page.ship_from_snapshot,
  page.destination_snapshot,
  page.facility_id,
  page.facility_config_version,
  page.selection_policy_version,
  page.package_requirements,
  page.label_status,
  page.label_provider_reference,
  page.label_document_url,
  page.carrier_name,
  page.tracking_identifier,
  page.postage_provider_name,
  page.postage_provider_mode,
  page.postage_provider_shipment_id,
  page.postage_provider_label_id,
  page.postage_amount_cents,
  page.estimated_postage_amount_cents,
  page.postage_currency,
  page.label_failure_reason,
  page.label_failure_detail,
  page.label_refund_status,
  page.label_refund_reference,
  page.cost_payer,
  page.cost_allocation_reference,
  page.ship_by_deadline_at,
  page.return_by_deadline_at,
  page.policy_version,
  page.idempotency_key,
  page.current_exception_type,
  page.current_exception_notes,
  page.milestones,
  page.exceptions,
  page.facility_intake,
  page.intake_corrections,
  page.duplicate_intake_scan_count,
  page.requested_at,
  page.label_ready_at,
  page.label_failed_at,
  page.label_voided_at,
  page.carrier_accepted_at,
  page.delivered_at,
  page.received_at,
  page.cancelled_at,
  page.return_expired_at,
  page.updated_at",
            $more,
            "
FROM fulfillment_return_shipment_operator_pages AS page
",
            $rest
        )
    };
}

/// `listFacilityReturnIntakeQueue`
const QUEUE: &str = returns!(
    "",
    "WHERE page.facility_id = $1
  AND page.status NOT IN ('cancelled', 'expired')
ORDER BY
  CASE page.status WHEN 'delivered' THEN 0 WHEN 'received' THEN 2 ELSE 1 END,
  page.delivered_at ASC NULLS LAST,
  page.requested_at ASC,
  page.return_shipment_id ASC"
);

/// `resolveOperatorReturnShipmentForIntake`
const NAMED: &str = returns!(
    ",
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'line_id', line.line_id,
      'order_line_id', line.order_line_id,
      'item_title', line.item_title,
      'item_subtitle', line.item_subtitle,
      'product_summary', line.product_summary,
      'card_variant', sold.card_variant,
      'quantity', line.quantity
    ) ORDER BY line.line_index ASC, line.line_id ASC)
    FROM fulfillment_shipment_line_pages AS line
    LEFT JOIN fulfillment_order_source_lines AS sold
      ON sold.order_id = page.order_id AND sold.line_id = line.order_line_id
    WHERE line.shipment_id = page.outbound_shipment_id
      AND line.order_line_id IN (SELECT jsonb_array_elements_text(page.affected_order_line_ids))
  ), '[]'::jsonb) AS expected_items",
    "WHERE page.facility_id = $2
  AND (page.return_shipment_id = $1 OR page.tracking_identifier = $1)
ORDER BY page.return_shipment_id ASC
LIMIT 2"
);

/// `listUnidentifiedReturnPackages`. The weight comes as text, as node-postgres reads it.
const UNIDENTIFIED: &str = "\
SELECT
  unidentified_package_id,
  facility_id,
  station_id,
  operator_user_id,
  received_at,
  package_condition,
  seal_condition,
  measured_weight_ounces::text AS measured_weight_ounces,
  evidence,
  custody_identifier,
  notes,
  owner,
  next_action,
  return_shipment_id,
  reconciled_by_user_id,
  reconciled_at,
  reconciliation_reason,
  updated_at
FROM fulfillment_unidentified_return_package_pages
WHERE facility_id = $1
ORDER BY reconciled_at ASC NULLS FIRST, received_at ASC, unidentified_package_id ASC";

/// `getReturnIntakeMetrics`
const METRICS: &str = "\
WITH counted AS (
  SELECT
    COUNT(*) FILTER (WHERE delivered_at IS NOT NULL AND received_at IS NULL)::integer
      AS delivered_not_intaken_count,
    COALESCE(MAX(EXTRACT(EPOCH FROM (now() - delivered_at))) FILTER (WHERE received_at IS NULL), 0)::float8
      AS oldest_delivered_not_intaken_age_seconds,
    COUNT(*) FILTER (WHERE received_at IS NOT NULL)::integer AS completed_intake_count,
    COUNT(*) FILTER (
      WHERE facility_intake IS NOT NULL AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(facility_intake->'discrepancies') AS discrepancy
        WHERE discrepancy->>'type' <> 'expected'
      )
    )::integer AS discrepancy_count,
    COALESCE(SUM(duplicate_intake_scan_count), 0)::integer AS duplicate_scan_count,
    COALESCE(AVG(EXTRACT(EPOCH FROM (received_at - delivered_at)))
      FILTER (WHERE delivered_at IS NOT NULL AND received_at IS NOT NULL), 0)::float8
      AS average_intake_latency_seconds
  FROM fulfillment_return_shipment_operator_pages
  WHERE facility_id = $1
)
SELECT
  counted.*,
  CASE WHEN completed_intake_count = 0 THEN 0
    ELSE discrepancy_count::float8 / completed_intake_count END AS discrepancy_rate,
  (SELECT COUNT(*)::integer FROM fulfillment_unidentified_return_package_pages
   WHERE facility_id = $1 AND reconciled_at IS NULL) AS unidentified_package_count
FROM counted";

const HISTORY: &str = "\
SELECT stream_version, event_type, payload
FROM event_store_events
WHERE stream_id = $1
ORDER BY stream_version";

/// What can happen to a return, with the part of the event it cannot be told without.
pub(crate) const EVENTS: [(&str, Option<&str>); 14] = [
    ("requested.v1", Some("metadata")),
    ("requested.v2", Some("metadata")),
    ("label-ready.v1", None),
    ("label-purchase-failed.v1", None),
    ("label-voided.v1", None),
    ("carrier-accepted.v1", None),
    ("in-transit-recorded.v1", None),
    ("delivered.v1", None),
    ("facility-intake-completed.v1", Some("intake")),
    ("facility-intake-corrected.v1", Some("correction")),
    ("duplicate-intake-scan-observed.v1", None),
    ("cancelled.v1", None),
    ("expired.v1", None),
    ("exception-raised.v1", None),
];
pub(crate) const EVENT: &str = "fulfillment.return-shipment.";

pub(crate) const NO_FACILITY: &str = "Facility is required.";
pub(crate) const NO_IDENTIFIER: &str = "Facility and identifier are required.";

pub(crate) fn asked<'a>(query: &'a Query, name: &str) -> &'a str {
    js::trim(query.get(name).unwrap_or_default())
}

pub(crate) fn invalid(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

pub async fn queue(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let facility = asked(query, "facilityId");
    if facility.is_empty() {
        return Ok(invalid(NO_FACILITY));
    }
    Ok(Answer::ok(waiting(db, facility).await?.into()))
}

/// What a facility waits for, what it could not name, and how it does.
pub(crate) async fn waiting(db: &Pool, facility: &str) -> Result<Row, Failed> {
    let of = [Bind::Text(facility)];
    let items = all(db, QUEUE, &of).await?;
    let unidentified = all(db, UNIDENTIFIED, &of).await?;
    let metrics = all(db, METRICS, &of).await?.pop().ok_or_else(unread)?;
    Ok(Row::from_iter([
        ("items".into(), json!(items)),
        ("unidentified".into(), json!(unidentified)),
        ("metrics".into(), metrics.into()),
    ]))
}

/// `resolveOperatorReturnShipmentForIntake`: the returns of a facility that this names, but no more than two.
pub(crate) async fn named(db: &Pool, identifier: &str, facility: &str) -> Result<Vec<Row>, Failed> {
    let named = [identifier, facility].map(|text| Bind::Text(js::trim(text)));
    all(db, NAMED, &named).await
}

/// The one return a facility waits for by this id or this tracking number.
pub async fn resolve(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let (facility, identifier) = (asked(query, "facilityId"), asked(query, "identifier"));
    if facility.is_empty() || identifier.is_empty() {
        return Ok(invalid(NO_IDENTIFIER));
    }
    expected(db, facility, identifier).await
}

/// The one return, or why it is not told.
pub(crate) async fn expected(
    db: &Pool,
    facility: &str,
    identifier: &str,
) -> Result<Answer, Failed> {
    let none = |status, outcome: &str| Ok(Answer::new(status, json!({ "outcome": outcome })));
    let mut found = named(db, identifier, facility).await?;
    let shipment = match found.len() {
        0 => return none(StatusCode::NOT_FOUND, "not-found"),
        1 => found.remove(0),
        _ => return none(StatusCode::CONFLICT, "ambiguous"),
    };
    let id = text(&shipment, "return_shipment_id")?;
    let events = all(db, HISTORY, &[Bind::Text(&stream(id))]).await?;
    let version = Return::of(&events)?.version;
    Ok(Answer::ok(
        json!({ "outcome": "resolved", "shipment": shipment, "version": version }),
    ))
}

/// `returnShipmentStreamId`
pub(crate) fn stream(id: &str) -> String {
    format!("fulfillment.return-shipment-{id}")
}

/// What a return's history says of it, for its next change. One this host does not understand has none.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Return {
    /// How long the history is, which the next change must name.
    pub version: i64,
    /// As its last request names it. None where that names none, or where nobody asked for it.
    pub id: Option<Value>,
    pub remedy: Option<Value>,
    pub support_request: Option<Value>,
    /// Where it goes, as its request has it.
    pub destination: Value,
    pub stage: Stage,
    /// How it was taken in, with what was corrected since.
    pub intake: Option<Map<String, Value>>,
}

/// How far a return has come, as far as taking it in depends on that.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) enum Stage {
    #[default]
    Before,
    Received,
    Cancelled,
    Expired,
}

impl Return {
    /// Whether it has an id: a request without one leaves `undefined`, which is not null.
    pub fn is_requested(&self) -> bool {
        self.version > 0 && self.id != Some(Value::Null)
    }

    /// Whether it is of this remedy.
    pub fn is_of(&self, remedy: &str) -> bool {
        self.remedy
            .as_ref()
            .is_some_and(|remedy_of| remedy_of == remedy)
    }

    /// When it was taken in, as that was stored. None before that.
    pub fn received(&self) -> Option<&Value> {
        let received = self.intake.as_ref()?.get("receivedAt");
        Some(received.unwrap_or(&Value::Null))
    }

    /// `evolveReturnShipment`, of what is needed here.
    pub fn of(events: &[Row]) -> Result<Self, Failed> {
        let mut of = Self::default();
        for (at, event) in events.iter().enumerate() {
            let name = text(event, "event_type")?.strip_prefix(EVENT);
            let known = EVENTS.iter().find(|(known, _)| Some(*known) == name);
            let (name, needs) = known.ok_or_else(unread)?;
            let payload = event.get("payload").and_then(Value::as_object);
            let payload = payload.ok_or_else(unread)?;
            let is_whole = needs.is_none_or(|part| payload.get(part).is_some_and(Value::is_object));
            if !is_whole || text(event, "stream_version")? != (at + 1).to_string() {
                return Err(unread());
            }
            match *name {
                "requested.v1" | "requested.v2" => {
                    let said = |name: &str| payload.get(name).cloned();
                    of = Self {
                        id: said("returnShipmentId"),
                        remedy: said("remedyId"),
                        support_request: said("supportRequestId"),
                        destination: said("destinationSnapshot").unwrap_or_default(),
                        ..Self::default()
                    };
                }
                "facility-intake-completed.v1" => {
                    of.intake = payload["intake"].as_object().cloned();
                    of.stage = Stage::Received;
                }
                "facility-intake-corrected.v1" => {
                    if let Some(intake) = &mut of.intake {
                        corrected(intake, &payload["correction"])?;
                    }
                }
                "cancelled.v1" => of.stage = Stage::Cancelled,
                "expired.v1" => of.stage = Stage::Expired,
                "label-ready.v1"
                | "carrier-accepted.v1"
                | "in-transit-recorded.v1"
                | "delivered.v1" => of.stage = Stage::Before,
                _ => {}
            }
        }
        of.version = events.len() as i64;
        Ok(of)
    }
}

/// What a correction changes of how a return was taken in. What it does not name stays.
fn corrected(intake: &mut Map<String, Value>, correction: &Value) -> Result<(), Failed> {
    let change = |name: &str| correction.get(name).filter(|value| !value.is_null());
    if let Some(custody) = change("custodyIdentifier") {
        intake.insert("custodyIdentifier".into(), custody.clone());
    }
    let discrepancies = intake.get_mut("discrepancies");
    let discrepancies = discrepancies.and_then(Value::as_array_mut);
    for discrepancy in discrepancies.ok_or_else(unread)? {
        let discrepancy = discrepancy.as_object_mut().ok_or_else(unread)?;
        for name in ["owner", "nextAction"] {
            if let Some(value) = change(name) {
                discrepancy.insert(name.into(), value.clone());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(version: &str, kind: &str, payload: Value) -> Row {
        let event = json!({ "stream_version": version, "event_type": kind, "payload": payload });
        event.as_object().unwrap().clone()
    }

    #[test]
    fn a_history_that_is_understood_has_a_version() {
        let requested = || {
            let kind = "fulfillment.return-shipment.requested.v2";
            event("1", kind, json!({ "metadata": {} }))
        };
        let then =
            |version, kind, payload| version_of(&[requested(), event(version, kind, payload)]);
        fn version_of(events: &[Row]) -> Option<i64> {
            Return::of(events).ok().map(|of| of.version)
        }
        let delivered = "fulfillment.return-shipment.delivered.v1";
        let taken_in = "fulfillment.return-shipment.facility-intake-completed.v1";
        assert_eq!(version_of(&[]), Some(0));
        assert_eq!(version_of(&[requested()]), Some(1));
        assert_eq!(then("2", delivered, json!({})), Some(2));
        assert_eq!(then("2", taken_in, json!({ "intake": {} })), Some(2));
        for (version, kind, payload) in [
            ("3", delivered, json!({})),
            ("2", delivered, json!(null)),
            ("2", delivered, json!([])),
            ("2", taken_in, json!({})),
            ("2", taken_in, json!({ "intake": null })),
            ("2", "fulfillment.return-shipment.delivered.v2", json!({})),
            ("2", "fulfillment.shipment.delivered.v1", json!({})),
        ] {
            assert_eq!(then(version, kind, payload), None, "{version} {kind}");
        }
    }

    /// A return that is asked for again starts anew.
    #[test]
    fn a_return_is_what_its_last_request_and_its_intake_say() {
        let kind = |name: &str| format!("{EVENT}{name}");
        let requested = |version, payload| event(version, &kind("requested.v2"), payload);
        let named = json!({ "returnShipmentId": "rsh_1", "remedyId": "rem_1", "metadata": {} });
        let intake = json!({ "intake": { "receivedAt": "2026-12-01T00:00:00Z" } });
        let taken_in = event("2", &kind("facility-intake-completed.v1"), intake);
        let events = [
            requested("1", named.clone()),
            taken_in,
            requested("3", named),
        ];
        let of = |events: &[Row]| Return::of(events).unwrap();
        let taken = of(&events[..2]);
        assert_eq!(taken.received(), Some(&json!("2026-12-01T00:00:00Z")));
        assert_eq!(taken.stage, Stage::Received);
        assert!(taken.is_of("rem_1") && !taken.is_of("rem_2"));
        let again = of(&events);
        assert_eq!((again.received(), again.stage), (None, Stage::Before));
        assert!(taken.is_requested() && !of(&[]).is_requested());
        assert!(of(&[requested("1", json!({ "metadata": {} }))]).is_requested());
        let nobody = json!({ "returnShipmentId": null, "metadata": {} });
        assert!(!of(&[requested("1", nobody)]).is_requested());
    }

    #[test]
    fn a_correction_changes_only_what_it_names() {
        let kind = |name: &str| format!("{EVENT}{name}");
        let events = |discrepancies: Value| {
            let intake = json!({
                "custodyIdentifier": "c1", "discrepancies": discrepancies, "stationId": "s1",
            });
            let correction = json!({
                "owner": "warehouse", "nextAction": null, "custodyIdentifier": "c2",
            });
            [
                event("1", &kind("requested.v2"), json!({ "metadata": {} })),
                event(
                    "2",
                    &kind("facility-intake-completed.v1"),
                    json!({ "intake": intake }),
                ),
                event(
                    "3",
                    &kind("facility-intake-corrected.v1"),
                    json!({ "correction": correction }),
                ),
            ]
        };
        let of = Return::of(&events(
            json!([{ "owner": "a", "nextAction": "b", "type": "extra" }, {}]),
        ));
        assert_eq!(
            Value::Object(of.unwrap().intake.unwrap()).to_string(),
            concat!(
                r#"{"custodyIdentifier":"c2","discrepancies":[{"owner":"warehouse","nextAction":"b","#,
                r#""type":"extra"},{"owner":"warehouse"}],"stationId":"s1"}"#
            )
        );
        assert!(Return::of(&events(Value::Null)).is_err());
    }

    #[test]
    fn a_return_is_as_far_as_its_last_step() {
        let stage = |steps: &[&str]| {
            let events: Vec<_> = ["requested.v2"]
                .iter()
                .chain(steps)
                .zip(1..)
                .map(|(name, at)| {
                    let payload = json!({ "metadata": {}, "intake": {} });
                    event(&at.to_string(), &format!("{EVENT}{name}"), payload)
                })
                .collect();
            Return::of(&events).unwrap().stage
        };
        assert_eq!(stage(&[]), Stage::Before);
        assert_eq!(stage(&["label-ready.v1", "cancelled.v1"]), Stage::Cancelled);
        assert_eq!(stage(&["expired.v1", "label-voided.v1"]), Stage::Expired);
        assert_eq!(stage(&["delivered.v1"]), Stage::Before);
        let received = [
            "expired.v1",
            "facility-intake-completed.v1",
            "exception-raised.v1",
        ];
        assert_eq!(stage(&received), Stage::Received);
    }
}
