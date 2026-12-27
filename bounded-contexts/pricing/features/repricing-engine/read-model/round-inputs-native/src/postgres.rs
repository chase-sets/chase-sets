//! A page of rounds, read for one capture in the caller's transaction.

mod baskets;
mod market;

use std::collections::{HashMap, HashSet};

use chase_sets_pricing_economics_resolver::{Request, postgres::resolve};
use chase_sets_pricing_repricing_round_planner::{
    self as planner, DemandCurve, Document, Listing, Round, Rule, reads_demand_curve,
    requires_goal_economics,
};
pub use chase_sets_projection_runner::postgres::Error;
use chase_sets_projection_runner::{
    js,
    postgres::Handler,
    time::{self, Parsed},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

use crate::{Product, private_curve::Policies};
pub use market::INVENTORY;

const PAGE_PRODUCTS: usize = 500;

/// The values of `pricing.repricing-engine` a page is read and planned by.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    #[serde(flatten)]
    pub plan: planner::Policy,
    /// May have a fraction.
    pub last_sold_fresh_for_days: f64,
    #[serde(default = "launch_basket_days")]
    pub shipping_basket_history_days: i32,
}

/// The days of a policy from before it said how many.
pub(crate) fn launch_basket_days() -> i32 {
    90
}

/// A round, and the policies it leaves out.
#[derive(Clone, Debug)]
pub struct Loaded {
    pub round: Document<Round>,
    pub withheld: Vec<Withheld>,
}

/// A policy that cannot price its listings of a product yet. None of them has
/// been evaluated, so the caller has to come back for them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Withheld {
    pub policy_id: String,
    pub seller_account_id: String,
    /// `rules`, `demand-curve` or `match`, or what the Economics of a listing were
    /// refused for.
    pub code: &'static str,
    pub listing_ids: Vec<String>,
}

/// A round while it is read.
#[derive(Clone)]
struct Draft {
    json: Value,
    /// Why a policy is to be left out, by its id.
    refused: HashMap<String, &'static str>,
    withheld: Vec<Withheld>,
}

impl Draft {
    /// A policy keeps the first reason it is refused for.
    fn refuse(&mut self, policy_id: &str, code: &'static str) {
        self.refused.entry(policy_id.to_owned()).or_insert(code);
    }

    /// Takes the listings of the refused policies out of the round. A policy
    /// prices those of one product together, so none of them stays.
    fn withhold(&mut self) {
        let Some(listings) = self.json["listings"].as_array_mut() else {
            return;
        };
        listings.retain(|listing| {
            let policy_id = text(listing, "policyId");
            let Some(code) = self.refused.get(policy_id).copied() else {
                return true;
            };
            let listing_id = text(listing, "listingId").to_owned();
            let mut withheld = self.withheld.iter_mut();
            match withheld.find(|own| own.policy_id == policy_id) {
                Some(own) => own.listing_ids.push(listing_id),
                None => self.withheld.push(Withheld {
                    policy_id: policy_id.to_owned(),
                    seller_account_id: text(listing, "sellerAccountId").to_owned(),
                    code,
                    listing_ids: vec![listing_id],
                }),
            }
            false
        });
    }
}

