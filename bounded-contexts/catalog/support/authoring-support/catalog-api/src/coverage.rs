//! What each provider has of one of our sets: whether it knows the set, and whether anything was read
//! and published of it. `getScopeCoverageMatrix` of `provider-scope-mapping/api/runtime.ts`.

use crate::{
    dates,
    mappings::{SCHEMA, candidate, is_likely},
    order,
    profile::{self, Unit},
    table::{Row, iso_utc, midnight},
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind, unread},
};
use chase_sets_catalog_provider_scope_refresh_runner::scope::Domain;
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{js, time};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub const ONE: &str = "/api/catalog/provider-scope-mappings/coverage/{scopeRecordId}";
pub const NOT_FOUND: &str = "Scope record not found.";

/// `listScopeObservationSyncStatuses`
const READ: &str = "WITH held AS ( SELECT member.provider_key, COUNT(DISTINCT member.observation_id) AS total, COUNT(DISTINCT member.observation_id) FILTER (WHERE candidate.applied_catalog_item_id IS NOT NULL) AS promoted FROM catalog_merge_candidates candidate JOIN catalog_merge_candidate_observations member ON member.candidate_id = candidate.candidate_id WHERE candidate.scope_record_id = $1 GROUP BY member.provider_key ), summarized AS ( SELECT summary.provider_key, SUM(summary.total_observations) AS total, SUM(summary.promoted_observations) AS promoted FROM catalog_source_observation_integration_scope_summaries summary WHERE EXISTS ( SELECT 1 FROM catalog_provider_scope_mappings mapping WHERE mapping.scope_record_id = $1 AND mapping.review_status IN ('accepted', 'auto-accepted') AND mapping.provider_key = summary.provider_key AND COALESCE(mapping.product_line_id, '') = summary.product_line_id AND COALESCE(mapping.series_id, '') = summary.series_id AND COALESCE(mapping.set_id, mapping.set_name) = summary.expansion_id ) GROUP BY summary.provider_key ) SELECT provider_key, GREATEST(held.total, summarized.total, 0)::text AS total, GREATEST(held.promoted, summarized.promoted, 0)::text AS promoted FROM held FULL JOIN summarized USING (provider_key)";

const PROFILES: &str = "SELECT provider_key, ingestion_unit_key, profile_json FROM catalog_provider_integration_profile_versions WHERE active AND lifecycle = 'active' ORDER BY provider_key ASC, profile_version DESC, profile_key ASC";

/// `tcgplayerSetNameUnits`: they read the names of sets, and no set has to have them.
const NAMES: [&str; 5] = [
    "tcgplayer:mtg:single-card:source-observation-import",
    "tcgplayer:yugioh:single-card:source-observation-import",
    "tcgplayer:pokemon:single-card:source-observation-import",
    "tcgplayer:one-piece:single-card:source-observation-import",
    "tcgplayer:lorcana:single-card:source-observation-import",
];

/// How a provider is read now, for one unit.
struct Active {
    provider: String,
    unit: Unit,
    capabilities: Vec<Value>,
    scopes: Vec<Value>,
}

impl Active {
    /// None for one whose profile is not active itself.
    fn read(row: &Row) -> Result<Option<Self>, Failed> {
        let text = |name: &str| row[name].as_str().ok_or_else(unread);
        let profile = profile::stored(&row["profile_json"])?;
        if !profile::is(&profile, "status", "active")? {
            return Ok(None);
        }
        Ok(Some(Self {
            provider: text("provider_key")?.to_owned(),
            unit: Unit::parse(text("ingestion_unit_key")?).ok_or_else(unread)?,
            capabilities: profile::list(&profile, "capabilities")?.to_vec(),
            scopes: profile::list(&profile, "supportedScopes")?.to_vec(),
        }))
    }

    fn can(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|one| one == capability)
    }

    /// `unitMatchesCatalogSyncScope`
    fn serves(&self, domain: Option<Domain>, kind: &str) -> bool {
        let names: &[&str] = match kind {
            "expansion" | "set" => &["expansion", "set-name"],
            "series" => &["series"],
            "product-line" => &["product-line/category"],
            _ => &["product/card", "product"],
        };
        let mut scopes = self.scopes.iter();
        domain.is_some_and(|domain| Domain::named(&self.unit.domain) == Some(domain))
            && scopes.any(|one| names.iter().any(|name| one == name))
    }
}

