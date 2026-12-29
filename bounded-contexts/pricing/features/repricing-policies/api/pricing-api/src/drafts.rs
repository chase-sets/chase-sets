//! What a policy that is still being written comes to: the body of a preset, which is `compilePresetBody` of
//! `domain/authoring-intent.ts`, and the listings a scope has, which is `previewRepricingScope` of
//! `read-model/controls.ts`. Neither changes anything.

use crate::{authored, dry_runs, history, invalid, policies};
use chase_sets_api_mounts::{
    Answer, Body, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// `POST /account/repricing-policies/presets/compile`
pub async fn compile(body: Body) -> Result<Answer, Failed> {
    let given = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let compiled = given.as_ref().and_then(authored::compiled);
    Ok(compiled.map_or_else(invalid, Answer::ok))
}

/// `scopeMatchSql`
fn matches(policy: &str) -> String {
    format!(
        "NOT (listing.listing_id = ANY ({policy}.excluded_listing_ids)) \
         AND ({policy}.scope_kind = 'all-listings' \
             OR ({policy}.scope_kind = 'catalog-filter' \
                 AND catalog_item.category_ids && {policy}.scope_category_ids) \
             OR ({policy}.scope_kind = 'listing-set' \
                 AND listing.listing_id = ANY ({policy}.scope_listing_ids)))"
    )
}

/// `specificitySql`
fn specificity(policy: &str) -> String {
    format!(
        "CASE {policy}.scope_kind WHEN 'listing-set' THEN 2 WHEN 'catalog-filter' THEN 1 ELSE 0 END"
    )
}

/// The one statement of `previewRepricingScope`: which listings a scope has, which of them its policy would
/// price, and which policies price the others or would lose theirs to it.
fn preview() -> String {
    let [candidate, policy, competing] = ["candidate", "policy", "competing"].map(matches);
    let [own, saved, other] = ["candidate", "policy", "competing"].map(specificity);
    format!(
        "WITH candidate AS ( \
            SELECT $3::jsonb->>'sellerAccountId' AS seller_account_id, \
                $3::jsonb->>'replacingPolicyId' AS replacing_policy_id, \
                $3::jsonb->'body'->'scope'->>'kind' AS scope_kind, \
                ARRAY(SELECT jsonb_array_elements_text($3::jsonb->'body'->'scope'->'categoryIds')) \
                    AS scope_category_ids, \
                ARRAY(SELECT jsonb_array_elements_text($3::jsonb->'body'->'scope'->'listingIds')) \
                    AS scope_listing_ids, \
                ARRAY(SELECT jsonb_array_elements_text($3::jsonb->'body'->'excludedListingIds')) \
                    AS excluded_listing_ids \
        ), ranked AS ( \
            SELECT listing.listing_id, policy.policy_id, \
                row_number() OVER ( \
                    PARTITION BY listing.listing_id \
                    ORDER BY {saved} DESC, policy.updated_at DESC, policy.policy_id DESC \
                ) AS place \
            FROM pricing_market_listing_inputs AS listing \
            JOIN pricing_repricing_policies AS policy \
                ON policy.seller_account_id = listing.seller_account_id \
                AND policy.status = 'active' \
                AND policy.policy_id IS DISTINCT FROM $2::text \
                AND NOT EXISTS ( \
                    SELECT FROM pricing_repricing_halts AS halt \
                    WHERE halt.seller_account_id = listing.seller_account_id AND halt.engaged \
                ) \
            LEFT JOIN pricing_catalog_item_inputs AS catalog_item \
                ON catalog_item.catalog_item_id = listing.catalog_catalog_item_id \
            WHERE listing.seller_account_id = $1 AND listing.status <> 'withdrawn' AND {policy} \
        ), matches AS ( \
            SELECT assignment.policy_id, policy.name, remaining.policy_id AS remaining_policy_id, \
                remaining_policy.name AS remaining_policy_name, \
                NOT EXISTS ( \
                    SELECT FROM pricing_repricing_policies AS competing \
                    WHERE competing.seller_account_id = candidate.seller_account_id \
                        AND competing.status = 'active' \
                        AND competing.policy_id IS DISTINCT FROM candidate.replacing_policy_id \
                        AND {competing} \
                        AND ({other} > {own} \
                            OR ({other} = {own} AND competing.updated_at >= statement_timestamp())) \
                ) AND NOT EXISTS ( \
                    SELECT FROM pricing_repricing_halts AS halt \
                    WHERE halt.seller_account_id = candidate.seller_account_id AND halt.engaged \
                ) AS governed \
            FROM pricing_market_listing_inputs AS listing \
            CROSS JOIN candidate \
            LEFT JOIN pricing_catalog_item_inputs AS catalog_item \
                ON catalog_item.catalog_item_id = listing.catalog_catalog_item_id \
            LEFT JOIN pricing_repricing_policy_assignments AS assignment \
                ON assignment.listing_id = listing.listing_id \
            LEFT JOIN pricing_repricing_policies AS policy ON policy.policy_id = assignment.policy_id \
            LEFT JOIN ranked AS remaining \
                ON remaining.listing_id = listing.listing_id AND remaining.place = 1 \
            LEFT JOIN pricing_repricing_policies AS remaining_policy \
                ON remaining_policy.policy_id = remaining.policy_id \
            WHERE listing.seller_account_id = $1 \
                AND candidate.replacing_policy_id IS NOT DISTINCT FROM $2::text \
                AND listing.status <> 'withdrawn' \
                AND {candidate} \
        ), affected AS ( \
            SELECT CASE WHEN governed THEN policy_id ELSE remaining_policy_id END AS policy_id, \
                CASE WHEN governed THEN name ELSE remaining_policy_name END AS name, governed \
            FROM matches \
        ), counts AS ( \
            SELECT policy_id, name, governed, count(*)::integer AS count \
            FROM affected \
            WHERE policy_id IS NOT NULL AND policy_id IS DISTINCT FROM $2::text \
            GROUP BY policy_id, name, governed \
        ), told AS ( \
            SELECT governed, jsonb_agg( \
                jsonb_build_object('policyId', policy_id, 'name', name, 'count', count) ORDER BY policy_id \
            ) AS policies \
            FROM counts \
            GROUP BY governed \
        ) \
        SELECT (SELECT count(*)::integer FROM matches) AS matching, \
            (SELECT count(*)::integer FROM matches WHERE governed) AS governed, \
            COALESCE((SELECT policies FROM told WHERE NOT governed), '[]'::jsonb) AS \"shadowedBy\", \
            COALESCE((SELECT policies FROM told WHERE governed), '[]'::jsonb) AS \"takenFrom\""
    )
}

/// `idList`
fn is_ids(value: Option<&Value>) -> bool {
    let is_one = |id: &Value| id.as_str().is_some_and(|id| !js::trim(id).is_empty());
    let ids = value.and_then(Value::as_array);
    ids.is_some_and(|ids| ids.iter().all(is_one))
}

/// `validScope`
fn is_scope(scope: Option<&Value>) -> bool {
    let at = |name: &str| scope.and_then(|scope| scope.get(name));
    let has = |name: &str| is_ids(at(name)) && at(name) != Some(&json!([]));
    match at("kind").and_then(Value::as_str) {
        Some("all-listings") => true,
        Some("catalog-filter") => has("categoryIds"),
        Some("listing-set") => has("listingIds"),
        _ => false,
    }
}

/// `POST /account/repricing-policies/scope-preview`
pub async fn scope(db: &Pool, account: &str, body: Body) -> Result<Answer, Failed> {
    let given = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some(given) = given.filter(Value::is_object) else {
        return Ok(invalid());
    };
    let replacing = match given.get("replacingPolicyId") {
        None => None,
        Some(Value::String(policy)) => Some(policy.as_str()),
        Some(_) => return Ok(invalid()),
    };
    if let Some(policy) = replacing {
        let policy = history::policy(&mut db.session().await?, policy).await?;
        if !policies::is_of(&policy, account) {
            return Ok(dry_runs::missing());
        }
    }
    let excluded = given.get("excludedListingIds");
    if !is_scope(given.get("scope")) || excluded.is_some() && !is_ids(excluded) {
        return Ok(invalid());
    }
    let mut candidate = json!({
        "sellerAccountId": account,
        "body": { "scope": given["scope"], "excludedListingIds": excluded.unwrap_or(&json!([])) },
    });
    if let Some(policy) = replacing {
        candidate["replacingPolicyId"] = policy.into();
    }
    let candidate = js::stringify(&candidate);
    let of = [
        Bind::Text(account),
        Bind::Maybe(replacing),
        Bind::Text(&candidate),
    ];
    let told = rows::all(db, &preview(), &of).await?.pop();
    told.map(|told| Answer::ok(told.into()))
        .ok_or_else(rows::unread)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scope_names_what_it_has() {
        for scope in [
            json!({ "kind": "all-listings", "listingIds": 5 }),
            json!({ "kind": "catalog-filter", "categoryIds": [" cat_1"] }),
            json!({ "kind": "listing-set", "listingIds": ["lst_1", "lst_1"], "categoryIds": [] }),
        ] {
            assert!(is_scope(Some(&scope)), "{scope}");
        }
        assert!(!is_scope(None));
        for scope in [
            json!(null),
            json!("all-listings"),
            json!([]),
            json!({ "kind": "another" }),
            json!({ "kind": "catalog-filter", "listingIds": ["lst_1"] }),
            json!({ "kind": "catalog-filter", "categoryIds": [] }),
            json!({ "kind": "catalog-filter", "categoryIds": "cat_1" }),
            json!({ "kind": "listing-set", "listingIds": ["lst_1", 2] }),
            json!({ "kind": "listing-set", "listingIds": ["\u{a0}"] }),
        ] {
            assert!(!is_scope(Some(&scope)), "{scope}");
        }
    }
}