/// The listings a policy prices, as `RepricingRoundListing`.
const LISTINGS: &str = "SELECT products.place, jsonb_build_object(
       'listingId', listing.listing_id,
       'sellerAccountId', listing.seller_account_id,
       'inventoryItemId', listing.inventory_item_id,
       'catalogItemId', listing.catalog_catalog_item_id,
       'productId', listing.product_id,
       'priceAmount', listing.price_amount::text,
       'priceCurrencyCode', listing.price_currency_code,
       'quantityCap', listing.quantity_cap,
       'listingVersion', listing.last_stream_version,
       'listingStatus', listing.status,
       'pauseReason', listing.pause_reason,
       'categoryIds', COALESCE(catalog_item.category_ids, '{}'),
       'grading', listing.grading,
       'createdAt', listing.created_at::text,
       'costBasisAmount', inventory.acquisition_cost_amount::text,
       'costBasisCurrencyCode', inventory.acquisition_cost_currency_code,
       'policyId', policy.policy_id,
       'policyRevision', policy.updated_at::text,
       'rules', policy.rules,
       'maxChangesPerDay', policy.max_changes_per_day,
       'economics', NULL)
     FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
       AS products(catalog_catalog_item_id, product_id, place)
     JOIN pricing_market_listing_inputs AS listing USING (catalog_catalog_item_id, product_id)
     JOIN pricing_repricing_policy_assignments AS assignment
       ON assignment.listing_id = listing.listing_id
     JOIN pricing_repricing_policies AS policy
       ON policy.policy_id = assignment.policy_id AND policy.status = 'active'
     LEFT JOIN pricing_catalog_item_inputs AS catalog_item
       ON catalog_item.catalog_item_id = listing.catalog_catalog_item_id
     LEFT JOIN pricing_inventory_item_inputs AS inventory
       ON inventory.item_id = listing.inventory_item_id
       AND inventory.seller_account_id = listing.seller_account_id
     WHERE listing.status = 'active'
       OR (listing.status = 'paused' AND listing.pause_reason = 'policy-input-missing')
     ORDER BY policy.policy_id, listing.listing_id";
const ASKS: &str = "SELECT products.place, jsonb_build_object(
       'listingId', listing.listing_id,
       'sellerAccountId', listing.seller_account_id,
       'amount', listing.price_amount::text,
       'currencyCode', listing.price_currency_code,
       'pricingMode', CASE WHEN assignment.listing_id IS NULL THEN 'hard' ELSE 'derived' END)
     FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
       AS products(catalog_catalog_item_id, product_id, place)
     JOIN pricing_market_listing_inputs AS listing USING (catalog_catalog_item_id, product_id)
     LEFT JOIN pricing_repricing_policy_assignments AS assignment
       ON assignment.listing_id = listing.listing_id
     WHERE listing.status = 'active'
     ORDER BY listing.listing_id";
const ESTIMATES: &str = "SELECT products.place, jsonb_build_object(
       'amount', estimate.amount::text,
       'currencyCode', UPPER(estimate.currency_code),
       'freshUntil', estimate.fresh_until::text)
     FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
       AS products(catalog_catalog_item_id, product_id, place)
     JOIN pricing_market_price_estimates AS estimate USING (catalog_catalog_item_id, product_id)";
