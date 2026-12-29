//! The listings a policy that is not saved would price: `repricingCandidateCte`,
//! `candidateAssignmentSql` and `listCandidateRepricingProducts`.

use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler},
};
use serde_json::{Value, json};

use super::{column, eligible, listing, rows, stock};
use crate::Product;

/// `RepricingCandidate`.
pub struct Candidate(String);

impl Candidate {
    /// Of a seller's policy `body`, which may take the place of a saved one.
    pub fn new(seller: &str, body: &Value, replacing: Option<&str>) -> Self {
        let mut candidate = json!({ "sellerAccountId": seller, "body": body });
        if let Some(policy) = replacing.filter(|own| !own.is_empty()) {
            candidate["replacingPolicyId"] = policy.into();
        }
        Self(js::stringify(&candidate))
    }

    pub(super) fn json(&self) -> &str {
        &self.0
    }
}

/// `repricingCandidateCte`.
macro_rules! candidate {
    () => {
        "WITH candidate AS (
       SELECT own->>'sellerAccountId' AS seller_account_id,
         own->>'replacingPolicyId' AS replacing_policy_id,
         own->'body'->'scope'->>'kind' AS scope_kind,
         ARRAY(SELECT jsonb_array_elements_text(own->'body'->'scope'->'categoryIds'))
           AS scope_category_ids,
         ARRAY(SELECT jsonb_array_elements_text(own->'body'->'scope'->'listingIds'))
           AS scope_listing_ids,
         ARRAY(SELECT jsonb_array_elements_text(own->'body'->'excludedListingIds'))
           AS excluded_listing_ids,
         own->'body'->'rules' AS rules,
         (own->'body'->>'maxChangesPerDay')::integer AS max_changes_per_day
       FROM (SELECT $3::text::jsonb AS own) AS asked
     )
     "
    };
}

/// `scopeMatchSql`.
macro_rules! in_scope {
    ($policy:literal) => {
        concat!(
            "NOT (listing.listing_id = ANY (",
            $policy,
            ".excluded_listing_ids))
       AND (",
            $policy,
            ".scope_kind = 'all-listings'
         OR (",
            $policy,
            ".scope_kind = 'catalog-filter'
           AND catalog_item.category_ids && ",
            $policy,
            ".scope_category_ids)
         OR (",
            $policy,
            ".scope_kind = 'listing-set'
           AND listing.listing_id = ANY (",
            $policy,
            ".scope_listing_ids)))"
        )
    };
}

/// `specificitySql`.
macro_rules! specificity {
    ($policy:literal) => {
        concat!(
            "CASE ",
            $policy,
            ".scope_kind WHEN 'listing-set' THEN 2 WHEN 'catalog-filter' THEN 1 ELSE 0 END"
        )
    };
}

/// `candidateAssignmentSql`: a listing that no saved policy of its seller would
/// price rather than the candidate.
macro_rules! assigned {
    () => {
        concat!(
            "listing.seller_account_id = candidate.seller_account_id
       AND listing.status <> 'withdrawn'
       AND ",
            in_scope!("candidate"),
            "
       AND NOT EXISTS (
         SELECT FROM pricing_repricing_policies AS competing
         WHERE competing.seller_account_id = candidate.seller_account_id
           AND competing.status = 'active'
           AND competing.policy_id IS DISTINCT FROM candidate.replacing_policy_id
           AND ",
            in_scope!("competing"),
            "
           AND (",
            specificity!("competing"),
            " > ",
            specificity!("candidate"),
            "
             OR (",
            specificity!("competing"),
            " = ",
            specificity!("candidate"),
            "
               AND competing.updated_at >= statement_timestamp()))
       )"
        )
    };
}

/// The listings the candidate would price, as `RepricingRoundListing`.
pub(super) const LISTINGS: &str = concat!(
    candidate!(),
    listing!(),
    "'policyId', COALESCE(candidate.replacing_policy_id, 'repricing-candidate'),
       'policyRevision', statement_timestamp()::text,
       'rules', candidate.rules,
       'maxChangesPerDay', candidate.max_changes_per_day,
       'economics', NULL)
     FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
       AS products(catalog_catalog_item_id, product_id, place)
     JOIN pricing_market_listing_inputs AS listing USING (catalog_catalog_item_id, product_id)
     CROSS JOIN candidate
     ",
    stock!(),
    "WHERE ",
    eligible!(),
    "
       AND ",
    assigned!(),
    "
     ORDER BY listing.listing_id"
);

/// The next products after `$1` and `$2` with a listing the candidate would price.
const PRODUCTS: &str = concat!(
    candidate!(),
    "SELECT DISTINCT listing.catalog_catalog_item_id, listing.product_id
     FROM pricing_market_listing_inputs AS listing
     CROSS JOIN candidate
     LEFT JOIN pricing_catalog_item_inputs AS catalog_item
       ON catalog_item.catalog_item_id = listing.catalog_catalog_item_id
     WHERE ",
    eligible!(),
    "
       AND ",
    assigned!(),
    "
       AND ($1::text IS NULL
         OR (listing.catalog_catalog_item_id, listing.product_id) > ($1::text, $2::text))
     ORDER BY listing.catalog_catalog_item_id, listing.product_id
     LIMIT 500"
);

/// `listCandidateRepricingProducts`: a page of the products `after` one.
pub async fn candidate_products(
    handler: &Handler<'_>,
    candidate: &Candidate,
    after: Option<&Product>,
) -> Result<Vec<Product>, Error> {
    let item = after.map(|own| &own.catalog_item_id);
    let id = after.map(|own| &own.product_id);
    let page = rows(handler, PRODUCTS, &[&item, &id, &candidate.json()]).await?;
    let product = |row: &_| {
        Ok(Product {
            catalog_item_id: column(row, 0)?,
            product_id: column(row, 1)?,
        })
    };
    page.iter().map(product).collect()
}
