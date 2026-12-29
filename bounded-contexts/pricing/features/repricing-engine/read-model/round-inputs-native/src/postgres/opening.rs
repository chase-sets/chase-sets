//! Reads what stock nobody has listed yet would be listed at: `priceUnlistedStock`.

use std::collections::{BTreeSet, HashMap};

use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Value, json};

use super::{Listings, Policy, column, page, rows};
use crate::{
    Product,
    opening::{NO_CURRENT_PRICE, Opening, Stock, currency, market, ruled, unlimited},
    private_curve::Policies,
};

/// `listAssignablePolicies`: those of a seller's policies that can cover a listing
/// nobody has created yet, the most specific first. A halt leaves none out: without
/// its policy, stock would open below its seller's own floor.
const POLICIES: &str = "SELECT policy.policy_id, policy.scope_kind,
       COALESCE(policy.scope_category_ids, '{}'), policy.updated_at::text,
       policy.rules, policy.max_changes_per_day
     FROM pricing_repricing_policies AS policy
     WHERE policy.seller_account_id = $1 AND policy.status = 'active'
       AND policy.scope_kind IN ('all-listings', 'catalog-filter')
     ORDER BY CASE policy.scope_kind WHEN 'catalog-filter' THEN 1 ELSE 0 END DESC,
       policy.updated_at DESC, policy.policy_id DESC";
const CATEGORIES: &str = "SELECT catalog_item_id, COALESCE(category_ids, '{}')
     FROM pricing_catalog_item_inputs
     WHERE catalog_item_id = ANY($1)";
const COSTS: &str = "SELECT item_id, acquisition_cost_amount::text, acquisition_cost_currency_code
     FROM pricing_inventory_item_inputs
     WHERE seller_account_id = $1 AND item_id = ANY($2)";

struct Assignable {
    id: String,
    every: bool,
    categories: Vec<String>,
    revision: String,
    currency: Value,
    rules: Value,
    changes: i32,
}

impl Assignable {
    fn covers(&self, categories: &[String]) -> bool {
        self.every || self.categories.iter().any(|own| categories.contains(own))
    }
}

/// `priceUnlistedStock`: what up to 500 items of a seller's stock would be listed at,
/// one for each and in their order. `at` is a time of whole milliseconds.
///
/// The inner error says why the page has no prices yet: a code of `Withheld`, or `plan`
/// where the round has no plan. No item is priced without what its policy asks for.
pub async fn opening_prices(
    handler: &Handler<'_>,
    seller: &str,
    stock: &[Stock],
    at: &str,
    policy: &Policy,
    private: &Policies,
) -> Result<Result<Vec<Opening>, &'static str>, Error> {
    if stock.is_empty() {
        return Ok(Ok(Vec::new()));
    }
    let assignable = rows(handler, POLICIES, &[&seller]).await?;
    let assignable = assignable
        .iter()
        .map(|row| {
            let kind: &str = column(row, 1)?;
            let rules = match column(row, 4)? {
                // Rules may be a JSON text within their JSON.
                Value::String(text) => serde_json::from_str(&text).unwrap_or_default(),
                own => own,
            };
            Ok(Assignable {
                id: column(row, 0)?,
                every: kind == "all-listings",
                categories: column(row, 2)?,
                revision: column(row, 3)?,
                currency: currency(&rules),
                rules: unlimited(rules),
                changes: column(row, 5)?,
            })
        })
        .collect::<Result<Vec<_>, Error>>()?;
    let items: BTreeSet<_> = stock
        .iter()
        .map(|own| &own.product.catalog_item_id)
        .collect();
    let items: Vec<_> = items.into_iter().collect();
    let mut categories = HashMap::<String, Vec<String>>::new();
    for row in rows(handler, CATEGORIES, &[&items]).await? {
        categories.insert(column(&row, 0)?, column(&row, 1)?);
    }
    let items: Vec<_> = stock.iter().map(|own| &own.inventory_item_id).collect();
    let mut costs = HashMap::<String, (Option<String>, Option<String>)>::new();
    for row in rows(handler, COSTS, &[&seller, &items]).await? {
        costs.insert(column(&row, 0)?, (column(&row, 1)?, column(&row, 2)?));
    }

    let proposed = stock.iter().filter_map(|own| {
        let categories = categories.get(&own.product.catalog_item_id);
        let categories = categories.map_or(&[][..], Vec::as_slice);
        let policy = assignable.iter().find(|policy| policy.covers(categories))?;
        let (amount, code) = costs
            .get(&own.inventory_item_id)
            .cloned()
            .unwrap_or_default();
        let listing = json!({
            "listingId": own.listing_id,
            "sellerAccountId": seller,
            "inventoryItemId": own.inventory_item_id,
            "catalogItemId": own.product.catalog_item_id,
            "productId": own.product.product_id,
            "priceAmount": NO_CURRENT_PRICE,
            "priceCurrencyCode": policy.currency,
            "quantityCap": own.quantity,
            "listingVersion": 1,
            "listingStatus": "active",
            "pauseReason": null,
            "categoryIds": categories,
            "grading": own.grading,
            "createdAt": at,
            "costBasisAmount": amount,
            "costBasisCurrencyCode": code,
            "policyId": policy.id,
            "policyRevision": policy.revision,
            "rules": policy.rules,
            "maxChangesPerDay": policy.changes,
            "economics": null,
        });
        Some((&own.product, listing))
    });
    let proposed = Listings::Proposed(proposed.collect());
    let products: Vec<Product> = stock.iter().map(|own| own.product.clone()).collect();
    let page = page(handler, &products, at, policy, private, proposed).await?;

    let mut ruled_at = HashMap::new();
    let mut market_at = HashMap::new();
    let mut named = products.iter();
    for (loaded, _) in &page {
        if let Some(withheld) = loaded.withheld.first() {
            return Ok(Err(withheld.code));
        }
        let Ok(openings) = ruled(&loaded.round, at, &policy.plan) else {
            return Ok(Err("plan"));
        };
        ruled_at.extend(openings);
        // The rounds are in the order in which the products are first named.
        let product = named.find(|own| !market_at.contains_key(*own));
        market_at.insert(product.ok_or(Error::State)?, market(&loaded.round, at));
    }
    let openings = stock.iter().map(|own| {
        let ruled = ruled_at.remove(&own.listing_id);
        ruled.or_else(|| market_at.get(&own.product).cloned())
    });
    let openings: Option<_> = openings.collect();
    openings.map(Ok).ok_or(Error::State)
}
