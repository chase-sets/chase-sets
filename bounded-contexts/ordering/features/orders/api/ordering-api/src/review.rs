//! Whether a caller may review the other side of an order: `reputation-queries.ts`. It is part of the
//! order's page and not worth failing the page for.

use crate::Row;
use chase_sets_api_mounts::{
    Caller, Failed,
    rows::{Bind, all},
};
use chase_sets_event_store::Pool;
use chase_sets_ordering_review_opportunity_runner::changed_v1;
use chase_sets_projection_runner::time::{Parsed, parse};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

/// `getOrderingOrderReviewOpportunity`
const OPPORTUNITY: &str = "\
SELECT opportunity.fact, opportunity.valid, order_page.buyer_account_id, order_page.seller_account_id,
  subject.display_name AS subject_display_name,
  (SELECT jsonb_object_agg(source_context_name, source_position::text)
     FROM ordering_order_review_opportunity_sources WHERE order_id = $1) AS source_positions,
  (EXISTS (SELECT 1 FROM event_projection_group_generations AS generation
    WHERE generation.target_context_name = 'ordering'
      AND generation.projection_name = 'ordering-order-review-opportunity-projection'
      AND generation.state = 'active')
   AND EXISTS (SELECT 1 FROM event_projection_group_revisions AS revision
     WHERE revision.target_context_name = 'ordering' AND revision.projection_name = 'ordering-order-review-opportunity-projection'
       AND revision.projection_revision = 2)
   AND (SELECT COUNT(*) = 4 FROM event_subscription_checkpoints AS checkpoint
     JOIN event_projection_recovery_markers AS recovery ON recovery.projection_kind = 'subscription'
       AND recovery.projection_key = checkpoint.checkpoint_key
       AND recovery.last_global_position >= checkpoint.last_global_position
     WHERE checkpoint.projection_name = 'ordering-order-review-opportunity-projection'
       AND checkpoint.subscription_version = 2
       AND checkpoint.source_context_name IN ('ordering', 'fulfillment', 'platform-operations', 'marketplace')
       AND (checkpoint.source_context_name <> 'marketplace' OR checkpoint.last_global_position >= opportunity.source_position)
       AND NOT EXISTS (SELECT 1 FROM event_projection_blocked_streams AS blocked
         WHERE blocked.projection_key = checkpoint.checkpoint_key
           AND blocked.state <> 'resolved'))) AS current
FROM ordering_order_pages AS order_page
JOIN ordering_order_review_opportunity_pages AS opportunity ON opportunity.order_id = order_page.order_id
LEFT JOIN ordering_account_pages AS subject ON subject.account_id = CASE
  WHEN order_page.buyer_account_id = $2 THEN order_page.seller_account_id ELSE order_page.buyer_account_id END
WHERE order_page.order_id = $1 AND $2 IN (order_page.buyer_account_id, order_page.seller_account_id)";

pub async fn outcome(db: &Pool, order: &str, caller: &Caller) -> Value {
    let may = caller.may("reputation.view") && caller.may("reputation.manage");
    let told = match may {
        true => read(db, order, &caller.account_id).await.ok().flatten(),
        false => None,
    };
    told.map_or(
        json!({ "status": "unavailable", "opportunity": null }),
        |opportunity| json!({ "status": "ready", "opportunity": opportunity }),
    )
}

async fn read(db: &Pool, order: &str, account: &str) -> Result<Option<Value>, Failed> {
    let binds = [Bind::Text(order), Bind::Text(account)];
    let rows = all(db, OPPORTUNITY, &binds).await?;
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = since.unwrap_or_default().as_millis() as i64;
    Ok(rows.first().and_then(|row| opportunity(row, account, now)))
}

/// `orderReviewOutcome`. None when what is known cannot be relied on, and null when there is nothing
/// to review.
fn opportunity(row: &Row, account: &str, now: i64) -> Option<Value> {
    let is = |field: &str| row.get(field).and_then(Value::as_bool);
    let fact = row.get("fact")?;
    if is("valid") != Some(true) || is("current") != Some(true) || !changed_v1(fact).ok()? {
        return None;
    }
    let (buyer, seller) = (
        fact["buyerAccountId"].as_str()?,
        fact["sellerAccountId"].as_str()?,
    );
    if row.get("buyer_account_id")? != buyer || row.get("seller_account_id")? != seller {
        return None;
    }
    let (role, subject, slot) = if account == buyer {
        ("buyer", seller, &fact["buyerToSeller"])
    } else if account == seller {
        ("seller", buyer, &fact["sellerToBuyer"])
    } else {
        return None;
    };
    for (source, position) in row
        .get("source_positions")?
        .as_object()
        .into_iter()
        .flatten()
    {
        let source = match source.as_str() {
            "platform-operations" => "support",
            source => source,
        };
        let known = fact["provenance"].get(source)?.as_str()?;
        if is_past(position.as_str()?, known) {
            return None;
        }
    }
    if slot.is_null() {
        return Some(Value::Null);
    }
    let state = &slot["submissionState"];
    let is_held = slot["held"] == true || state == "held";
    let is_revealed = !is_held && !slot["activeReviewRevealedAt"].is_null();
    let is_over = match parse(slot["effectiveDeadlineAt"].as_str()?) {
        Parsed::Ms(deadline) => now >= deadline,
        Parsed::NaN => false,
        Parsed::Unknown => return None,
    };
    let is_expired = !is_held
        && !is_revealed
        && slot["activeReviewId"].is_null()
        && (state == "expired" || is_over);
    Some(json!({
        "order_id": fact["orderId"],
        "subject_account_id": subject,
        "subject_display_name": row.get("subject_display_name"),
        "author_role": role,
        "eligible_at": slot["eligibleAt"],
        "active_review_id": slot["activeReviewId"],
        "active_review_revealed_at": slot["activeReviewRevealedAt"],
        "window_expires_at": slot["effectiveDeadlineAt"],
        "submission_state": match (is_held, is_expired) {
            (true, _) => "held",
            (_, true) => "expired",
            _ => "allowed",
        },
        "hold_reason": is_held.then_some("feedback-on-hold"),
        "window_expired": is_expired,
        "revealed": is_revealed,
    }))
}

