//! What providers were seen to offer, and the sets proposed from it that the Catalog has no record
//! of. `provider-scope-discovery/api/route.ts`, `refresh-schedule-store.ts` and
//! `read-model/proposal-queries.ts`.

use crate::{
    scopes,
    table::{Filter, containing, positive},
};
use chase_sets_api_mounts::{
    Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const OBSERVATIONS: &str = "/api/catalog/provider-scope-discovery/scope-observations";
pub const PROPOSALS: &str =
    "/api/catalog/provider-scope-discovery/canonical-scope-record-proposals";

const REVIEW_STATUSES: [&str; 3] = ["proposed", "accepted", "rejected"];

/// How many words of a search are looked for.
const WORDS: usize = 8;

/// How many rows are read of a list that names no number, and at most.
const ROWS: (i64, i64) = (500, 2000);

fn limit(query: &Query) -> i64 {
    let (usual, most) = ROWS;
    positive(query.decoded("limit")).map_or(usual, |limit| limit.min(most))
}

fn one_of<'a>(query: &'a Query, name: &str, all: &[&str]) -> Option<&'a str> {
    query.decoded(name).filter(|value| all.contains(value))
}

fn observed(query: &Query) -> Filter {
    let mut filter = Filter::default();
    for (column, name) in [("provider_key", "providerKey"), ("unit_key", "unitKey")] {
        let key = query.decoded(name).map(js::trim).unwrap_or_default();
        if !key.is_empty() {
            filter.with(key.to_lowercase(), |at| format!("{column} = ${at}"));
        }
    }
    let kind = one_of(query, "scopeKind", &["language"]);
    let kind = kind.or_else(|| one_of(query, "scopeKind", &scopes::KINDS));
    if let Some(kind) = kind {
        filter.with(kind, |at| format!("scope_kind = ${at}"));
    }
    filter
}

/// `listProviderScopeObservations`
pub async fn observations(db: &Pool, query: &Query) -> Result<Value, Failed> {
    let filter = observed(query);
    let mut binds = filter.binds();
    binds.push(Bind::Whole(limit(query)));
    // What is new or changed is known only to the scan that finds it.
    let sql = format!(
        r#"SELECT provider_key AS "providerKey", unit_key AS "unitKey", scope_kind AS "scopeKind", source_query_kind AS "sourceQueryKind", language_code AS "languageCode", external_id AS "externalId", label, parents, image_url AS "imageUrl", metadata, observation_hash AS "observationHash", scan_id AS "scanId", scanned_at AS "scannedAt", first_observed_at AS "firstObservedAt", FALSE AS "newlyObserved", FALSE AS "changed" FROM catalog_provider_scope_observations{} ORDER BY first_observed_at DESC, provider_key ASC, unit_key ASC, external_id ASC LIMIT ${}"#,
        filter.sql(),
        binds.len()
    );
    let items = rows::all(db, &sql, &binds).await?;
    Ok(json!({ "items": items, "total": items.len(), "count": items.len() }))
}

fn proposed(query: &Query) -> Filter {
    let mut filter = Filter::default();
    for (column, name, all) in [
        ("review_status", "reviewStatus", &REVIEW_STATUSES[..]),
        ("product_domain", "productDomain", &scopes::PRODUCT_DOMAINS),
        ("scope_kind", "scopeKind", &scopes::KINDS),
    ] {
        if let Some(value) = one_of(query, name, all) {
            filter.with(value, |at| format!("{column} = ${at}"));
        }
    }
    let search = query.decoded("search").unwrap_or_default();
    let words = search.split(js::is_whitespace);
    for word in words.filter(|word| !word.is_empty()).take(WORDS) {
        filter.with(containing(word), |at| {
            format!("(name ILIKE ${at} OR official_set_code ILIKE ${at})")
        });
    }
    filter
}

/// `listScopeRecordProposalPage`
pub async fn proposals(db: &Pool, query: &Query) -> Result<Value, Failed> {
    let filter = proposed(query);
    let (only, mut binds) = (filter.sql(), filter.binds());
    let count = format!("SELECT count(*)::int AS total FROM catalog_scope_record_proposals{only}");
    let total = rows::all(db, &count, &binds).await?;
    let total = total.first().ok_or_else(rows::unread)?["total"].clone();
    let at = binds.len();
    binds.push(Bind::Whole(limit(query)));
    binds.push(Bind::Whole(positive(query.decoded("offset")).unwrap_or(0)));
    let page = format!(
        r#"SELECT proposal_id AS "proposalId", scope_record_id AS "scopeRecordId", product_domain AS "productDomain", scope_kind AS "scopeKind", name, normalized_name AS "normalizedName", official_set_code AS "officialSetCode", to_char(release_date, 'YYYY-MM-DD') AS "releaseDate", language_editions AS "languageEditions", parent_external_ids AS "parentExternalIds", review_status AS "reviewStatus", accepted_scope_record_id AS "acceptedScopeRecordId", evidence, first_proposed_at AS "firstProposedAt", updated_at AS "updatedAt" FROM catalog_scope_record_proposals{only} ORDER BY lower(name) ASC, proposal_id ASC LIMIT ${} OFFSET ${}"#,
        at + 1,
        at + 2
    );
    let items = rows::all(db, &page, &binds).await?;
    Ok(json!({ "items": items, "total": total, "count": items.len() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(filter: &Filter) -> (String, String) {
        let values: Vec<String> = filter
            .binds()
            .iter()
            .map(|bind| format!("{bind:?}"))
            .collect();
        (filter.sql(), values.join(" "))
    }

    #[test]
    fn a_key_is_looked_for_in_small_letters_and_a_kind_as_it_is_written() {
        let of = |query: &str| told(&observed(&Query::parse(Some(query))));
        let (sql, values) = of("providerKey=+TCGdex+&unitKey=Cards&scopeKind=language");
        assert_eq!(
            sql,
            " WHERE provider_key = $1 AND unit_key = $2 AND scope_kind = $3"
        );
        assert_eq!(values, r#"Text("tcgdex") Text("cards") Text("language")"#);
        assert_eq!(of("scopeKind=set").0, " WHERE scope_kind = $1");
        assert_eq!(
            of("providerKey=+&scopeKind=+set"),
            (String::new(), String::new())
        );
    }

    #[test]
    fn a_proposal_is_found_by_eight_words_of_its_name_or_code() {
        let of = |query: &str| told(&proposed(&Query::parse(Some(query))));
        let (sql, values) = of("search=+a%25%09b_&scopeKind=language&productDomain=magic");
        assert_eq!(
            sql,
            " WHERE product_domain = $1 AND (name ILIKE $2 OR official_set_code ILIKE $2) AND (name ILIKE $3 OR official_set_code ILIKE $3)"
        );
        assert_eq!(values, r#"Text("magic") Text("%a\\%%") Text("%b\\_%")"#);
        let (sql, _) = of("search=1+2+3+4+5+6+7+8+9&reviewStatus=proposed&scopeKind=set");
        assert!(sql.contains("$10") && !sql.contains("$11"), "{sql}");
    }

    #[test]
    fn a_list_has_five_hundred_rows_and_never_more_than_two_thousand() {
        for (query, rows) in [
            ("", 500),
            ("limit=0", 500),
            ("limit=2", 2),
            ("limit=1e300", 2000),
        ] {
            assert_eq!(limit(&Query::parse(Some(query))), rows, "{query}");
        }
    }
}
