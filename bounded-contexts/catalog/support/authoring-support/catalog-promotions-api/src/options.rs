//! `GET /source-observations/integration-options`: what a provider can be asked to import, by the lists of
//! it that are kept in `catalog_provider_option_query_cache`. Nobody is asked here. What only a provider can
//! tell, and what a setting stops, is left to the TypeScript API.

use catalog_scope_sync_count_quote::{ScrydexCountKind, ScrydexCountRequest};
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{self, Bind, unread},
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::Controls;
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{js, postgres::append::now};
use http::StatusCode;
use opentelemetry::{KeyValue, global, metrics::Counter};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{fmt::Write as _, sync::OnceLock};

const CAPABILITY: &str = "provider-option-query";
/// Only this unit's lists of cards say in their key by what they were asked for.
const LORCANA_CARDS: &str = "scrydex:lorcana:single-card:source-observation-import";
const USUAL: usize = 50;
const MOST: usize = 200;

pub const EMPTY: [&str; 2] = [
    "catalog_provider_option_query_unavailable",
    "Provider option query cache is empty for cache-only mode.",
];
/// Why an older list is told where nobody may be asked.
const CACHE_ONLY: &str = "cache-only";

/// The versions in force that lists can be asked by. An older row keeps its JSON as a text.
const VERSIONS: &str = "SELECT provider_key, profile_key, profile_version,
        coalesce(nullif(ingestion_unit_key, ''), contract->'ingestionUnitIdentity'->>'unitKey') AS unit_key,
        profile->'optionQueries' AS queries
     FROM (
        SELECT *,
            CASE jsonb_typeof(profile_json) WHEN 'string' THEN (profile_json #>> '{}')::jsonb ELSE profile_json END AS profile,
            CASE jsonb_typeof(executable_mapping_contract_json) WHEN 'string'
                THEN (executable_mapping_contract_json #>> '{}')::jsonb ELSE executable_mapping_contract_json END AS contract
        FROM catalog_provider_integration_profile_versions
        WHERE active AND lifecycle = 'active'
     ) AS stored
     WHERE profile->>'status' = 'active' AND profile->'capabilities' ? 'provider-option-query'
     ORDER BY provider_key ASC, profile_version DESC, profile_key ASC";

const KEPT: &str = r#"SELECT items_json AS items,
        to_char(fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS fetched_at,
        to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at,
        to_char(stale_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS stale_until
     FROM catalog_provider_option_query_cache
     WHERE cache_key = $1"#;

type Row = Map<String, Value>;

fn small(text: &str) -> String {
    js::trim(text).to_lowercase()
}

/// `integrationOptionQueryFromParams`, with what `normalizeRequest` makes of it.
#[derive(Debug, PartialEq)]
pub struct Asked {
    provider: String,
    /// None and "" name none.
    profile_key: Option<String>,
    unit: Option<String>,
    kind: String,
    language: String,
    parent: String,
    cursor: Option<String>,
    limit: usize,
    /// Somebody wants the list as the provider has it now.
    is_new: bool,
    is_cache_only: bool,
}

impl Asked {
    pub fn of(query: &Query) -> Self {
        let first = |names: &[&str]| names.iter().find_map(|name| query.get(name));
        let named = |names: &[&str]| first(names).filter(|name| !name.is_empty()).map(small);
        let is = |name: &str| query.get(name) == Some("true");
        Self {
            provider: small(first(&["providerKey", "provider"]).unwrap_or("tcgdex")),
            profile_key: named(&["profileKey"]),
            unit: named(&["ingestionUnitKey", "unitKey"]),
            kind: small(first(&["queryKind", "kind"]).unwrap_or_default()),
            language: named(&["languageCode", "language"])
                .filter(|language| !language.is_empty())
                .unwrap_or_else(|| "en".into()),
            parent: js::trim(first(&["parentValue", "seriesId", "series"]).unwrap_or_default())
                .into(),
            cursor: query
                .get("cursor")
                .map(js::trim)
                .filter(|cursor| !cursor.is_empty())
                .map(str::to_owned),
            limit: limit(query.get("limit")),
            is_new: is("forceRefresh"),
            is_cache_only: is("cacheOnly"),
        }
    }

    /// The list of the providers themselves.
    fn is_of_providers(&self) -> bool {
        matches!(self.kind.as_str(), "providers" | "provider")
    }

    /// `cursorOffset`
    fn offset(&self) -> usize {
        let digits = self.cursor.as_deref();
        let digits = digits.and_then(|cursor| cursor.strip_prefix("offset:"));
        let is_number =
            |text: &&str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
        digits
            .filter(is_number)
            .map_or(0, |text| text.parse().unwrap_or(usize::MAX))
    }

    /// `pageFromItems`
    fn page(&self, items: &[Value], cache: Value) -> Value {
        let from = self.offset();
        let shown: Vec<&Value> = items.iter().skip(from).take(self.limit).collect();
        let next = from.saturating_add(shown.len());
        let has_more = next < items.len();
        json!({
            "items": shown,
            "total": items.len(),
            "count": shown.len(),
            "page": {
                "cursor": self.cursor,
                "nextCursor": has_more.then(|| format!("offset:{next}")),
                "limit": self.limit,
                "hasMore": has_more,
            },
            "cache": cache,
        })
    }
}

fn limit(sent: Option<&str>) -> usize {
    let sent = sent.filter(|text| !text.is_empty()).map(coerce::number_of);
    match sent {
        Some(number) if number.fract() == 0.0 && number > 0.0 => (number as usize).min(MOST),
        _ => USUAL,
    }
}

struct Version {
    provider: String,
    profile_key: String,
    version: String,
    unit: String,
    queries: Value,
}

impl Version {
    /// None without a unit, which only the TypeScript works out from the profile.
    fn read(row: &mut Row) -> Result<Option<Self>, Failed> {
        let queries = row.remove("queries").unwrap_or_default();
        let text = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
        let Some(unit) = text("unit_key") else {
            return Ok(None);
        };
        Ok(Some(Self {
            provider: text("provider_key").ok_or_else(unread)?,
            profile_key: text("profile_key").ok_or_else(unread)?,
            version: text("profile_version").ok_or_else(unread)?,
            unit,
            queries,
        }))
    }

    /// Whether a query of its profile has that name, or goes by it too.
    fn answers(&self, kind: &str) -> Result<bool, Failed> {
        let queries = self.queries.as_array().ok_or_else(unread)?;
        Ok(queries.iter().any(|query| {
            let mut synonyms = query["queryKeySynonyms"].as_array().into_iter().flatten();
            query["queryKind"] == kind || synonyms.any(|name| name == kind)
        }))
    }
}

/// The versions `profileVersionForProviderOptionQuery` finds. It refuses several.
fn selected<'a>(versions: &'a [Version], asked: &Asked) -> Result<Vec<&'a Version>, Failed> {
    let mut found = Vec::new();
    if asked.is_of_providers() {
        return Ok(found);
    }
    let is = |wanted: &Option<String>, has: &str| {
        wanted.as_ref().is_none_or(|wanted| small(has) == *wanted)
    };
    for version in versions {
        if small(&version.provider) == asked.provider
            && is(&asked.profile_key, &version.profile_key)
            && is(&asked.unit, &version.unit)
            && version.answers(&asked.kind)?
        {
            found.push(version);
        }
    }
    Ok(found)
}

/// `cacheKeyForProviderOptionQuery`. None for a set that cannot be asked for.
fn key(asked: &Asked, versions: &[Version], selected: Option<&Version>) -> Option<String> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Key<'a> {
        provider_key: &'a str,
        profile_key: String,
        profile_version: &'a str,
        ingestion_unit_key: String,
        query_kind: &'a str,
        language_code: &'a str,
        parent_value: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_fingerprint: Option<String>,
    }
    let all: Vec<String> = versions
        .iter()
        .map(|one| {
            let (provider, profile, version, unit) =
                (&one.provider, &one.profile_key, &one.version, &one.unit);
            format!("{provider}/{profile}@{version}:{unit}")
        })
        .collect();
    let all = format!("catalog-providers:{}", all.join("|"));
    let is_asked_by_cards = selected.is_some_and(|one| one.unit == LORCANA_CARDS)
        && matches!(asked.kind.as_str(), "cards" | "card")
        && !asked.parent.is_empty();
    let request_fingerprint = if is_asked_by_cards {
        let request = ScrydexCountRequest::page_one(ScrydexCountKind::LorcanaCards, &asked.parent);
        Some(request?.fingerprint().ok()?)
    } else {
        None
    };
    let key = Key {
        provider_key: &asked.provider,
        profile_key: small(selected.map_or("catalog-providers", |one| &one.profile_key)),
        profile_version: js::trim(selected.map_or(&all, |one| &one.version)),
        ingestion_unit_key: small(selected.map_or("catalog", |one| &one.unit)),
        query_kind: &asked.kind,
        language_code: &asked.language,
        parent_value: &asked.parent,
        request_fingerprint,
    };
    let text = serde_json::to_string(&key).ok()?;
    let mut told = String::from("sha256:");
    for byte in Sha256::digest(text) {
        let _ = write!(told, "{byte:02x}");
    }
    Some(told)
}

