//! What a provider calls a set, as proposed for one of ours, by the set it is proposed for.
//! `provider-scope-mapping/api/route.ts`, `scope-coverage-admin-contracts.ts` and
//! `read-model/scope-coverage-queries.ts`.

use crate::{
    dates, order, scopes,
    table::{Row, midnight, positive},
};
use chase_sets_api_mounts::{
    Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

pub const ALL: &str = "/api/catalog/provider-scope-mappings";
pub const INBOX: &str = "/api/catalog/provider-scope-mappings/inbox";

pub const SCHEMA: &str = "catalog-scope-coverage-v1";

/// How sure a provider's name for a set must be to be counted as likely.
pub const LIKELY: [&str; 2] = ["exact", "high"];

/// A text that says something, as it is written.
fn said(value: &Value) -> Value {
    let text = value.as_str().filter(|text| !js::trim(text).is_empty());
    text.into()
}

fn part(row: &Row, name: &str) -> Map<String, Value> {
    row[name].as_object().cloned().unwrap_or_default()
}

pub fn is_likely(row: &Row) -> bool {
    LIKELY.iter().any(|tier| row["confidence"] == *tier)
}

/// `mapProviderScopeMappingCandidate`
pub fn candidate(row: &Row, is_likely: bool) -> Value {
    let language = Value::Object(part(row, "language_coordinates"));
    let provenance = Value::Object(part(row, "provenance"));
    json!({
        "mappingId": row["mapping_id"],
        "scopeRecordId": row["scope_record_id"],
        "providerKey": row["provider_key"],
        "unitKey": row["unit_key"],
        "coordinates": {
            "productLineId": row["product_line_id"],
            "seriesId": row["series_id"],
            "setId": row["set_id"],
            "setName": row["set_name"],
            "language": {
                "languageCode": said(&language["languageCode"]),
                "providerLanguageCode": said(&language["providerLanguageCode"]),
                "providerLanguageId": said(&language["providerLanguageId"]),
                "providerLocale": said(&language["providerLocale"]),
                "providerLanguageName": said(&language["providerLanguageName"]),
            },
        },
        "confidence": row["confidence"],
        "reviewStatus": row["review_status"],
        "provenance": {
            "source": provenance["source"].as_str().unwrap_or_default(),
            "sourceId": said(&provenance["sourceId"]),
            "sourceProfileKey": said(&provenance["sourceProfileKey"]),
            "sourceProfileVersion": said(&provenance["sourceProfileVersion"]),
            "mappingFingerprint": said(&provenance["mappingFingerprint"]),
        },
        "evidence": part(row, "evidence"),
        "disposition": row["disposition"],
        "dispositionReason": row["disposition_reason"],
        "highConfidence": is_likely,
        "reviewable": row["review_status"] == "proposed",
        "lastActor": row["last_actor"],
        "lastReason": row["last_reason"],
        "proposedAt": row["proposed_at"],
        "reviewedAt": row["reviewed_at"],
        "updatedAt": row["updated_at"],
    })
}

/// What is proposed for one set.
struct Group<'a> {
    scope: &'a Row,
    candidates: Vec<Value>,
    likely: usize,
}

impl Group<'_> {
    fn name(&self) -> &str {
        self.scope["scope_name"].as_str().unwrap_or_default()
    }

    fn told(&self) -> Value {
        json!({
            "scopeRecordId": self.scope["scope_record_id"],
            "scopeName": self.scope["scope_name"],
            "productDomain": self.scope["scope_product_domain"],
            "scopeKind": self.scope["scope_kind"],
            "officialSetCode": self.scope["scope_official_set_code"],
            "releaseDate": self.scope["scope_release_date"],
            "isDraftCanonicalRecord": self.scope["scope_lifecycle_status"] == "draft",
            "candidates": self.candidates,
            "counts": { "total": self.candidates.len(), "highConfidence": self.likely },
        })
    }
}

/// The sets by name, each with what is proposed for it, the oldest first.
fn groups(rows: &[Row]) -> Vec<Group<'_>> {
    let mut groups: Vec<Group<'_>> = Vec::new();
    let mut at: HashMap<&str, usize> = HashMap::new();
    for row in rows {
        let id = row["scope_record_id"].as_str().unwrap_or_default();
        let at = *at.entry(id).or_insert_with(|| {
            groups.push(Group {
                scope: row,
                candidates: Vec::new(),
                likely: 0,
            });
            groups.len() - 1
        });
        let is_likely = is_likely(row);
        groups[at].candidates.push(candidate(row, is_likely));
        groups[at].likely += usize::from(is_likely);
    }
    groups.sort_by(|left, right| order::compare(left.name(), right.name()));
    groups
}

