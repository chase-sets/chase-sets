//! What a seller could change about their prices, and where one of their requests about it stands: the
//! reads of `recommendations/api/route.ts` and of `read-model/queries.ts` beside it.

use crate::{counted, snapshot};
use chase_sets_api_mounts::{
    Answer, Failed, Page, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type};
use http::StatusCode;
use serde_json::{Value, json};

pub const NOT_FOUND: &str = "Recommendation not found.";
pub const JOB_NOT_FOUND: &str = "Recommendation job not found.";

const COUNT: &str =
    "SELECT COUNT(*) AS count FROM pricing_recommendation_pages WHERE seller_account_id = $1";

/// Amounts are told as numbers.
const RECOMMENDATIONS: &str = "SELECT recommendation_id, catalog_catalog_item_id, seller_account_id, action_type, status, \
        listing_id, inventory_item_id, catalog_item_title, catalog_item_language_code, catalog_item_subtitle, \
        catalog_item_status, to_jsonb(market_price_amount) AS market_price_amount, market_currency, \
        market_signal_type, market_observed_at, to_jsonb(current_price_amount) AS current_price_amount, \
        current_price_currency_code, to_jsonb(recommended_list_amount) AS recommended_list_amount, \
        recommendation_reason, quantity_cap, applied_listing_id, last_error, recommendation_published_at, \
        stock_on_hand_quantity, stock_reserved_quantity, active_listing_count, \
        to_jsonb(lowest_listing_price_amount) AS lowest_listing_price_amount, active_offer_count, \
        to_jsonb(highest_offer_price_amount) AS highest_offer_price_amount, committed_order_quantity, \
        delivered_quantity, returned_quantity, updated_at \
    FROM pricing_recommendation_feed WHERE seller_account_id = $1";

/// What can be done now about the prices of one card, with amounts as the table writes them.
const OF_A_CARD: &str = "SELECT recommendation_id, catalog_catalog_item_id, seller_account_id, action_type, status, \
        listing_id, inventory_item_id, catalog_item_title, catalog_item_language_code, catalog_item_subtitle, \
        catalog_item_status, market_price_amount::text AS market_price_amount, market_currency, \
        market_signal_type, market_observed_at, current_price_amount::text AS current_price_amount, \
        current_price_currency_code, recommended_list_amount::text AS recommended_list_amount, \
        recommendation_reason, quantity_cap, applied_listing_id, last_error, recommendation_published_at, \
        stock_on_hand_quantity, stock_reserved_quantity, active_listing_count, \
        lowest_listing_price_amount::text AS lowest_listing_price_amount, active_offer_count, \
        highest_offer_price_amount::text AS highest_offer_price_amount, committed_order_quantity, \
        delivered_quantity, returned_quantity, updated_at, COUNT(*) OVER()::integer AS total_count \
    FROM pricing_recommendation_feed \
    WHERE seller_account_id = $1 AND catalog_catalog_item_id = $2 AND status IN ('proposed', 'failed') \
    ORDER BY CASE WHEN status = 'proposed' THEN 0 ELSE 1 END, updated_at DESC, recommendation_id DESC \
    LIMIT $3 OFFSET $4";

/// A request is told of by what was asked for. Which queue it waits in is the workers' own.
const JOB: &str = "SELECT job_id, payload->>'action' AS job_kind, status, progress, result, error_message, \
        created_at, started_at, completed_at, updated_at \
    FROM pricing_recommendation_jobs WHERE job_id = $1 AND payload->>'accountId' = $2";

/// `GET /account/recommendations`
pub async fn all(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let page = match Page::held(query, 50.0, 250.0) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let account = Bind::Text(account);
    let total = rows::all(db, COUNT, &[account]).await?.pop();
    let total = counted(&total.ok_or_else(rows::unread)?, "count")?;
    let sql = format!(
        "{RECOMMENDATIONS} ORDER BY updated_at DESC, recommendation_id DESC LIMIT $2 OFFSET $3"
    );
    let of = [account, Bind::Whole(page.limit), Bind::Whole(page.offset)];
    let items = rows::all(db, &sql, &of).await?;
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": total, "count": count }),
    ))
}

/// `recommendAccountPrice`: those of one card, and how many there are. A page past the last of them says none.
pub async fn of_a_card(
    db: &Pool,
    account: &str,
    card: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let page = match Page::held(query, 10.0, 50.0) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let of = [
        Bind::Text(account),
        Bind::Text(card),
        Bind::Whole(page.limit),
        Bind::Whole(page.offset),
    ];
    let mut items = rows::all(db, OF_A_CARD, &of).await?;
    let first = items.first().map(|row| counted(row, "total_count"));
    let total = first.transpose()?.unwrap_or(0);
    for item in &mut items {
        item.shift_remove("total_count");
    }
    Ok(Answer::ok(json!({ "items": items, "total": total })))
}

/// `GET /account/recommendations/{id}`
pub async fn one(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let sql = format!("{RECOMMENDATIONS} AND recommendation_id = $2");
    let found = rows::all(db, &sql, &[Bind::Text(account), Bind::Text(id)]).await?;
    let told = found.into_iter().next().map(Value::Object);
    Ok(told.map_or_else(|| missing(NOT_FOUND), Answer::ok))
}

/// A job of the account, as its seller sees it.
pub async fn found(db: &Pool, account: &str, id: &str) -> Result<Option<Value>, Failed> {
    let found = rows::all(db, JOB, &[Bind::Text(id), Bind::Text(account)]).await?;
    Ok(found.first().map(snapshot))
}

/// `GET /account/recommendation-jobs/{jobId}`
pub async fn job(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let told = found(db, account, id).await?;
    Ok(told.map_or_else(|| missing(JOB_NOT_FOUND), Answer::ok))
}

/// Whether an account has a recommendation, as far as its feed knows.
pub async fn is_of(session: &mut Session, account: &str, id: &str) -> Result<bool, DbError> {
    let sql = format!("{RECOMMENDATIONS} AND recommendation_id = $2");
    let of: [Param<'_>; 2] = [(&account, Type::TEXT), (&id, Type::TEXT)];
    Ok(!session.query(&sql, &of).await?.is_empty())
}

pub fn missing(message: &str) -> Answer {
    Answer::error(StatusCode::NOT_FOUND, "not_found", message)
}