/// `isProviderOption`
fn is_option(value: &Value) -> bool {
    let is_text = |name: &str| value[name].is_string();
    let may_be_text = |name: &str| matches!(value.get(name), Some(Value::Null | Value::String(_)));
    ["providerKey", "queryKind", "value", "label"]
        .into_iter()
        .all(is_text)
        && ["description", "parentValue", "imageUrl"]
            .into_iter()
            .all(may_be_text)
        && value.get("aliases").is_none_or(Value::is_array)
        && value["metadata"].is_object()
}

struct Kept {
    items: Vec<Value>,
    fetched_at: String,
    expires_at: String,
    stale_until: String,
}

impl Kept {
    /// None for a list that is no list of options, which counts as none.
    fn read(mut row: Row) -> Result<Option<Self>, Failed> {
        let Some(Value::Array(items)) = row.remove("items") else {
            return Ok(None);
        };
        if !items.iter().all(is_option) {
            return Ok(None);
        }
        let time = |name: &str| row[name].as_str().map(str::to_owned).ok_or_else(unread);
        Ok(Some(Self {
            items,
            fetched_at: time("fetched_at")?,
            expires_at: time("expires_at")?,
            stale_until: time("stale_until")?,
        }))
    }

    /// `reason` is why an older list is told.
    fn told(&self, asked: &Asked, key: &str, reason: Option<&str>) -> Value {
        let why = reason.map(|reason| {
            json!({
                "code": "provider-option-query-stale-cache-used",
                "severity": "warning",
                "message": reason,
                "retryAfterSeconds": null,
            })
        });
        let cache = json!({
            "status": if reason.is_some() { "stale" } else { "fresh" },
            "source": "cache",
            "cacheKey": key,
            "fetchedAt": self.fetched_at,
            "expiresAt": self.expires_at,
            "staleUntil": self.stale_until,
            "cacheOnly": asked.is_cache_only,
            "forceRefresh": asked.is_new,
            "degraded": reason.is_some(),
            "diagnostics": why.into_iter().collect::<Vec<_>>(),
        });
        asked.page(&self.items, cache)
    }
}

