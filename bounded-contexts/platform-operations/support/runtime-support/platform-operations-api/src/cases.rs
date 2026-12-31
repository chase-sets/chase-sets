//! A support request as its page is read, for whoever it is told to.
//! `support-requests/read-model/queries.ts`.

use crate::list::Row;
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::time::{self, Parsed};
use chase_sets_support_request_page_runner::{clock::DUE, resolution};
use serde_json::{Value, json};

/// A person has to decide between the two parties: one answered with evidence, declined an offer or
/// asked for support.
pub const CONTESTED: &str = "(escalated_by_role IN ('buyer', 'seller') \
    OR responses @> '[{\"responseType\":\"challenge-with-evidence\"}]'::jsonb \
    OR offers @> '[{\"status\":\"declined\"}]'::jsonb)";

/// The return of a request, and what decides the buyer's next step once it ended: when the order
/// arrived, and the request that took over for it.
const RETURN_SHIPPING: &str = "(SELECT jsonb_build_object( \
        'return_shipment_id', source.return_shipment_id, 'status', source.status, \
        'label_status', source.label_status, 'cost_payer', source.cost_payer, \
        'tracking_identifier', source.tracking_identifier, \
        'label_document_url', source.label_document_url, \
        'postage_amount_cents', source.postage_amount_cents, \
        'postage_currency', source.postage_currency, 'failure_reason', source.failure_reason, \
        'ship_by_deadline_at', source.ship_by_deadline_at::text, \
        'return_by_deadline_at', source.return_by_deadline_at::text, \
        'order_delivered_at', (SELECT MAX(shipment.delivered_at)::text \
            FROM support_shipment_sources shipment \
            WHERE shipment.order_id = support_request_pages.order_id), \
        'newer_request', (SELECT jsonb_build_object( \
                'support_request_id', newer.support_request_id, \
                'display_reference', newer.display_reference) \
            FROM support_request_pages AS newer \
            WHERE newer.order_id = support_request_pages.order_id \
                AND newer.support_request_id <> support_request_pages.support_request_id \
                AND newer.opened_at > support_request_pages.opened_at \
                AND newer.status <> 'cancelled' \
                AND (newer.status NOT IN ('resolved', 'closed') \
                    OR (newer.opened_by_role = 'buyer' \
                        AND COALESCE(newer.resolution->>'resolutionType', '') \
                            NOT IN ('no-action', 'support-reviewed'))) \
            ORDER BY newer.opened_at DESC, newer.support_request_id DESC LIMIT 1)) \
    FROM support_return_label_sources source \
    WHERE source.support_request_id = support_request_pages.support_request_id)";

/// `listSelect`, and `detailSelect` with `more` columns.
pub fn select(more: &str) -> String {
    format!(
        "SELECT support_request_id, display_reference, order_id, buyer_account_id, \
            seller_account_id, flow_type, status, priority, opened_by_account_id, opened_by_role, \
            opened_at::text AS opened_at, updated_at::text AS updated_at, \
            NULLIF({DUE}, 'infinity')::text AS seller_response_due_at, \
            COALESCE({DUE} = 'infinity', false) AS seller_response_paused, \
            support_review_due_at::text AS support_review_due_at, \
            seller_condition_attestation_due_at::text AS seller_condition_attestation_due_at, \
            order_return_context, affected_line_items, return_investigation, checklist, \
            pending_offer, resolution, closed_at::text AS closed_at, cancellation_reason, \
            escalated_at::text AS escalated_at, escalated_by_account_id, escalated_by_role, \
            escalation_reason, return_refund_gate_status, \
            return_delivered_at::text AS return_delivered_at, \
            return_refund_release_due_at::text AS return_refund_release_due_at, \
            return_condition_disputed_at::text AS return_condition_disputed_at, \
            remedy, remedy_approval, \
            CASE WHEN case_presentation = 'decision-pending' AND status = 'closed' THEN 'closed' \
                WHEN case_presentation = 'decision-pending' AND resolution IS NOT NULL \
                    THEN 'decision-made' \
                ELSE case_presentation END AS case_presentation, \
            (closure_eligible OR (status = 'resolved' AND remedy IS NULL)) AS closure_eligible, \
            closure_blocking_reasons, next_remedy_action, remedy_repair_guidance, \
            {RETURN_SHIPPING} AS return_shipping, {CONTESTED} AS contested{more} \
        FROM support_request_pages"
    )
}

/// `findAccountSupportRequestRecord`: the request as it is stored, where this account is its buyer or its
/// seller.
pub async fn of_party(db: &Pool, id: &str, account: &str) -> Result<Option<Row>, Failed> {
    let sql = format!(
        "{} WHERE support_request_id = $1 AND (buyer_account_id = $2 OR seller_account_id = $2)",
        select(", evidence, responses, offers")
    );
    let rows = rows::all(db, &sql, &[Bind::Text(id), Bind::Text(account)]).await?;
    Ok(rows.into_iter().next())
}

/// `withCompatibleResolution`: a decision from before cases named who was responsible has the
/// undetermined finding, and an approval whose reserve ran out has expired.
pub fn compatible(mut row: Row, now: i64) -> Result<Row, Failed> {
    if let Some(stored) = row.get("resolution").filter(|it| !it.is_null()) {
        let told = resolution::normalize(Some(stored), row.get("flow_type"));
        row.insert("resolution".into(), told.map_err(|_| rows::unread())?);
    }
    let Some(approval) = row.get_mut("remedy_approval") else {
        return Err(rows::unread());
    };
    if has_run_out(approval, now)? {
        approval["status"] = json!("expired");
        approval["reservationStatus"] = json!("expired");
        approval["reservationReasonCode"] = json!("reservation-expired");
        for (column, value) in [
            ("closure_eligible", json!(false)),
            (
                "closure_blocking_reasons",
                json!(["remedy-approval:expired"]),
            ),
            (
                "next_remedy_action",
                json!("correction:reservation-expired"),
            ),
        ] {
            row.insert(column.into(), value);
        }
    }
    Ok(row)
}

