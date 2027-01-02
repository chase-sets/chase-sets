//! The curves of the sellers whose own connections read the market. A port of
//! `readSellerMarketNames` and `readSellerMarketEvidence`.

use std::collections::{BTreeSet, HashMap};

use chase_sets_pricing_repricing_round_planner::{Document, Grading, Round, reads_demand_curve};
use chase_sets_projection_runner::postgres::{Error, Handler, contexts::Reader};
use serde::Deserialize;
use serde_json::Value;
use tokio_postgres::{Row, types::Json};

use super::{before, column, keys, placed, rows};
use crate::{
    Product,
    private_curve::{Evidence, Name, Policies, PrivateCurve, build},
};

/// The context in which sellers match the provider's SKUs to products. The host
/// names it once (`contexts::keep`) before the first read.
pub const INVENTORY: &str = "inventory";

/// The one name the provider's shared sales are bound to a product by, when every
/// sale of that name is bound to it.
const SHARED_NAMES: &str = "SELECT products.place, jsonb_agg(sold.name)->0
     FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
       AS products(catalog_item_id, product_id, place)
     CROSS JOIN LATERAL (
       SELECT jsonb_build_object(
         'condition', provider_condition,
         'variant', provider_variant,
         'language', provider_language) AS name
       FROM pricing_external_weekly_sale_buckets AS bucket
       WHERE provider_key = 'tcgplayer'
         AND bucket.catalog_item_id = products.catalog_item_id
         AND week_start BETWEEN $3::text::date AND $4::text::date
         AND last_observed_at <= $4::text::timestamptz
       GROUP BY provider_condition, provider_variant, provider_language
       HAVING bool_and(catalog_product_key IS NOT DISTINCT FROM products.product_id)
     ) AS sold
     GROUP BY products.place
     HAVING count(*) = 1";
/// The one name of the SKUs a seller matched to a product.
const OWN_NAMES: &str = "SELECT place, jsonb_agg(name)->0
     FROM (
       SELECT DISTINCT wanted.place, jsonb_build_object(
         'condition', link.facts->>'condition',
         'variant', link.facts->>'printing',
         'language', link.facts->>'language') AS name
       FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY
         AS wanted(account_id, catalog_item_id, product_id, place)
       JOIN inventory_channel_sku_links AS link USING (account_id, catalog_item_id, product_id)
       WHERE link.provider_key = 'tcgplayer'
         AND link.state = 'matched'
         AND NOT link.ignored
         AND link.facts IS NOT NULL
     ) AS matched
     GROUP BY place
     HAVING count(*) = 1";