async fn kept(db: &Pool, key: &str) -> Result<Option<Kept>, Failed> {
    let row = rows::all(db, KEPT, &[Bind::Text(key)]).await?.pop();
    Ok(row.map(Kept::read).transpose()?.flatten())
}

/// What the kept lists have to say.
pub enum Stored {
    Page(Value),
    /// There is none, and nobody may be asked.
    Empty,
    /// The TypeScript API answers.
    Left,
}

/// `queryProviderIntegrationOptions`, as far as nobody is asked.
pub async fn stored(db: &Pool, controls: &Controls, asked: &Asked) -> Result<Stored, Failed> {
    let mut rows = rows::all(db, VERSIONS, &[]).await?;
    let versions = rows.iter_mut().map(Version::read);
    let Some(versions) = versions.collect::<Result<Option<Vec<_>>, _>>()? else {
        return Ok(Stored::Left);
    };
    let selected = match selected(&versions, asked)?[..] {
        [] => None,
        [one] => Some(one),
        // Whether that is refused or stopped is told by the TypeScript.
        _ => return Ok(Stored::Left),
    };
    // Without one version all of them go into the key, but for those that are stopped.
    let used = selected.map_or(&versions[..], std::slice::from_ref);
    let used = used.iter().map(|one| (&*one.provider, &*one.unit));
    let mut used = used.chain([(&*asked.provider, "")]);
    if used.any(|(provider, unit)| !controls.stopping(CAPABILITY, provider, unit).is_empty()) {
        return Ok(Stored::Left);
    }
    let Some(key) = key(asked, &versions, selected) else {
        return Ok(Stored::Left);
    };

    let now = now().map_err(|_| Failed("no time".into()))?;
    let kept = match kept(db, &key).await {
        Ok(kept) => kept,
        Err(failed) => {
            count(asked, ["error", "none", "failure"], true);
            return Err(failed);
        }
    };
    let kept = kept.filter(|kept| kept.stale_until >= now || kept.expires_at >= now);
    let reason = match &kept {
        Some(kept) if kept.expires_at >= now && !asked.is_new => None,
        _ if !asked.is_cache_only => return Ok(Stored::Left),
        Some(kept) if kept.stale_until >= now => Some(CACHE_ONLY),
        _ => {
            count(asked, ["error", "none", "failure"], true);
            return Ok(Stored::Empty);
        }
    };
    let Some(kept) = kept else {
        return Ok(Stored::Left);
    };
    let status = if reason.is_some() { "stale" } else { "fresh" };
    count(asked, [status, "cache", "success"], reason.is_some());
    Ok(Stored::Page(kept.told(asked, &key, reason)))
}