/// `remedyApprovalExpired`
fn has_run_out(approval: &Value, now: i64) -> Result<bool, Failed> {
    let of = |name: &str| approval.get(name).and_then(Value::as_str);
    if of("status") == Some("authorized") || of("reservationStatus") != Some("reserved") {
        return Ok(false);
    }
    let until = of("reservationExpiresAt").map(millis).transpose()?;
    Ok(until.is_some_and(|until| now >= until))
}

/// `Date.parse` of a time a row or a fact holds.
pub fn millis(text: &str) -> Result<i64, Failed> {
    match time::parse(text) {
        Parsed::Ms(at) => Ok(at),
        Parsed::NaN | Parsed::Unknown => Err(rows::unread()),
    }
}

/// `operatorDeadline`: the first of the times by which someone has to act.
pub fn deadline(row: &Row) -> Result<Value, Failed> {
    let columns = [
        "seller_response_due_at",
        "support_review_due_at",
        "seller_condition_attestation_due_at",
    ];
    let mut due = Vec::new();
    for text in columns
        .iter()
        .filter_map(|column| row.get(*column)?.as_str())
    {
        due.push((millis(text)?, text));
    }
    let first = due.into_iter().min_by_key(|(at, _)| *at);
    Ok(first.map(|(_, text)| text).into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_796_119_200_123;

    fn row(resolution: Value, approval: Value) -> Row {
        let row = json!({
            "flow_type": "product-damaged",
            "resolution": resolution,
            "remedy_approval": approval,
            "closure_eligible": true,
            "closure_blocking_reasons": [],
            "next_remedy_action": null,
            "contested": false,
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn a_decision_without_a_finding_gets_the_undetermined_one() {
        let told = compatible(
            row(json!({ "summary": "s", "responsibility": "" }), json!(null)),
            NOW,
        );
        assert_eq!(
            told.unwrap()["resolution"].to_string(),
            r#"{"summary":"s","responsibility":"undetermined","evidenceBasis":{"type":"legacy","reference":"support-event.pre-responsibility-resolution.v1"},"responsibilityReasonCode":"product-damaged.legacy-resolution-without-responsibility"}"#
        );
        let wrong = json!({
            "responsibility": "buyer",
            "evidenceBasis": { "type": "operator-finding", "reference": "r" },
            "responsibilityReasonCode": "product-damaged.carrier-damage",
        });
        assert_eq!(
            compatible(row(wrong, json!(null)), NOW),
            Err(rows::unread())
        );
        let none = row(json!(null), json!(null));
        assert_eq!(compatible(none.clone(), NOW), Ok(none));
    }

    #[test]
    fn an_approval_expires_with_what_was_reserved_for_it() {
        let approval = |status: &str, reserved: &str, until: Value| {
            json!({
                "terms": {},
                "status": status,
                "reservationStatus": reserved,
                "reservationExpiresAt": until,
                "reservationReasonCode": null,
            })
        };
        let at = json!("2026-12-01T10:00:00.123Z");
        let expired = compatible(
            row(json!(null), approval("approved", "reserved", at.clone())),
            NOW,
        );
        assert_eq!(
            Value::Object(expired.unwrap()).to_string(),
            r#"{"flow_type":"product-damaged","resolution":null,"remedy_approval":{"terms":{},"status":"expired","reservationStatus":"expired","reservationExpiresAt":"2026-12-01T10:00:00.123Z","reservationReasonCode":"reservation-expired"},"closure_eligible":false,"closure_blocking_reasons":["remedy-approval:expired"],"next_remedy_action":"correction:reservation-expired","contested":false}"#
        );
        for still in [
            approval("approved", "reserved", json!("2026-12-01T10:00:00.124Z")),
            approval("approved", "reserved", json!(null)),
            approval("approved", "pending", at.clone()),
            approval("authorized", "reserved", at),
        ] {
            let row = row(json!(null), still);
            assert_eq!(compatible(row.clone(), NOW), Ok(row));
        }
        let unclear = approval("approved", "reserved", json!("soon"));
        assert_eq!(
            compatible(row(json!(null), unclear), NOW),
            Err(rows::unread())
        );
    }

    #[test]
    fn the_first_deadline_is_told_as_it_is_stored() {
        let told = |seller: Value, support: Value, condition: Value| {
            let row = json!({
                "seller_response_due_at": seller,
                "support_review_due_at": support,
                "seller_condition_attestation_due_at": condition,
            });
            deadline(row.as_object().unwrap())
        };
        let at = |fraction: &str| json!(format!("2026-12-01 10:00:00{fraction}+00"));
        assert_eq!(told(json!(null), json!(null), json!(null)), Ok(json!(null)));
        assert_eq!(told(at(".5"), at(".05"), json!(null)), Ok(at(".05")));
        // Within one millisecond the first column is told.
        assert_eq!(told(json!(null), at(".5009"), at(".5001")), Ok(at(".5009")));
        assert_eq!(
            told(at(""), json!("infinity"), json!(null)),
            Err(rows::unread())
        );
    }
}