/// `Evidence` of each seller, item and currency. One sale can be in several reads,
/// and one read can show several alike, so it counts as often as it was in the
/// read that showed the most. The order decides between sales of one time. A
/// complete read saw every sale the provider shows, which go back further than any
/// curve. Every other read, and one that got as many as the provider ever returns,
/// saw all of them back to its oldest.
const EVIDENCE: &str = "SELECT scopes.place, jsonb_build_object(
       'sales', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
             'condition', provider_condition,
             'variant', provider_variant,
             'language', provider_language,
             'listingType', listing_type,
             'quantity', quantity,
             'unitCents', (unit_price_amount * 100)::bigint,
             'shippingCents', (shipping_amount * 100)::bigint,
             'soldAt', floor(extract(epoch FROM sold_at) * 1000)::bigint,
             'occurrences', occurrences
           ) ORDER BY sold_at, unit_price_amount::text, quantity, provider_condition,
             provider_variant, provider_language, listing_type, shipping_amount::text)
         FROM (
           SELECT provider_condition, provider_variant, provider_language, listing_type,
             quantity, unit_price_amount, shipping_amount, sold_at,
             max(occurrences) AS occurrences
           FROM (
             SELECT request_id, provider_condition, provider_variant, provider_language,
               listing_type, quantity, unit_price_amount, shipping_amount, sold_at,
               count(*) AS occurrences
             FROM pricing_seller_market_sales AS sale
             JOIN pricing_seller_market_captures AS capture
               USING (request_id, provider_product_id)
             WHERE sale.seller_account_id = scopes.seller
               AND sale.catalog_item_id = scopes.item
               AND capture.seller_account_id = scopes.seller
               AND capture.currency_code = scopes.currency
               AND capture.sales_coverage NOT IN ('inconsistent','unknown')
               AND capture.captured_at <= $5::text::timestamptz
               AND sale.sold_at BETWEEN $4::text::timestamptz AND $5::text::timestamptz
             GROUP BY request_id, provider_condition, provider_variant, provider_language,
               listing_type, quantity, unit_price_amount, shipping_amount, sold_at
           ) AS seen
           GROUP BY provider_condition, provider_variant, provider_language, listing_type,
             quantity, unit_price_amount, shipping_amount, sold_at
         ) AS sold
       ), '[]'),
       'ownSales', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
             'quantity', requested_quantity,
             'unitCents', (unit_price_amount * 100)::bigint,
             'soldAt', floor(extract(epoch FROM sold_at) * 1000)::bigint
           ) ORDER BY sold_at, sale_event_id)
         FROM pricing_own_sale_observations
         WHERE seller_account_id = scopes.seller
           AND catalog_catalog_item_id = scopes.item
           AND currency_code = scopes.currency
           AND source = 'external-channel'
           AND provider_key = 'tcgplayer'
           AND unit_price_amount IS NOT NULL
           AND sold_at BETWEEN $4::text::timestamptz - interval '24 hours'
             AND $5::text::timestamptz + interval '24 hours'
       ), '[]'),
       'salesWindows', COALESCE((
         SELECT jsonb_agg(jsonb_build_array(
             floor(extract(epoch FROM sale.since) * 1000)::bigint,
             floor(extract(epoch FROM captured_at) * 1000)::bigint
           ) ORDER BY captured_at, request_id)
         FROM pricing_seller_market_captures AS capture
         CROSS JOIN LATERAL (
           SELECT CASE WHEN capture.sales_coverage = 'complete' AND count(*) < 100
             THEN $4::text::timestamptz ELSE min(sold_at) END AS since
           FROM pricing_seller_market_sales
           WHERE request_id = capture.request_id
             AND provider_product_id = capture.provider_product_id
         ) AS sale
         WHERE seller_account_id = scopes.seller
           AND catalog_item_id = scopes.item
           AND currency_code = scopes.currency
           AND sales_status = 'observed'
           AND sales_coverage NOT IN ('inconsistent','unknown')
           AND captured_at BETWEEN $4::text::timestamptz AND $5::text::timestamptz
           AND sale.since IS NOT NULL
       ), '[]'),
       'supply', (
         SELECT jsonb_build_object(
           'capturedAt', floor(extract(epoch FROM captured_at) * 1000)::bigint,
           'complete', listings_coverage = 'complete',
           'variant', NULLIF(listings_printing, ''),
           'language', NULLIF(listings_language, ''),
           'asks', COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'condition', provider_condition,
               'variant', provider_variant,
               'language', provider_language,
               'deliveredCents', (delivered_amount * 100)::bigint,
               'seller', anonymous_capture_seller_ordinal
             ) ORDER BY ask.ask_index)
             FROM pricing_seller_market_asks AS ask
             WHERE ask.request_id = capture.request_id
               AND ask.provider_product_id = capture.provider_product_id
               AND ask.seller_account_id = scopes.seller
           ), '[]'))
         FROM pricing_seller_market_captures AS capture
         WHERE seller_account_id = scopes.seller
           AND catalog_item_id = scopes.item
           AND currency_code = scopes.currency
           AND listings_status = 'observed'
           AND listings_coverage NOT IN ('inconsistent','unknown')
           AND listings_printing IS NOT NULL AND listings_language IS NOT NULL
           AND captured_at <= $5::text::timestamptz
         ORDER BY captured_at DESC, request_id DESC, provider_product_id DESC
         LIMIT 1
       ))
     FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY
       AS scopes(seller, item, currency, place)";