/// The same of the whole list at once, on one page. The TypeScript reads it page after page.
pub async fn whole(db: &Pool, controls: &Controls, query: &Query) -> Result<Stored, Failed> {
    let asked = Asked {
        limit: usize::MAX,
        ..Asked::of(query)
    };
    stored(db, controls, &asked).await
}

pub async fn answer(
    db: &Pool,
    controls: Option<&Controls>,
    query: &Query,
) -> Result<Answer, Failed> {
    let Some(controls) = controls else {
        return Ok(Answer::relayed());
    };
    Ok(match stored(db, controls, &Asked::of(query)).await? {
        Stored::Page(page) => Answer::ok(page),
        Stored::Empty => {
            let [code, told] = EMPTY;
            Answer::error(StatusCode::SERVICE_UNAVAILABLE, code, told)
        }
        Stored::Left => Answer::relayed(),
    })
}

/// `boundedMetricLabel`
fn label(text: &str) -> String {
    let mut label = String::new();
    for letter in js::trim(text).chars() {
        if letter.is_ascii_alphanumeric() || "_.-".contains(letter) {
            label.push(letter);
        } else if !label.ends_with('\0') {
            label.push('\0');
        }
    }
    label.truncate(80);
    if label.is_empty() {
        return "none".into();
    }
    label.replace('\0', "_")
}