/// `listUnmappedScopeInboxRows`
fn select(of_domain: bool) -> String {
    let (only, limit) = if of_domain {
        (" AND r.product_domain = $1", "$2")
    } else {
        ("", "$1")
    };
    format!(
        "SELECT m.mapping_id, m.scope_record_id, m.provider_key, m.unit_key, m.product_line_id, m.series_id, m.set_id, m.set_name, m.language_coordinates, m.confidence, m.review_status, m.provenance, m.evidence, m.disposition, m.disposition_reason, m.last_actor, m.last_reason, m.proposed_at, m.reviewed_at, m.updated_at, r.product_domain AS scope_product_domain, r.scope_kind AS scope_kind, r.name AS scope_name, r.official_set_code AS scope_official_set_code, {}, r.lifecycle_status AS scope_lifecycle_status FROM catalog_provider_scope_mappings m JOIN catalog_scope_records r ON r.scope_record_id = m.scope_record_id WHERE m.review_status = 'proposed'{only} ORDER BY m.proposed_at ASC LIMIT {limit}",
        midnight("r.release_date", "scope_release_date")
    )
}

pub async fn inbox(db: &Pool, query: &Query) -> Result<Value, Failed> {
    let domain = query.decoded("productDomain").map(js::trim);
    let domain = domain.filter(|domain| scopes::PRODUCT_DOMAINS.contains(domain));
    let limit = positive(query.decoded("limit")).unwrap_or(1000);
    let mut binds: Vec<Bind<'_>> = domain.map(Bind::Text).into_iter().collect();
    binds.push(Bind::Whole(limit));
    let rows = rows::all(db, &select(domain.is_some()), &binds).await?;
    let groups = groups(&rows);
    Ok(json!({
        "schemaVersion": SCHEMA,
        "generatedAt": time::iso(dates::now()),
        "groups": groups.iter().map(Group::told).collect::<Vec<_>>(),
        "counts": {
            "totalGroups": groups.len(),
            "totalCandidates": rows.len(),
            "highConfidenceCandidates": groups.iter().map(|group| group.likely).sum::<usize>(),
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(scope: &str, name: &str, confidence: &str) -> Row {
        let row = json!({
            "mapping_id": format!("{scope}-{confidence}"), "scope_record_id": scope,
            "provider_key": "tcgdex", "unit_key": "cards", "product_line_id": null,
            "series_id": null, "set_id": "sv1", "set_name": null,
            "language_coordinates": { "languageCode": " ja ", "providerLocale": " ", "providerLanguageId": 7 },
            "confidence": confidence, "review_status": "proposed", "provenance": ["x"],
            "evidence": "x", "disposition": null, "disposition_reason": null, "last_actor": null,
            "last_reason": null, "proposed_at": "a", "reviewed_at": null, "updated_at": "b",
            "scope_product_domain": "pokemon", "scope_kind": "set", "scope_name": name,
            "scope_official_set_code": null, "scope_release_date": null,
            "scope_lifecycle_status": "draft",
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn sets_are_told_by_name_with_what_is_proposed_for_each() {
        let rows = [
            row("ref_1", "b", "manual"),
            row("ref_2", "B", "exact"),
            row("ref_3", "a", "high"),
            row("ref_1", "b", "high"),
        ];
        let told: Vec<String> = groups(&rows)
            .iter()
            .map(|group| {
                let told = group.told();
                let ids = told["candidates"].as_array().unwrap().iter();
                let ids: Vec<&str> = ids.map(|one| one["mappingId"].as_str().unwrap()).collect();
                format!("{} {}", ids.join("+"), told["counts"]["highConfidence"])
            })
            .collect();
        assert_eq!(
            told,
            ["ref_3-high 1", "ref_1-manual+ref_1-high 1", "ref_2-exact 1"]
        );
    }

    #[test]
    fn a_coordinate_is_a_text_that_says_something() {
        let told = candidate(&row("ref_1", "a", "exact"), true);
        let language = &told["coordinates"]["language"];
        assert_eq!(language["languageCode"], " ja ");
        for name in [
            "providerLocale",
            "providerLanguageId",
            "providerLanguageName",
        ] {
            assert_eq!(language[name], Value::Null, "{name}");
        }
        assert_eq!(told["provenance"]["source"], "");
        assert_eq!(
            (&told["provenance"]["sourceId"], &told["evidence"]),
            (&Value::Null, &json!({}))
        );
        assert_eq!(told["reviewable"], true);
    }
}