/// The private curve of each listing that has one, by the place of its product
/// and its id.
pub(super) async fn curves(
    handler: &Handler<'_>,
    products: &[&Product],
    rounds: &[&Document<Round>],
    at: &str,
    policies: &Policies,
) -> Result<Vec<(usize, String, PrivateCurve)>, Error> {
    let mut candidates = Vec::new();
    for (place, round) in rounds.iter().enumerate() {
        for listing in &round.listings {
            let currency = listing.price_currency_code.as_deref();
            // Evidence is in no currency of another form.
            if let Some(currency) = currency.filter(|own| is_code(own))
                && reads_demand_curve(&listing.rules)
            {
                candidates.push((place, listing, currency));
            }
        }
    }
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let since = before(at, policies.history_days() as f64)?;
    let (items, ids) = keys(products);
    let shared = names(&rows(handler, SHARED_NAMES, &[&items, &ids, &since, &at]).await?)?;

    // A seller may match a SKU, which names a raw card, to a slab they list too.
    let unnamed: BTreeSet<_> = candidates
        .iter()
        .filter(|(place, listing, _)| {
            listing.grading == Some(Grading::Raw) && !shared.contains_key(place)
        })
        .map(|(place, listing, _)| (listing.seller_account_id.as_str(), *place))
        .collect();
    let own = own_names(handler, products, &unnamed).await?;

    let named: Vec<_> = candidates
        .into_iter()
        .filter_map(|(place, listing, currency)| {
            let seller = listing.seller_account_id.as_str();
            let raw = listing.grading == Some(Grading::Raw);
            let own = own.get(&(seller, place)).filter(|_| raw);
            let scope = (seller, products[place].catalog_item_id.as_str(), currency);
            Some((place, listing, scope, shared.get(&place).or(own)?))
        })
        .collect();
    let scopes: BTreeSet<_> = named.iter().map(|(_, _, scope, _)| *scope).collect();
    let evidence = evidence(handler, &scopes, &since, at).await?;
    let built = named
        .into_iter()
        .filter_map(|(place, listing, scope, name)| {
            let own = build(
                evidence.get(&scope)?,
                products[place],
                name,
                scope.2,
                at,
                policies,
            )?;
            Some((place, listing.listing_id.clone(), own))
        });
    Ok(built.collect())
}

/// Whether a text is `^[A-Z]{3}$`.
fn is_code(text: &str) -> bool {
    text.len() == 3 && text.bytes().all(|byte| byte.is_ascii_uppercase())
}

/// What the SKUs of each seller call the product at each place.
async fn own_names<'a>(
    handler: &Handler<'_>,
    products: &[&Product],
    wanted: &BTreeSet<(&'a str, usize)>,
) -> Result<HashMap<(&'a str, usize), Name>, Error> {
    if wanted.is_empty() {
        return Ok(HashMap::new());
    }
    let sellers: Vec<_> = wanted.iter().map(|(seller, _)| *seller).collect();
    let asked: Vec<_> = wanted.iter().map(|(_, place)| products[*place]).collect();
    let (items, ids) = keys(&asked);
    let read = async |inventory: &Reader| {
        let rows = inventory.rows(OWN_NAMES, &[&sellers, &items, &ids]).await?;
        names(&rows)
    };
    let mut names = handler.read_context(INVENTORY, read).await?;
    let named = wanted.iter().enumerate();
    Ok(named
        .filter_map(|(place, own)| Some((*own, names.remove(&place)?)))
        .collect())
}

/// The name at each place that has one. No sale is of a name that lacks a part.
fn names(rows: &[Row]) -> Result<HashMap<usize, Name>, Error> {
    let mut names = HashMap::new();
    for row in rows {
        if let Ok(name) = Name::deserialize(column::<Value>(row, 1)?) {
            names.insert(placed(row)?, name);
        }
    }
    Ok(names)
}

type Scope<'a> = (&'a str, &'a str, &'a str);

async fn evidence<'a>(
    handler: &Handler<'_>,
    scopes: &BTreeSet<Scope<'a>>,
    since: &str,
    at: &str,
) -> Result<HashMap<Scope<'a>, Evidence>, Error> {
    let scopes: Vec<_> = scopes.iter().copied().collect();
    let sellers: Vec<_> = scopes.iter().map(|scope| scope.0).collect();
    let items: Vec<_> = scopes.iter().map(|scope| scope.1).collect();
    let currencies: Vec<_> = scopes.iter().map(|scope| scope.2).collect();
    let found = rows(
        handler,
        EVIDENCE,
        &[&sellers, &items, &currencies, &since, &at],
    )
    .await?;
    found
        .iter()
        .map(|row| {
            let Json(evidence) = column(row, 1)?;
            Ok((scopes[placed(row)?], evidence))
        })
        .collect()
}