/// `recordCatalogIntegrationOptionQuery`, which two alerts go by. A request that is left to the TypeScript
/// API is counted there.
fn count(asked: &Asked, [status, source, result]: [&'static str; 3], is_degraded: bool) {
    static COUNTED: OnceLock<Counter<u64>> = OnceLock::new();
    let counter = COUNTED.get_or_init(|| {
        let meter = global::meter("@chase-sets/observability");
        let counter = meter.u64_counter("chase_sets_catalog_integration_option_queries_total");
        counter.build()
    });
    counter.add(
        1,
        &[
            KeyValue::new("context", "catalog"),
            KeyValue::new("provider", label(&asked.provider)),
            KeyValue::new("query_kind", label(&asked.kind)),
            KeyValue::new("cache_status", status),
            KeyValue::new("cache_source", source),
            KeyValue::new("result", result),
            KeyValue::new("degraded", is_degraded),
            KeyValue::new("cache_only", asked.is_cache_only),
            KeyValue::new("force_refresh", asked.is_new),
        ],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(query: &str) -> Asked {
        Asked::of(&Query::parse(Some(query)))
    }

    fn version(provider: &str, profile: &str, unit: &str, queries: Value) -> Version {
        Version {
            provider: provider.into(),
            profile_key: profile.into(),
            version: "v1".into(),
            unit: unit.into(),
            queries,
        }
    }

    fn sets() -> Value {
        json!([{ "queryKind": "expansions", "queryKeySynonyms": ["sets"] }])
    }

    #[test]
    fn what_is_asked_for_goes_by_the_first_name_that_is_sent() {
        let one = asked("provider=TCGdex&kind=+Sets+&seriesId=+sv+&series=no&language=&limit=7.0");
        assert_eq!(one.provider, "tcgdex");
        assert_eq!((one.kind.as_str(), one.parent.as_str()), ("sets", "sv"));
        assert_eq!((one.language.as_str(), one.limit), ("en", 7));
        assert_eq!(asked("").provider, "tcgdex");
        assert_eq!(asked("language=%20").language, "en");
        assert_eq!(asked("providerKey=&provider=mtgjson").provider, "");
        for (sent, told) in [
            ("", 50),
            ("0", 50),
            ("-1", 50),
            ("1.5", 50),
            ("x", 50),
            ("Infinity", 50),
            ("1e3", 200),
            ("201", 200),
        ] {
            assert_eq!(asked(&format!("limit={sent}")).limit, told, "{sent}");
        }
        assert!(asked("cacheOnly=true").is_cache_only);
        assert!(!asked("cacheOnly=1&forceRefresh=TRUE").is_new);
    }

    #[test]
    fn a_page_begins_where_the_last_one_ended() {
        let items: Vec<Value> = (0..5).map(Value::from).collect();
        let page = |query: &str| {
            let mut page = asked(query).page(&items, Value::Null);
            (page["items"].take(), page["page"].take())
        };
        assert_eq!(
            page("limit=2&cursor=+offset:2+"),
            (
                json!([2, 3]),
                json!({ "cursor": "offset:2", "nextCursor": "offset:4", "limit": 2, "hasMore": true })
            )
        );
        let (none, at) = page("cursor=offset:99999999999999999999999");
        assert_eq!((none, &at["hasMore"]), (json!([]), &Value::Bool(false)));
        assert_eq!(page("cursor=offset:-1").0, json!([0, 1, 2, 3, 4]));
    }

    #[test]
    fn a_list_is_looked_for_in_the_versions_that_have_it() {
        let versions = [
            version("scrydex", "Cards", "scrydex:a:b:c", sets()),
            version("scrydex", "sealed", "scrydex:d:e:f", sets()),
            version(
                "tcgdex",
                "tcgdex",
                "tcgdex:a:b:c",
                json!([{ "queryKind": "series" }]),
            ),
        ];
        let found = |query: &str| {
            let found = selected(&versions, &asked(query)).unwrap();
            let names = found.iter().map(|one| one.profile_key.as_str());
            names.collect::<Vec<_>>().join(" ")
        };
        assert_eq!(found("provider=scrydex&kind=sets"), "Cards sealed");
        let one = found("provider=scrydex&kind=sets&profileKey=cards");
        assert_eq!(one, "Cards");
        let one = found("provider=scrydex&kind=expansions&unitKey=SCRYDEX:d:e:f");
        assert_eq!(one, "sealed");
        assert_eq!(found("kind=sets"), "");
        assert_eq!(found("provider=scrydex&kind=providers"), "");
    }

    /// What `cacheKeyForProviderOptionQuery` makes of the same.
    #[test]
    fn a_list_is_kept_under_the_name_that_the_incumbent_gives_it() {
        let cards = version("scrydex", "Cards", LORCANA_CARDS, sets());
        let named = |query: &str| key(&asked(query), std::slice::from_ref(&cards), Some(&cards));
        assert_eq!(
            named("provider=scrydex&kind=cards&parentValue=%20A%20%22set%22%20%C3%A9%20")
                .as_deref(),
            Some("sha256:14e7f2beb34907660b4e32a2ccbe20270390f3917bd58d937ff6e83f617fdee3")
        );
        assert_eq!(
            named("provider=scrydex&kind=sets&language=JA").as_deref(),
            Some("sha256:20ad1e6494b8679b90c3b03aa25e3bd54773ea1c1a6b62a54471f3753f35828c")
        );
        let all = [cards, version("tcgdex", "tcgdex", "tcgdex:a:b:c", sets())];
        assert_eq!(
            key(&asked("kind=providers"), &all, None).as_deref(),
            Some("sha256:840d57a389053862532b5cb5c8fc63553a2b79d0245dcbad9e5080c91d1ed0bb")
        );
    }

    #[test]
    fn a_list_of_something_else_counts_as_none() {
        let option = json!({
            "providerKey": "a", "queryKind": "b", "value": "c", "label": "d", "description": null,
            "parentValue": null, "imageUrl": "e", "metadata": {},
        });
        assert!(is_option(&option));
        for (name, wrong) in [
            ("label", Value::Null),
            ("description", json!(1)),
            ("aliases", Value::Null),
            ("metadata", json!([])),
        ] {
            let mut other = option.clone();
            other[name] = wrong;
            assert!(!is_option(&other), "{name}");
        }
        let mut short = option;
        short.as_object_mut().unwrap().remove("parentValue");
        assert!(!is_option(&short));
    }

    #[test]
    fn a_label_is_short_and_plain() {
        assert_eq!(label("tcgdex"), "tcgdex");
        assert_eq!(label(" a  b/ü_c "), "a_b__c");
        assert_eq!(label("  "), "none");
        assert_eq!(label(&"x".repeat(99)).len(), 80);
    }
}