/// `recentSalesSql`: the sales that the last sold price of any seller may need. A
/// time is cut to the whole milliseconds a JavaScript date holds.
const RECENT_SALES: &str = r#"WITH pairs AS (
       SELECT DISTINCT ON (products.place, trade.currency_code, trade.seller_account_id,
           trade.buyer_account_id)
         products.place, trade.unit_price_amount, trade.currency_code, trade.sold_at,
         trade.seller_account_id, trade.buyer_account_id, trade.order_id, trade.line_id
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
         AS products(catalog_catalog_item_id, product_id, place)
       JOIN pricing_market_trades AS trade USING (catalog_catalog_item_id, product_id)
       WHERE trade.sold_at >= $3::text::timestamptz AND trade.excluded = false
       ORDER BY products.place, trade.currency_code, trade.seller_account_id,
         trade.buyer_account_id, trade.sold_at DESC, trade.order_id DESC, trade.line_id DESC
     ), accounts AS (
       SELECT pairs.*,
         row_number() OVER (PARTITION BY place, currency_code, buyer_account_id
           ORDER BY sold_at DESC, order_id DESC, line_id DESC) AS buyer_rank,
         row_number() OVER (PARTITION BY place, currency_code, seller_account_id
           ORDER BY sold_at DESC, order_id DESC, line_id DESC) AS seller_rank
       FROM pairs
     ), newest AS (
       SELECT accounts.*, row_number() OVER (PARTITION BY place, currency_code
         ORDER BY sold_at DESC, order_id DESC, line_id DESC) AS sale_rank
       FROM accounts WHERE buyer_rank <= 2 AND seller_rank <= 4
     )
     SELECT place, jsonb_build_object(
       'amount', unit_price_amount::text,
       'currencyCode', currency_code,
       'soldAt', to_char(sold_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       'sellerAccountId', seller_account_id,
       'buyerAccountId', buyer_account_id)
     FROM newest WHERE sale_rank <= 11
     ORDER BY place, sold_at DESC, order_id DESC, line_id DESC"#;
/// `listDemandCurvesAsOf`. A time is cut to the whole milliseconds a JavaScript
/// date holds, and an infinite one is null.
const CURVES: &str = r#"SELECT products.place, jsonb_build_object(
       'catalogItemId', curve.catalog_item_id,
       'productId', curve.product_id,
       'version', curve.version,
       'providerCondition', curve.provider_condition,
       'providerVariant', curve.provider_variant,
       'providerLanguage', curve.provider_language,
       'fingerprint', curve.fingerprint,
       'modelVersion', curve.model_version,
       'policyRevisionId', curve.policy_revision_id,
       'ladderMethod', curve.ladder_method,
       'anchorCondition', curve.anchor_condition,
       'exposureStartReason', curve.exposure_start_reason,
       'salesCoverage', curve.sales_coverage,
       'supplyStatus', curve.supply_status,
       'ownSellerExclusionApplied', curve.own_seller_exclusion_applied,
       'builtAt', to_char(curve.built_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       'currencyCode', curve.currency_code,
       'freshUntil', to_char(curve.fresh_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       'points', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'percentile', point.percentile,
           'priceAmount', point.price_amount::text,
           'buyerArrivalIntervalDays', point.buyer_arrival_interval_days,
           'competingSellerCount', point.competing_seller_count,
           'storeWinShare', point.store_win_share,
           'medianSellDays', point.median_sell_days,
           'qualifyingSaleCount', point.qualifying_sale_count,
           'historyCapped', point.history_capped,
           'hopeless', point.hopeless,
           'supplyStatus', point.supply_status,
           'salesCoverage', curve.sales_coverage
         ) ORDER BY point.percentile)
         FROM pricing_demand_curve_points AS point
         WHERE point.catalog_item_id = curve.catalog_item_id
           AND point.product_id = curve.product_id
           AND point.version = curve.version
       ), '[]'))
     FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
       AS products(catalog_item_id, product_id, place)
     CROSS JOIN LATERAL (
       SELECT *
       FROM pricing_demand_curve_versions
       WHERE catalog_item_id = products.catalog_item_id
         AND product_id = products.product_id
         AND built_at <= $3::text::timestamptz
         AND (superseded_at IS NULL OR superseded_at > $3::text::timestamptz)
       ORDER BY version DESC
       LIMIT 1
     ) AS curve"#;