/// The providers a set is to be read from, each with every unit of it that is.
/// `coverageRequiredProviderUnits`
fn wanted<'a>(
    active: &'a [Active],
    (domain, kind): (Option<Domain>, &str),
    mappings: &[Row],
) -> Vec<(&'a str, &'a str)> {
    let without = mappings.iter();
    let without = without.filter(|row| row["disposition"] == "no-equivalent");
    let without: HashSet<&str> = without.filter_map(|row| row["unit_key"].as_str()).collect();
    let import = active.iter().filter(|one| one.can(profile::IMPORT));
    let serving: Vec<&Active> = import.filter(|one| one.serves(domain, kind)).collect();
    let mut wanted: Vec<(&str, &str)> = Vec::new();
    let mut seen = HashSet::new();
    for one in &serving {
        let unit = one.unit.key.as_str();
        if without.contains(unit)
            || NAMES.contains(&unit)
            || !one.can("catalog-item-promotion")
            || !seen.insert(unit)
        {
            continue;
        }
        let first = serving.iter().find(|first| first.unit.key == unit);
        let provider = first.map_or(one.provider.as_str(), |first| first.provider.as_str());
        wanted.push((provider, unit));
    }
    wanted
}

fn is_accepted(row: &Row) -> bool {
    row["review_status"] == "accepted" || row["review_status"] == "auto-accepted"
}

fn told(row: &Row) -> Value {
    candidate(row, is_likely(row))
}

/// `computeScopeCoverageState`
fn state(row: &Row, (seen, published): (i64, i64)) -> &'static str {
    if is_accepted(row) {
        if published > 0 {
            "settled"
        } else if seen > 0 {
            "synced"
        } else {
            "mapped"
        }
    } else if row["review_status"] == "proposed" {
        "available"
    } else {
        "not-offered"
    }
}

/// One provider and what it calls the set, the accepted name first or else the first of them, and which of
/// the units it is to be read by have no name at all.
fn provider(name: &str, rows: &[&Row], units: &[&str], read: (i64, i64)) -> Value {
    let mut unnamed = units.to_vec();
    unnamed.retain(|unit| !rows.iter().any(|row| row["unit_key"] == *unit));
    unnamed.sort_by(|left, right| order::compare(left, right));
    let accepted = rows.iter().find(|row| is_accepted(row));
    let Some(one) = accepted.or(rows.first()).copied() else {
        return json!({
            "providerKey": name,
            "unitKey": units.last(),
            "state": "not-offered",
            "mapping": null,
            "acceptedMappings": [],
            "mappings": [],
            "unitsWithoutMapping": unnamed,
            "syncedObservations": 0,
            "promotedObservations": 0,
        });
    };
    let (seen, published) = if is_accepted(one) { read } else { (0, 0) };
    let mut rows = rows.to_vec();
    rows.sort_by(|left, right| {
        let by = |name: &str| {
            let text = |row: &Row| row[name].as_str().unwrap_or_default().to_owned();
            order::compare(&text(left), &text(right))
        };
        by("unit_key").then_with(|| by("mapping_id"))
    });
    let accepted = rows.iter().copied().filter(|row| is_accepted(row));
    json!({
        "providerKey": name,
        "unitKey": one["unit_key"],
        "state": state(one, (seen, published)),
        "mapping": told(one),
        "acceptedMappings": accepted.map(told).collect::<Vec<_>>(),
        "mappings": rows.iter().copied().map(told).collect::<Vec<_>>(),
        "unitsWithoutMapping": unnamed,
        "syncedObservations": seen,
        "promotedObservations": published,
    })
}

/// `buildScopeCoverageMatrix`, as far as its providers.
fn providers(
    mappings: &[Row],
    wanted: &[(&str, &str)],
    read: &HashMap<String, (i64, i64)>,
) -> Vec<Value> {
    let mut all: Vec<(&str, Vec<&Row>)> = Vec::new();
    for row in mappings {
        let name = row["provider_key"].as_str().unwrap_or_default();
        match all.iter_mut().find(|(of, _)| *of == name) {
            Some((_, rows)) => rows.push(row),
            None => all.push((name, vec![row])),
        }
    }
    for (name, _) in wanted {
        if !all.iter().any(|(of, _)| of == name) {
            all.push((name, Vec::new()));
        }
    }
    all.sort_by(|(left, _), (right, _)| order::compare(left, right));
    let all = all.iter().map(|(name, rows)| {
        let units = wanted.iter().filter(|(of, _)| of == name);
        let units: Vec<&str> = units.map(|(_, unit)| *unit).collect();
        let read = read.get(*name).copied().unwrap_or_default();
        provider(name, rows, &units, read)
    });
    all.collect()
}

