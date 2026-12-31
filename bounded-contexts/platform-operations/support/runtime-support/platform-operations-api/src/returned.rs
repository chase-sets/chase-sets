//! What support decided about an item that came back, and what its seller had said of it:
//! `domain/return-decision.ts` and `read-model/return-label-cost.ts` of `support-requests`.

use crate::{
    NAME,
    decisions::{self, money},
    list::{kept_private, not_found},
    operators,
    participants::is_id,
    parties::NOT_FOUND,
    saying::Stop,
    steps::{self, DISPUTED, OPENED},
};
use chase_sets_api_mounts::{Answer, Failed, rows};
use chase_sets_event_store::{Pool, Session, Stored, Type, column};
use chase_sets_support_request_page_runner::{
    deadlines::{Case, cents},
    order_refund::Paid,
    value::{self, is},
};
use serde_json::{Value, json};

const DECIDED: &str = "support.support-request.return-decided";

/// `getBuyerReturnLabelCents`: the postage of the return label that comes off the buyer's refund, and
/// whether the rows can miss a label. One statement, so the rows and their state are read together.
pub const LABEL: &str = concat!(
    "SELECT
       (CASE WHEN label.cost_payer = 'buyer' THEN COALESCE(label.postage_amount_cents, 0) ELSE 0 END)::bigint AS label_cents,
       ",
    rows_incomplete!(),
    "
       OR EXISTS (
         SELECT 1
         FROM event_projection_blocked_streams AS stopped
         WHERE stopped.projection_key = ANY($4::text[])
           AND stopped.state IN ('blocked', 'retrying')
           AND (label.return_shipment_id IS NULL
             OR stopped.stream_id = 'fulfillment.return-shipment-' || label.return_shipment_id)
       ) AS label_unknown
     FROM (SELECT 1) AS one
     LEFT JOIN support_return_label_sources AS label ON label.support_request_id = $1"
);
pub const LABEL_SOURCE: &str = "support-return-label-source-projection";
pub const LABEL_CHECKPOINT: &str = "support-return-label-source-projection:fulfillment:v1";

/// `GET /support-requests/{id}/return-decision` for one of the parties, and without one
/// `GET /support-requests/ops/{id}/return-decision`.
pub async fn decision(db: &Pool, id: &str, party: Option<&str>) -> Result<Answer, Failed> {
    let told = saying_of(db, id, party).await;
    let told = told.map(|told| told.map_or_else(|| not_found(NOT_FOUND), Answer::ok));
    crate::saying::answered(told).map(kept_private)
}

async fn saying_of(db: &Pool, id: &str, party: Option<&str>) -> Result<Option<Value>, Stop> {
    if !is_id("sup", id) {
        return Ok(None);
    }
    let mut session = db.session().await?;
    let events = operators::history(&mut session, id).await?;
    let most = match party {
        Some(_) => None,
        None => most(&mut session, id, &events).await?,
    };
    let events: Vec<_> = events
        .iter()
        .map(|one| (&*one.kind, &one.payload))
        .collect();
    Ok(view(&events, party, most))
}

/// `projectReturnDecision`. Neither text is on the page of the case. Only support reads the amount and who
/// decided.
fn view(events: &[(&str, &Value)], party: Option<&str>, most: Option<String>) -> Option<Value> {
    let last = |kind: &str| {
        let event = events.iter().rev().find(|(its, _)| *its == kind);
        event.map(|(_, payload)| *payload)
    };
    let opened = last(OPENED)?;
    let is_theirs = |party: &str| {
        let mut parties = ["buyerAccountId", "sellerAccountId"].iter();
        parties.any(|name| is(opened.get(*name), party))
    };
    if !party.is_none_or(is_theirs) {
        return None;
    }
    let part = |kind: &str, names: &[&str]| {
        let payload = last(kind)?;
        let members: Vec<_> = names
            .iter()
            .map(|name| (*name, payload.get(*name)))
            .collect();
        Some(value::object(&members))
    };
    let objection = part(DISPUTED, &["reason", "disputedAt"]);
    let names = [
        "outcome",
        "refundAmount",
        "reason",
        "decidedAt",
        "decidedByAccountId",
    ];
    Some(match party {
        Some(_) => json!({ "objection": objection, "decision": part(DECIDED, &names[..4]) }),
        None => json!({
            "objection": objection,
            "decision": part(DECIDED, &names),
            "maximumRefundAmount": most,
        }),
    })
}

