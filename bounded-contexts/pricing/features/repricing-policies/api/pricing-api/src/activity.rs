//! What repricing last made of each listing of a policy: `listRepricingActivity` of
//! `repricing-engine/api/activity.ts`, the names of `activity-listings.ts`, and what a crossed
//! shipping threshold brought, of `shipping-benefit.ts`.

use crate::{Row, invalid, limit, refused, text};
use chase_sets_api_mounts::{
    Answer, Failed, Query, money,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// `RepricingEvaluationSkipReason`, each of which is a filter.
const SKIPS: [&str; 16] = [
    "within-tolerance",
    "anchor-chain-exhausted",
    "terminal-hold",
    "no-wrapper-rule",
    "terminal-pause",
    "terminal-notify-only",
    "currency-input-incomplete-or-mismatched",
    "budget-exhausted",
    "manual-edit-conflict",
    "domain-no-op",
    "policy-precondition-failed",
    "spiral-breaker-frozen",
    "resume-hysteresis",
    "repause-cooldown",
    "command-error",
    "hopeless-forecast-hold",
];
/// The other filters, with what each asks of a listing.
const OTHERS: [(&str, &str); 4] = [
    ("changed", "outcome.trace->>'outcome' = 'changed'"),
    (
        "paused-for-missing-input",
        "pause.listing_id IS NOT NULL AND pause.resumed_at IS NULL",
    ),
    ("floor-binding", "outcome.floor_binding_since IS NOT NULL"),
    ("spiral-breaker", "outcome.frozen_until > $3::timestamptz"),
];

/// `activityFilterSql`
pub fn filters() -> impl Iterator<Item = (&'static str, String)> {
    let skips = SKIPS.iter().map(|&skip| {
        let sql = format!("outcome.trace->>'skipReason' = '{skip}'");
        (skip, sql)
    });
    let others = OTHERS.iter().map(|&(name, sql)| (name, sql.to_owned()));
    others.chain(skips)
}

const POLICY: &str = "SELECT policy_id FROM pricing_repricing_policies WHERE policy_id = $1 AND seller_account_id = $2";

const FROM: &str = "FROM pricing_repricing_listing_outcomes AS outcome \
    LEFT JOIN pricing_repricing_policy_listing_pauses AS pause \
        ON pause.listing_id = outcome.listing_id AND pause.policy_id = outcome.policy_id \
    WHERE outcome.seller_account_id = $1 AND outcome.policy_id = $2";

const ROWS: &str = "WITH frozen AS ( \
        SELECT catalog_catalog_item_id, product_id, count(*)::integer AS affected \
        FROM pricing_repricing_listing_outcomes \
        WHERE seller_account_id = $1 AND frozen_until > $3::timestamptz \
        GROUP BY catalog_catalog_item_id, product_id \
    ) SELECT jsonb_build_object( \
        'listingId', outcome.listing_id, 'evaluationId', outcome.evaluation_id, 'policyId', outcome.policy_id, \
        'productKey', jsonb_build_object('catalogItemId', outcome.catalog_catalog_item_id, 'productId', outcome.product_id), \
        'evaluatedAt', outcome.evaluated_at, 'trace', outcome.trace, \
        'floorBindingSince', outcome.floor_binding_since, 'frozenUntil', outcome.frozen_until, \
        'affectedListingCount', COALESCE((SELECT frozen.affected FROM frozen \
            WHERE frozen.catalog_catalog_item_id = outcome.catalog_catalog_item_id \
                AND frozen.product_id = outcome.product_id), 0)) \
        || CASE WHEN outcome.shipping_application->>'sellerAccountId' = outcome.seller_account_id \
            AND outcome.shipping_application->>'policyId' = outcome.policy_id \
            THEN jsonb_build_object('shippingThresholdSales', \
                (outcome.shipping_application - 'sellerAccountId' - 'policyId') || ( \
                SELECT jsonb_build_object('units', CASE WHEN outcome.shipping_application->>'currencyCode' IS NOT NULL \
                        THEN COALESCE(sum(trade.quantity), 0) END, 'firstSoldAt', min(trade.sold_at), \
                    'currencyCode', outcome.shipping_application->'currencyCode') \
                FROM pricing_market_listing_inputs AS listing \
                JOIN pricing_market_trades AS trade \
                    ON trade.seller_account_id = listing.seller_account_id AND trade.inventory_item_id = listing.inventory_item_id \
                WHERE listing.listing_id = outcome.listing_id AND listing.seller_account_id = outcome.seller_account_id \
                    AND trade.catalog_catalog_item_id = outcome.catalog_catalog_item_id AND trade.product_id = outcome.product_id \
                    AND trade.currency_code = outcome.shipping_application->>'currencyCode' AND NOT trade.excluded \
                    AND trade.unit_price_amount = (outcome.shipping_application->>'priceAmount')::numeric \
                    AND trade.order_created_at > (outcome.shipping_application->>'appliedAt')::timestamptz \
                    AND trade.sold_at <= $3::timestamptz \
            )) ELSE '{}'::jsonb END AS row ";

/// Marketplace's own names, read together. A listing it does not have is absent.
const NAMES: &str = "SELECT listing_id, item_title, item_subtitle, product_summary FROM marketplace_listing_pages \
    WHERE account_id = $1 AND listing_id = ANY($2::text[])";

/// The part of a policy's listings that was asked for.
#[derive(Debug, PartialEq)]
struct Part {
    filter: Option<String>,
    limit: i64,
    /// The last listing of the page before, or nothing. Every id comes after nothing.
    after: String,
}

/// None for a query the route refuses.
fn part(query: &Query) -> Option<Part> {
    let is_known = |name: &str| ["filter", "after", "limit"].contains(&name);
    if !query.names().all(is_known) {
        return None;
    }
    let filter = match query.decoded("filter") {
        Some(name) => Some(filters().find(|(filter, _)| *filter == name)?.1),
        None => None,
    };
    let limit = match query.decoded("limit") {
        Some(text) => limit(text, 50)?,
        None => 25,
    };
    let after = query.decoded("after");
    let is_read = after.is_none_or(|id| !id.is_empty() && id.encode_utf16().count() <= 256);
    is_read.then(|| Part {
        filter,
        limit,
        after: after.unwrap_or_default().into(),
    })
}

/// `GET /account/repricing-policies/{policyId}/activity`
pub async fn page(
    db: &Pool,
    marketplace: &Pool,
    account: &str,
    policy: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let of = [Bind::Text(policy), Bind::Text(account)];
    if rows::all(db, POLICY, &of).await?.is_empty() {
        return Ok(refused(StatusCode::NOT_FOUND, "not_found"));
    }
    let Some(part) = part(query) else {
        return Ok(invalid());
    };
    let now = now();
    let of = [Bind::Text(account), Bind::Text(policy), Bind::Text(&now)];
    let counts = filters()
        .map(|(name, sql)| format!("count(*) FILTER (WHERE {sql})::integer AS \"{name}\""));
    let counts = counts.collect::<Vec<_>>().join(", ");
    let counts = rows::all(db, &format!("SELECT {counts} {FROM}"), &of).await?;
    let counts = counts.into_iter().next().ok_or_else(rows::unread)?;

    let filter = part.filter.as_deref().unwrap_or("true");
    let sql = format!(
        "{ROWS}{FROM} AND ({filter}) AND outcome.listing_id > $4 ORDER BY outcome.listing_id LIMIT $5"
    );
    let [account, policy, now] = of;
    let last = Bind::Whole(part.limit + 1);
    let of = [account, policy, now, Bind::Text(&part.after), last];
    let mut found: Vec<Row> = Vec::new();
    for mut row in rows::all(db, &sql, &of).await? {
        let Some(Value::Object(row)) = row.remove("row") else {
            return Err(rows::unread());
        };
        found.push(row);
    }
    let limit = part.limit as usize;
    let is_more = found.len() > limit;
    found.truncate(limit);
    let ids: Result<Vec<&str>, Failed> = found.iter().map(|row| text(row, "listingId")).collect();
    let ids = ids?;
    let next = ids.last().filter(|_| is_more).map(|id| Value::from(*id));
    let names = names(marketplace, account, &ids).await;
    let told: Result<Vec<Value>, Failed> = found
        .into_iter()
        .map(|row| told(row, names.as_ref()))
        .collect();
    Ok(Answer::ok(json!({
        "rows": told?,
        "next": next,
        "filterCounts": counts,
    })))
}

type Names = HashMap<String, Row>;

/// None when Marketplace could not be asked. The activity is worth showing without names.
async fn names(marketplace: &Pool, account: Bind<'_>, ids: &[&str]) -> Option<Names> {
    if ids.is_empty() {
        return None;
    }
    let read = async {
        let rows = rows::all(marketplace, NAMES, &[account, Bind::Texts(ids)]).await?;
        let named = rows.into_iter().map(|row| {
            let id = text(&row, "listing_id")?.to_owned();
            Ok((id, row))
        });
        named.collect::<Result<Names, Failed>>()
    };
    match read.await {
        Ok(names) => Some(names),
        Err(error) => {
            tracing::warn!(
                r#type = "pricing.repricing-activity.listing-names-read-failed",
                reason = %error,
                "Marketplace did not name the listings of a repricing activity."
            );
            None
        }
    }
}

/// A row as the route tells it: with its listing's name and what a shipping threshold brought.
fn told(mut row: Row, names: Option<&Names>) -> Result<Value, Failed> {
    let listing = match names {
        None => json!({ "status": "unavailable" }),
        Some(names) => match names.get(text(&row, "listingId")?) {
            None => json!({ "status": "missing" }),
            Some(name) => json!({
                "status": "found",
                "title": name["item_title"],
                "subtitle": name["item_subtitle"],
                "productSummary": name["product_summary"],
            }),
        },
    };
    row.insert("listing".into(), listing);
    if let Some(Value::Object(trace)) = row.get_mut("trace") {
        add_benefit(trace)?;
    }
    if let Some(Value::Object(sales)) = row.get_mut("shippingThresholdSales") {
        let is_snapped = sales.get("decision").is_some_and(|it| it == "snapped");
        let threshold = if is_snapped {
            above(sales.get("priceAmount"))?
        } else {
            Value::Null
        };
        sales.insert("thresholdAmount".into(), threshold);
    }
    Ok(Value::Object(row))
}

/// The threshold a price sits one cent under.
fn above(price: Option<&Value>) -> Result<Value, Failed> {
    let cents = price.and_then(Value::as_str).and_then(money::cents);
    let above = cents
        .filter(|cents| *cents >= 0)
        .and_then(|cents| money::within(cents + 1));
    above
        .map(|cents| money::amount(cents).into())
        .ok_or_else(rows::unread)
}

/// `withShippingBenefit`
pub fn add_benefit(trace: &mut Row) -> Result<(), Failed> {
    if let Some(benefit) = benefit(trace)? {
        trace.insert("shippingBenefit".into(), benefit);
    }
    Ok(())
}

/// `shippingBenefit`: only of a price that won its round, since the best one can still be
/// passed over, for example once the day's changes are used up.
fn benefit(trace: &Map<String, Value>) -> Result<Option<Value>, Failed> {
    let of = |name: &str| trace.get(name).unwrap_or(&Value::Null);
    let snap = of("shippingThresholdSnap");
    let price = &snap["candidatePriceAmount"];
    let has_won = of("outcome") == "changed"
        || of("skipReason") == "within-tolerance" && of("currentPriceAmount") == price;
    if snap["outcome"] != "snapped" || of("targetPriceAmount") != price || !has_won {
        return Ok(None);
    }
    let both = |name: &str| {
        let of = |side: &str| snap[side][name].as_f64();
        of("candidate").zip(of("policy"))
    };
    let gain = both("discountedNet").map(|(candidate, policy)| candidate - policy);
    let Some(gain) = gain.filter(|gain| *gain > 0.0) else {
        return Ok(None);
    };
    let is_less = |name: &str| both(name).is_some_and(|(candidate, policy)| candidate < policy);
    let reason = match (is_less("medianSellDays"), is_less("expectedCost")) {
        (true, true) => "both",
        (true, false) => "faster-sale",
        (false, _) => "shipping",
    };
    // `Math.round`, which takes a half up.
    let cents = (gain * 100.0 + 0.5).floor();
    let gain = if gain < 0.01 {
        Value::Null
    } else {
        let cents = money::within(cents as i64).ok_or_else(rows::unread)?;
        money::amount(cents).into()
    };
    Ok(Some(json!({
        "reason": reason,
        "threshold": above(Some(price))?,
        "estimatedGain": gain,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_part_is_what_the_query_asks_for() {
        let part = |query: &str| part(&Query::parse(Some(query)));
        let usual = || Part {
            filter: None,
            limit: 25,
            after: String::new(),
        };
        assert_eq!(part(""), Some(usual()));
        assert_eq!(part("limit=50").unwrap().limit, 50);
        assert_eq!(part("limit=7&limit=x").unwrap().limit, 7);
        assert_eq!(part("after=lst_1").unwrap().after, "lst_1");
        let changed = part("filter=changed").unwrap().filter.unwrap();
        assert_eq!(changed, "outcome.trace->>'outcome' = 'changed'");
        let long = "\u{1f409}".repeat(128);
        assert_eq!(part(&format!("after={long}")).unwrap().after, long);
        for refused in [
            "limit=0",
            "limit=51",
            "limit=07",
            "limit=+7",
            "limit=",
            "limit=1.0",
            "limit=99999999999999999999",
            "filter=",
            "filter=Changed",
            "filter=changed%20",
            "after=",
            &format!("after={long}a"),
            "policyId=x",
        ] {
            assert_eq!(part(refused), None, "{refused}");
        }
    }

    fn trace(change: Value) -> Value {
        let mut trace = json!({
            "outcome": "changed", "skipReason": null, "targetPriceAmount": "4.99", "currentPriceAmount": "5.20",
            "shippingThresholdSnap": {
                "outcome": "snapped", "candidatePriceAmount": "4.99",
                "policy": { "discountedNet": 3.0, "medianSellDays": 9, "expectedCost": 1.2 },
                "candidate": { "discountedNet": 3.125, "medianSellDays": 5, "expectedCost": 0.8 },
            },
        });
        for (name, value) in change.as_object().unwrap() {
            *trace.pointer_mut(name).unwrap() = value.clone();
        }
        trace
    }

    fn of(change: Value) -> Result<Option<Value>, Failed> {
        benefit(trace(change).as_object().unwrap())
    }

    #[test]
    fn a_threshold_is_told_of_only_when_its_price_won() {
        let told = json!({ "reason": "both", "threshold": "5.00", "estimatedGain": "0.13" });
        assert_eq!(of(json!({})), Ok(Some(told.clone())));
        let kept = json!({ "/outcome": "skipped", "/skipReason": "within-tolerance", "/currentPriceAmount": "4.99" });
        assert_eq!(of(kept), Ok(Some(told)));
        let snap = "/shippingThresholdSnap";
        for change in [
            json!({ snap: null }),
            json!({ format!("{snap}/outcome"): "kept" }),
            json!({ format!("{snap}/policy"): null }),
            json!({ format!("{snap}/candidate"): null }),
            json!({ format!("{snap}/candidate/discountedNet"): 3.0 }),
            json!({ format!("{snap}/candidate/discountedNet"): 2.0 }),
            json!({ "/targetPriceAmount": "5.20" }),
            json!({ "/outcome": "skipped", "/skipReason": "budget-exhausted" }),
            json!({ "/outcome": "skipped", "/skipReason": "within-tolerance" }),
        ] {
            assert_eq!(of(change.clone()), Ok(None), "{change}");
        }
    }

    #[test]
    fn a_benefit_says_what_it_comes_from() {
        let candidate = |name: &str| format!("/shippingThresholdSnap/candidate/{name}");
        for (change, name, told) in [
            (
                json!({ candidate("medianSellDays"): 9 }),
                "reason",
                json!("shipping"),
            ),
            (
                json!({ candidate("expectedCost"): 1.2 }),
                "reason",
                json!("faster-sale"),
            ),
            (
                json!({ candidate("discountedNet"): 3.0099 }),
                "estimatedGain",
                Value::Null,
            ),
            (
                json!({ candidate("discountedNet"): 15.5 }),
                "estimatedGain",
                json!("12.50"),
            ),
        ] {
            assert_eq!(of(change.clone()).unwrap().unwrap()[name], told, "{change}");
        }
        let unread = json!({ "/targetPriceAmount": "x", "/shippingThresholdSnap/candidatePriceAmount": "x" });
        assert_eq!(of(unread), Err(rows::unread()));
    }

    #[test]
    fn a_listing_is_named_missing_or_unavailable() {
        let row = || {
            let sales = json!({ "decision": "kept", "priceAmount": "4.99" });
            let row = json!({ "listingId": "lst_1", "trace": {}, "shippingThresholdSales": sales });
            row.as_object().unwrap().clone()
        };
        let name = json!({ "listing_id": "lst_1", "item_title": "A", "item_subtitle": null, "product_summary": "B" });
        let names = Names::from([("lst_1".into(), name.as_object().unwrap().clone())]);
        for (names, listing) in [
            (None, json!({ "status": "unavailable" })),
            (Some(Names::new()), json!({ "status": "missing" })),
            (
                Some(names),
                json!({ "status": "found", "title": "A", "subtitle": null, "productSummary": "B" }),
            ),
        ] {
            let told = told(row(), names.as_ref()).unwrap();
            assert_eq!(told["listing"], listing);
            assert_eq!(
                told["shippingThresholdSales"]["thresholdAmount"],
                Value::Null
            );
        }
        let mut snapped = row();
        snapped["shippingThresholdSales"]["decision"] = "snapped".into();
        let told = told(snapped, None).unwrap();
        assert_eq!(told["shippingThresholdSales"]["thresholdAmount"], "5.00");
    }
}