pub async fn one(db: &Pool, id: &str) -> Result<Option<Value>, Failed> {
    let id = js::trim(id);
    if id.is_empty() {
        return Ok(None);
    }
    let sql = format!(
        "SELECT scope_record_id, product_domain, scope_kind, name, official_set_code, {}, lifecycle_status FROM catalog_scope_records WHERE scope_record_id = $1",
        midnight("release_date", "release_date")
    );
    let Some(set) = rows::all(db, &sql, &[Bind::Text(id)]).await?.pop() else {
        return Ok(None);
    };
    let sql = format!(
        "SELECT mapping_id, scope_record_id, provider_key, unit_key, product_line_id, series_id, set_id, set_name, language_coordinates, confidence, review_status, provenance, evidence, disposition, disposition_reason, last_actor, last_reason, {}, {}, {} FROM catalog_provider_scope_mappings WHERE scope_record_id = $1 ORDER BY provider_key ASC, unit_key ASC, catalog_provider_scope_mappings.updated_at DESC",
        iso_utc("proposed_at", "proposed_at"),
        iso_utc("reviewed_at", "reviewed_at"),
        iso_utc("updated_at", "updated_at")
    );
    let mappings = rows::all(db, &sql, &[Bind::Text(id)]).await?;
    let active = rows::all(db, PROFILES, &[]).await?;
    let active = active
        .iter()
        .filter_map(|row| Active::read(row).transpose());
    let active: Vec<Active> = active.collect::<Result<_, _>>()?;
    let read = rows::all(db, READ, &[Bind::Text(id)]).await?;
    let read = read.iter().map(|row| {
        let number = |name: &str| row[name].as_str()?.parse().ok();
        let name = row["provider_key"].as_str()?.to_owned();
        Some((name, (number("total")?, number("promoted")?)))
    });
    let read: HashMap<String, (i64, i64)> = read.collect::<Option<_>>().ok_or_else(unread)?;
    let domain = set["product_domain"].as_str().and_then(Domain::named);
    let kind = set["scope_kind"].as_str().unwrap_or_default();
    let wanted = wanted(&active, (domain, kind), &mappings);
    Ok(Some(json!({
        "schemaVersion": SCHEMA,
        "generatedAt": time::iso(dates::now()),
        "scopeRecordId": set["scope_record_id"],
        "scopeName": set["name"],
        "productDomain": set["product_domain"],
        "scopeKind": set["scope_kind"],
        "officialSetCode": set["official_set_code"],
        "releaseDate": set["release_date"],
        "lifecycleStatus": set["lifecycle_status"],
        "providers": providers(&mappings, &wanted, &read),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn active(provider: &str, domain: &str, form: &str, scopes: &[&str], can: &[&str]) -> Active {
        let texts = |all: &[&str]| all.iter().map(|one| Value::from(*one)).collect();
        let key = format!("{provider}:{domain}:{form}:{}", profile::IMPORT);
        Active {
            provider: provider.into(),
            unit: Unit::parse(&key).unwrap(),
            capabilities: texts(can),
            scopes: texts(scopes),
        }
    }

    fn mapping(id: &str, provider: &str, unit: &str, status: &str) -> Row {
        let empty = [
            "product_line_id",
            "series_id",
            "set_id",
            "set_name",
            "language_coordinates",
            "provenance",
            "evidence",
            "disposition",
            "disposition_reason",
            "last_actor",
            "last_reason",
            "proposed_at",
            "reviewed_at",
            "updated_at",
        ];
        let empty = empty.map(|name| (name, Value::Null));
        let said = [
            ("mapping_id", id),
            ("scope_record_id", "csr_1"),
            ("provider_key", provider),
            ("unit_key", unit),
            ("review_status", status),
            ("confidence", "exact"),
        ];
        let said = said.map(|(name, value)| (name, Value::from(value)));
        let all = said.into_iter().chain(empty);
        all.map(|(name, value)| (name.to_owned(), value)).collect()
    }

    const FULL: [&str; 2] = [profile::IMPORT, "catalog-item-promotion"];

    #[test]
    fn a_set_is_wanted_from_whoever_has_its_cards() {
        let set: &[&str] = &["expansion"];
        let all = [
            active("tcgdex", "pokemon", "single-card", set, &FULL),
            active("tcgdex", "pokemon", "sealed", &["set-name"], &FULL),
            active("lorcast", "lorcana", "single-card", set, &FULL),
            active("scryfall", "mtg", "single-card", set, &FULL),
            active("tcgplayer", "pokemon", "single-card", set, &FULL),
            active("pictures", "pokemon", "single-card", set, &FULL[..1]),
            active("later", "pokemon", "single-card", set, &FULL[1..]),
            active(
                "lines",
                "pokemon",
                "cards",
                &["product-line/category"],
                &FULL,
            ),
        ];
        let of = |domain, kind, mappings: &[Row]| {
            let wanted = wanted(&all, (Domain::named(domain), kind), mappings);
            let units = wanted.iter().map(|(name, unit)| {
                let form = unit.split(':').nth(2).unwrap();
                format!("{name} {form}")
            });
            units.collect::<Vec<_>>().join(", ")
        };
        assert_eq!(
            of("pokemon", "set", &[]),
            "tcgdex single-card, tcgdex sealed"
        );
        assert_eq!(of("pokemon", "product-line", &[]), "lines cards");
        assert_eq!(of("pokemon", "series", &[]), "");
        assert_eq!(of("magic", "expansion", &[]), "scryfall single-card");
        assert_eq!(of("chess", "set", &[]), "");
        let mut none = mapping("a", "other", &all[1].unit.key, "rejected");
        none.insert("disposition".into(), "no-equivalent".into());
        assert_eq!(of("pokemon", "set", &[none]), "tcgdex single-card");
    }

    #[test]
    fn a_provider_is_as_far_as_its_accepted_name() {
        let rows = [
            mapping("c", "b", "cards", "proposed"),
            mapping("b", "b", "cards", "accepted"),
            mapping("a", "b", "cards", "auto-accepted"),
            mapping("d", "B", "cards", "proposed"),
            mapping("e", "c", "cards", "revoked"),
            mapping("f", "d", "cards", "accepted"),
            mapping("g", "e", "cards", "accepted"),
            mapping("h", "b", "boxes", "rejected"),
        ];
        let read = [("b", (3, 1)), ("B", (3, 1)), ("d", (2, 0))];
        let read = read.map(|(name, read)| (name.to_owned(), read)).into();
        let wanted = [
            ("a", "some"),
            ("c", "some"),
            ("b", "cards"),
            ("a", "more"),
            ("c", "cards"),
            ("c", "Lots"),
        ];
        let told = providers(&rows, &wanted, &read);
        let told = told.iter().map(|one| {
            let ids = |name: &str| {
                let all = one[name].as_array().unwrap().iter();
                let all = all.map(|one| one["mappingId"].as_str().or(one.as_str()).unwrap());
                all.collect::<Vec<_>>().join(" ")
            };
            format!(
                "{} {} {} {} [{}] [{}] [{}] {}/{}",
                one["providerKey"].as_str().unwrap(),
                one["unitKey"].as_str().unwrap(),
                one["state"].as_str().unwrap(),
                one["mapping"]["mappingId"].as_str().unwrap_or("-"),
                ids("acceptedMappings"),
                ids("mappings"),
                ids("unitsWithoutMapping"),
                one["promotedObservations"],
                one["syncedObservations"],
            )
        });
        assert_eq!(
            told.collect::<Vec<_>>(),
            [
                "a more not-offered - [] [] [more some] 0/0",
                "b cards settled b [a b] [h a b c] [] 1/3",
                "B cards available d [] [d] [] 0/0",
                "c cards not-offered e [] [e] [Lots some] 0/0",
                "d cards synced f [f] [f] [] 0/2",
                "e cards mapped g [g] [g] [] 0/0",
            ]
        );
    }
}