/// `loadRepricingRoundInputsPage`: the round of each distinct product of a page of
/// 500 at most, in the order the page first names them. `at` is a time of whole
/// milliseconds, and `private` is what the curves of a seller's own market are
/// built by. What one policy cannot be priced for holds up no other.
pub async fn load(
    handler: &Handler<'_>,
    products: &[Product],
    at: &str,
    policy: &Policy,
    private: &Policies,
) -> Result<Vec<Loaded>, Error> {
    if products.len() > PAGE_PRODUCTS {
        return Err(Error::State);
    }
    let mut named = HashSet::new();
    let products: Vec<_> = products.iter().filter(|own| named.insert(*own)).collect();
    let empty = Draft {
        json: json!({
            "listings": [],
            "competingAsks": [],
            "marketEstimate": null,
            "recentSales": [],
            "demandCurve": null,
        }),
        refused: HashMap::new(),
        withheld: Vec::new(),
    };
    // By the place of its product.
    let mut drafts = vec![empty; products.len()];
    let (items, ids) = keys(&products);
    let since = before(at, policy.last_sold_fresh_for_days)?;
    let params: [&(dyn ToSql + Sync); 3] = [&items, &ids, &since];
    for (input, sql, params) in [
        ("listings", LISTINGS, &params[..2]),
        ("competingAsks", ASKS, &params[..2]),
        ("marketEstimate", ESTIMATES, &params[..2]),
        ("recentSales", RECENT_SALES, &params[..]),
    ] {
        for row in rows(handler, sql, params).await? {
            match &mut drafts[placed(&row)?].json[input] {
                Value::Array(all) => all.push(column(&row, 1)?),
                only => *only = column(&row, 1)?,
            }
        }
    }
    let mut policies = HashMap::new();
    for draft in &mut drafts {
        let listings = draft.json["listings"].as_array_mut();
        for listing in listings.into_iter().flatten() {
            let policy_id = text(listing, "policyId").to_owned();
            let rules = policies
                .entry(policy_id.clone())
                .or_insert_with(|| known_rules(&listing["rules"]));
            match rules {
                Some(rules) => listing["rules"] = rules.clone(),
                None => {
                    draft.refused.insert(policy_id, "rules");
                }
            }
        }
        draft.withhold();
    }

    let mut rounds = drafts.iter().map(read).collect::<Result<Vec<_>, _>>()?;
    let reads_curve = |place: &usize| {
        let mut listings = rounds[*place].listings.iter();
        listings.any(|listing| reads_demand_curve(&listing.rules))
    };
    let curved: Vec<_> = (0..rounds.len()).filter(reads_curve).collect();
    if curved.is_empty() {
        return Ok(loaded(rounds, drafts));
    }
    let asked: Vec<_> = curved.iter().map(|place| products[*place]).collect();
    let asking: Vec<_> = curved.iter().map(|place| &rounds[*place]).collect();
    for (place, listing, own) in market::curves(handler, &asked, &asking, at, private).await? {
        let draft = &mut drafts[curved[place]].json;
        draft["sellerMarketCurves"][&listing] = own.curve;
        draft["sellerMarketSources"][&listing] = own.source;
    }
    let (items, ids) = keys(&asked);
    for row in rows(handler, CURVES, &[&items, &ids, &at]).await? {
        let place = curved[placed(&row)?];
        let curve = column(&row, 1)?;
        if parse::<DemandCurve>(&curve).is_ok() {
            drafts[place].json["demandCurve"] = curve;
            continue;
        }
        let listings = rounds[place].listings.iter();
        for listing in listings.filter(|own| reads_demand_curve(&own.rules)) {
            drafts[place].refuse(&listing.policy_id, "demand-curve");
        }
    }

    let days = policy.shipping_basket_history_days;
    let baskets = baskets::read(handler, &rounds, at, days).await?;
    let mut priced = Vec::new();
    let mut requests = Vec::new();
    for &place in &curved {
        let round = &rounds[place];
        for (index, listing) in round.listings.iter().enumerate() {
            match requires_goal_economics(round, listing, at, &policy.plan) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(_) => {
                    drafts[place].refuse(&listing.policy_id, "match");
                    continue;
                }
            }
            let draft = &mut drafts[place].json["listings"][index];
            if baskets::prices_shipping(listing) {
                draft["shippingBaskets"] = baskets::of(&baskets, listing);
                draft["economicsRevision"] = Value::Null;
            }
            match draft["inventoryItemId"].as_str() {
                Some(item) => {
                    requests.push(request(round, listing, products[place], item));
                    priced.push((place, index));
                }
                None => {
                    draft["economics"] = json!({
                        "availability": "unavailable",
                        "reason": "inventory-item-missing",
                    });
                }
            }
        }
    }
    // A page that needs no Economics does not wait for Commercial Terms.
    if !requests.is_empty() {
        let resolved = resolve(handler, at, &requests).await?;
        for ((place, index), resolution) in priced.into_iter().zip(resolved) {
            let resolution = match resolution {
                Ok(resolution) => resolution,
                Err(refused) => {
                    let policy_id = &rounds[place].listings[index].policy_id;
                    drafts[place].refuse(policy_id, refused.0);
                    continue;
                }
            };
            let draft = &mut drafts[place].json["listings"][index];
            draft["economics"] = resolution.for_goal();
            if let Some(revision) = draft.get_mut("economicsRevision") {
                *revision = resolution.revision().into();
            }
        }
    }
    for place in curved {
        drafts[place].withhold();
        rounds[place] = read(&drafts[place])?;
    }
    Ok(loaded(rounds, drafts))
}