/// `maximumReturnRefund`: what a full refund of the return would pay the buyer now. None while that is not
/// known, and where no refund waits for the return.
async fn most(session: &mut Session, id: &str, events: &[Stored]) -> Result<Option<String>, Stop> {
    let mut case = Case::new();
    for event in events {
        steps::follow(&mut case, &event.kind, &event.payload)?;
    }
    let is_waiting = [
        "awaiting-return-delivery",
        "awaiting-return-inspection",
        "return-condition-disputed",
    ]
    .contains(&case.gate);
    let order = case.order.and_then(Value::as_str);
    let Some(order) = order.filter(|order| !order.is_empty() && is_waiting) else {
        return Ok(None);
    };
    let paid = decisions::paid(session, order).await?;
    let label = label(session, id).await?;
    let Some(label) = label else {
        return Ok(None);
    };
    let left = match paid {
        Paid::Unknown => return Ok(None),
        Paid::Unrecorded => None,
        Paid::Known(basis) => Some(basis.paid - basis.refunded),
    };
    let decided = match case.resolution.get("refundAmount") {
        None | Some(Value::Null) => None,
        Some(amount) => {
            let amount = amount.as_str().and_then(cents);
            Some(amount.ok_or_else(rows::unread)?)
        }
    };
    Ok(at_most(decided, left, label))
}

/// `maximumReturnRefundAmount`: the amount the case was decided with or what is left of the order, whichever
/// is less, without the label.
fn at_most(decided: Option<i64>, left: Option<i64>, label: i64) -> Option<String> {
    let most = decided.into_iter().chain(left).min()?;
    Some(money((most - label).max(0)))
}

/// None while the rows can miss a label.
async fn label(session: &mut Session, id: &str) -> Result<Option<i64>, Stop> {
    let checkpoints = &[LABEL_CHECKPOINT][..];
    let rows = session
        .query(
            LABEL,
            &[
                (&id, Type::TEXT),
                (&NAME, Type::TEXT),
                (&LABEL_SOURCE, Type::TEXT),
                (&checkpoints, Type::TEXT_ARRAY),
            ],
        )
        .await?;
    let row = rows.first().ok_or_else(rows::unread)?;
    let (cents, is_unknown): (i64, bool) = (column(row, 0)?, column(row, 1)?);
    Ok((!is_unknown).then_some(cents))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opened() -> Value {
        json!({ "buyerAccountId": "acc_b", "sellerAccountId": "acc_s" })
    }

    #[test]
    fn a_party_reads_what_was_said_and_support_also_who_decided() {
        let dispute =
            json!({ "reason": "Bent.", "disputedAt": "2026-12-01T10:00:00.000Z", "x": 1 });
        let decided = json!({
            "decidedByAccountId": "acc_op", "outcome": "partial", "refundAmount": "4.00",
            "reason": "Both.", "decidedAt": "2026-12-02T10:00:00.000Z",
        });
        let opened = opened();
        let events = [(OPENED, &opened), (DISPUTED, &dispute), (DECIDED, &decided)];
        for party in ["acc_b", "acc_s"] {
            let told = view(&events, Some(party), None).unwrap();
            assert_eq!(
                told.to_string(),
                r#"{"objection":{"reason":"Bent.","disputedAt":"2026-12-01T10:00:00.000Z"},"decision":{"outcome":"partial","refundAmount":"4.00","reason":"Both.","decidedAt":"2026-12-02T10:00:00.000Z"}}"#
            );
        }
        assert_eq!(view(&events, Some("acc_other"), None), None);
        let told = view(&events, None, Some("5.00".into())).unwrap();
        assert_eq!(told["decision"]["decidedByAccountId"], "acc_op");
        assert_eq!(told["maximumRefundAmount"], "5.00");
    }

    #[test]
    fn a_case_without_either_says_so_and_one_nobody_opened_is_not_there() {
        let told = view(&[(OPENED, &opened())], None, None).unwrap();
        assert_eq!(
            told.to_string(),
            r#"{"objection":null,"decision":null,"maximumRefundAmount":null}"#
        );
        assert_eq!(view(&[], None, None), None);
    }

    #[test]
    fn the_most_is_the_least_of_what_was_decided_and_what_is_left() {
        let of = |decided, left, label| at_most(decided, left, label);
        assert_eq!(of(Some(1000), Some(1500), 0), Some("10.00".into()));
        assert_eq!(of(Some(1000), Some(700), 450), Some("2.50".into()));
        assert_eq!(of(Some(1000), None, 450), Some("5.50".into()));
        assert_eq!(of(None, Some(300), 450), Some("0.00".into()));
        assert_eq!(of(Some(1000), Some(-100), 0), Some("0.00".into()));
        assert_eq!(of(None, None, 0), None);
    }

    /// Both ask in the same words whether the rows of a projection can miss something.
    #[test]
    fn a_label_is_unknown_for_the_same_reasons_as_a_payment() {
        let asked = |sql: &'static str| {
            let (_, rest) = sql.split_once("(NOT EXISTS (").unwrap();
            rest.split_once("OR EXISTS (\n         SELECT").unwrap().0
        };
        use chase_sets_support_request_page_runner::order_refund::REFUND_BASIS;
        assert_eq!(asked(LABEL), asked(REFUND_BASIS));
    }
}