/// Whether one position is above another. Neither has a leading zero.
fn is_past(position: &str, known: &str) -> bool {
    (position.len(), position) > (known.len(), known)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-02-01T00:00:00.000Z
    const DEADLINE: i64 = 1_769_904_000_000;

    fn row(changes: &[(&str, Value)]) -> Row {
        let slot = |role: &str| {
            json!({
                "authorRole": role, "eligibleAt": "2026-01-01T00:00:00.000Z",
                "effectiveDeadlineAt": "2026-02-01T00:00:00.000Z", "submissionState": "allowed",
                "held": false, "activeReviewId": null, "activeReviewRevealedAt": null,
            })
        };
        let mut row = json!({
            "fact": {
                "factSchemaVersion": 1, "orderId": "ord_1", "buyerAccountId": "acc_b",
                "sellerAccountId": "acc_s", "generation": "3", "sourceGeneration": "g",
                "provenance": { "ordering": "10", "fulfillment": "9", "support": "0", "marketplace": "7" },
                "generatedAt": "2026-01-01T00:00:00.000Z",
                "buyerToSeller": slot("buyer"), "sellerToBuyer": null,
            },
            "valid": true, "buyer_account_id": "acc_b", "seller_account_id": "acc_s",
            "subject_display_name": "Seller", "source_positions": { "ordering": "9", "platform-operations": "0" },
            "current": true,
        });
        for (path, value) in changes {
            *row.pointer_mut(path).unwrap() = value.clone();
        }
        match row {
            Value::Object(row) => row,
            _ => unreachable!(),
        }
    }

    fn told(account: &str, now: i64, changes: &[(&str, Value)]) -> Option<Value> {
        opportunity(&row(changes), account, now)
    }

    #[test]
    fn each_side_reads_its_own_part() {
        assert_eq!(
            told("acc_b", DEADLINE - 1, &[]).unwrap(),
            json!({
                "order_id": "ord_1", "subject_account_id": "acc_s", "subject_display_name": "Seller",
                "author_role": "buyer", "eligible_at": "2026-01-01T00:00:00.000Z", "active_review_id": null,
                "active_review_revealed_at": null, "window_expires_at": "2026-02-01T00:00:00.000Z",
                "submission_state": "allowed", "hold_reason": null, "window_expired": false, "revealed": false,
            })
        );
        assert_eq!(told("acc_s", 0, &[]), Some(Value::Null));
        assert_eq!(told("acc_x", 0, &[]), None);
    }

    #[test]
    fn a_window_ends_unless_a_review_is_held_or_there_is_one() {
        let state = |now: i64, changes: &[(&str, Value)]| {
            let told = told("acc_b", now, changes).unwrap();
            let state = told["submission_state"].as_str().unwrap().to_owned();
            (
                state,
                told["window_expired"] == true,
                told["revealed"] == true,
            )
        };
        let of = |state: &str, is_expired, is_revealed| (state.to_owned(), is_expired, is_revealed);
        let review = ("/fact/buyerToSeller/activeReviewId", json!("rev_1"));
        let revealed = json!("2026-01-05T00:00:00.000Z");
        let revealed = ("/fact/buyerToSeller/activeReviewRevealedAt", revealed);
        let held = ("/fact/buyerToSeller/held", json!(true));
        let expired = ("/fact/buyerToSeller/submissionState", json!("expired"));
        assert_eq!(state(DEADLINE, &[]), of("expired", true, false));
        assert_eq!(state(0, &[expired]), of("expired", true, false));
        assert_eq!(
            state(DEADLINE, std::slice::from_ref(&review)),
            of("allowed", false, false)
        );
        let both = [review.clone(), revealed.clone()];
        assert_eq!(state(DEADLINE, &both), of("allowed", false, true));
        assert_eq!(
            state(DEADLINE, &[review, revealed, held]),
            of("held", false, false)
        );
    }

    #[test]
    fn what_cannot_be_relied_on_is_not_told() {
        for change in [
            ("/valid", json!(false)),
            ("/current", json!(false)),
            ("/fact", Value::Null),
            ("/fact/generation", json!("0")),
            ("/buyer_account_id", json!("acc_other")),
            ("/source_positions/ordering", json!("11")),
            ("/source_positions/platform-operations", json!("1")),
            ("/source_positions", json!({ "pricing": "1" })),
        ] {
            assert_eq!(
                told("acc_b", 0, std::slice::from_ref(&change)),
                None,
                "{change:?}"
            );
        }
        assert!(told("acc_b", 0, &[("/source_positions", Value::Null)]).is_some());
        assert!(!is_past("9", "10") && !is_past("10", "10") && is_past("100", "99"));
    }
}