fn loaded(rounds: Vec<Document<Round>>, drafts: Vec<Draft>) -> Vec<Loaded> {
    let all = rounds.into_iter().zip(drafts);
    all.map(|(round, draft)| Loaded {
        round,
        withheld: draft.withheld,
    })
    .collect()
}

/// The rules of a policy, which may be a JSON text within their JSON. None when
/// the planner does not know all of them.
pub(crate) fn known_rules(stored: &Value) -> Option<Value> {
    let rules = match stored {
        Value::String(text) => serde_json::from_str(text).ok()?,
        own => own.clone(),
    };
    parse::<Vec<Rule>>(&rules).is_ok().then_some(rules)
}

/// `resolveListingEconomics`: one unit of a listing, valued at the estimate when
/// that is in its currency and at its own price otherwise.
fn request(round: &Round, listing: &Listing, product: &Product, item: &str) -> Request {
    // A matched rule implies a denominated price.
    let code = listing.price_currency_code.as_deref().unwrap_or_default();
    let currency = js::trim(code).to_uppercase();
    let estimate = round.market_estimate.as_ref();
    let estimate = estimate.filter(|own| own.currency_code.as_ref() == Some(&currency));
    Request {
        account_id: listing.seller_account_id.clone(),
        catalog_item_id: product.catalog_item_id.clone(),
        inventory_item_id: item.to_owned(),
        unit_price: estimate
            .map_or(&listing.price_amount, |own| &own.amount)
            .clone(),
        currency: currency.to_lowercase(),
        quantity: 1,
    }
}

/// The time some days before `at`, cut to whole milliseconds as a JavaScript date is.
fn before(at: &str, days: f64) -> Result<String, Error> {
    let Parsed::Ms(now) = time::parse(at) else {
        return Err(Error::State);
    };
    time::iso((now as f64 - days * 86_400_000.0) as i64).ok_or(Error::State)
}

/// The columns of some products.
fn keys<'a>(products: &[&'a Product]) -> (Vec<&'a str>, Vec<&'a str>) {
    products
        .iter()
        .map(|own| (own.catalog_item_id.as_str(), own.product_id.as_str()))
        .unzip()
}

/// A round's JSON has every member as text or in a form its columns allow.
fn read(draft: &Draft) -> Result<Document<Round>, Error> {
    parse(&draft.json).map_err(|_| Error::State)
}

/// A value as `JSON.parse` reads it, to which PostgreSQL's 5.00 is 5.
fn parse<T: DeserializeOwned>(value: &Value) -> serde_json::Result<T> {
    serde_json::from_str(&js::stringify(value))
}

/// A member that is a text.
fn text<'a>(listing: &'a Value, member: &str) -> &'a str {
    listing[member].as_str().unwrap_or_default()
}

/// The index of the product a row is of, which PostgreSQL counts from 1.
fn placed(row: &Row) -> Result<usize, Error> {
    let place: i64 = column(row, 0)?;
    usize::try_from(place - 1).map_err(|_| Error::State)
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, params).await
}

fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}
