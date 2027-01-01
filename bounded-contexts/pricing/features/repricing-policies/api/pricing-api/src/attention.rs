//! What a seller's repricing needs from them: `getRepricingAttentionSummary` of
//! `repricing-engine/api/activity.ts`.

use crate::{Row, counted, history, invalid, policy};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use serde_json::{Value, json};

const FLOOR: &str = "SELECT count(*)::integer AS count FROM pricing_repricing_listing_outcomes \
    WHERE seller_account_id = $1 AND floor_binding_since <= $2::timestamptz - make_interval(days => $3::integer)";

const PAUSED: &str = "SELECT count(*)::integer AS count FROM pricing_repricing_policy_listing_pauses AS pause \
    JOIN pricing_repricing_policies AS policy ON policy.policy_id = pause.policy_id \
    WHERE policy.seller_account_id = $1 AND pause.resumed_at IS NULL";

/// Of the last day alone: a listing that sold or left its policy keeps its last outcome for good.
const NOTIFY: &str = "SELECT count(*)::integer AS count FROM pricing_repricing_listing_outcomes \
    WHERE seller_account_id = $1 AND trace->>'skipReason' = 'terminal-notify-only' \
        AND evaluated_at > $2::timestamptz - interval '1 day' AND evaluated_at <= $2::timestamptz";

const BUDGET: &str = "SELECT policy_id AS \"policyId\", count(*)::integer AS count \
    FROM pricing_repricing_listing_outcomes \
    WHERE seller_account_id = $1 AND trace->>'skipReason' = 'budget-exhausted' \
        AND evaluated_at >= date_trunc('day', $2::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' \
        AND evaluated_at < (($2::timestamptz AT TIME ZONE 'UTC')::date + 1)::timestamp AT TIME ZONE 'UTC' \
    GROUP BY policy_id ORDER BY policy_id";

const HALT: &str = "SELECT engaged FROM pricing_repricing_halts WHERE seller_account_id = $1";

const FROZEN: &str = "SELECT jsonb_build_object('catalogItemId', catalog_catalog_item_id, 'productId', product_id) AS \"productKey\", \
        count(*)::integer AS \"listingCount\", max(frozen_until) AS \"frozenUntil\" \
    FROM pricing_repricing_listing_outcomes WHERE seller_account_id = $1 AND frozen_until > $2::timestamptz \
    GROUP BY catalog_catalog_item_id, product_id ORDER BY catalog_catalog_item_id, product_id";

/// `GET /account/repricing-policies/attention-summary`. It is of the whole account, so a request
/// that asks for a part of it is refused.
pub async fn summary(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    if query.names().next().is_some() {
        return Ok(invalid());
    }
    let now = now();
    let mut told = waiting(db, account, &now).await?;
    let halt = rows::all(db, HALT, &[Bind::Text(account)]).await?;
    let engaged = halt.first().and_then(|row: &Row| row.get("engaged"));
    told["haltEngaged"] = engaged.unwrap_or(&Value::Bool(false)).clone();
    Ok(Answer::ok(told))
}

/// The same for the seller's attention queue, which is told of a halt from its own events: it says so as
/// soon as the halt is stored.
pub async fn summary_at(db: &Pool, account: &str, now: &str) -> Result<Value, Failed> {
    let mut told = waiting(db, account, now).await?;
    let halt = history::halt(&mut db.session().await?, account).await?;
    told["haltEngaged"] = halt
        .state
        .get("engaged")
        .cloned()
        .unwrap_or(Value::Bool(false));
    Ok(told)
}

async fn waiting(db: &Pool, account: &str, now: &str) -> Result<Value, Failed> {
    let days = policy::alert_days(db, now).await?;
    let (account, now) = (Bind::Text(account), Bind::Text(now));
    let floor = count(db, FLOOR, &[account, now, Bind::Whole(days)]).await?;
    let paused = count(db, PAUSED, &[account]).await?;
    let notify = count(db, NOTIFY, &[account, now]).await?;
    let budget = rows::all(db, BUDGET, &[account, now]).await?;
    let frozen = rows::all(db, FROZEN, &[account, now]).await?;
    Ok(json!({
        "floorBinding": floor,
        "pausedForMissingInput": paused,
        "notifyRequested": notify,
        "budgetExhaustedToday": budget,
        "haltEngaged": null,
        "frozenProducts": frozen,
    }))
}

async fn count(db: &Pool, sql: &str, binds: &[Bind<'_>]) -> Result<i64, Failed> {
    let rows = rows::all(db, sql, binds).await?;
    counted(rows.first().ok_or_else(rows::unread)?, "count")
}
