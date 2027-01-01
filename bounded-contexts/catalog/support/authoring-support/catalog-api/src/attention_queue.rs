//! What waits for an operator, from everywhere in the Catalog at once: `attention-queue/api/runtime.ts`,
//! `attention-queue/api/contracts.ts` and `attention-queue/read-model`. What the providers' units and
//! the imports have to say comes from the crate whose route this is, since a provider is asked for it.

use crate::{
    attention::KINDS, dates, order::compare, publishing::Reads, scopes::STALE_MS, table::iso_utc,
};
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{self, Bind, unread},
};
use chase_sets_catalog_authoring_jobs_runner::{postgres::found, publication::Rules};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{js, time};
use http::StatusCode;
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
};

pub const LISTED: &str = "/api/catalog/attention-queue";
pub const UNKNOWN: [&str; 2] = [
    "attention_queue_unknown_kind",
    "Unknown attention-queue kind.",
];

/// How many of each kind are told where nobody says, and at most.
pub const LIMITS: [i64; 2] = [20, 200];
/// `Number.MAX_SAFE_INTEGER`
const FURTHEST: i64 = 9_007_199_254_740_991;

/// The Seed's fields that say which set an item is of. The first counts before the second.
pub const SET_FIELDS: [&str; 2] = ["fld_seed_set", "fld_seed_expansion"];

type Row = Map<String, Value>;

/// The part of the queue that is asked for. Without a kind it is the same part of each.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Window {
    kind: Option<&'static str>,
    offset: i64,
    limit: i64,
}

impl Window {
    /// None for a kind that there is not.
    pub fn of(query: &Query) -> Option<Self> {
        let kind = js::trim(query.get("kind").unwrap_or_default());
        let known = KINDS.into_iter().find(|known| *known == kind);
        if known.is_none() && !kind.is_empty() {
            return None;
        }
        let [usual, most] = LIMITS;
        Some(Self {
            kind: known,
            offset: clamped(query.get("offset"), 0, 0, FURTHEST),
            limit: clamped(query.get("limit"), usual, 1, most),
        })
    }

    /// From where a kind is told, and how many of it.
    fn within(&self, kind: &str) -> (i64, i64) {
        if self.kind.is_none_or(|only| only == kind) {
            (self.offset, self.limit)
        } else {
            (0, 0)
        }
    }
}

/// `clampedInteger`
fn clamped(raw: Option<&str>, usual: i64, least: i64, most: i64) -> i64 {
    let raw = raw.filter(|raw| !js::trim(raw).is_empty());
    let number = raw.map_or(f64::NAN, coerce::number_of);
    if number.is_nan() {
        return usual;
    }
    number.trunc().clamp(least as f64, most as f64) as i64
}

pub fn unknown_kind() -> Answer {
    let [code, told] = UNKNOWN;
    Answer::error(StatusCode::BAD_REQUEST, code, told)
}

/// The worst comes first.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Critical,
    Warning,
    Info,
}
use Severity::{Critical, Info, Warning};

const SEVERITIES: [(&str, Severity); 3] =
    [("critical", Critical), ("warning", Warning), ("info", Info)];

/// What an item of each kind can be: `CATALOG_ATTENTION_KIND_SEVERITIES`, in the order of [`KINDS`].
pub const POSSIBLE: [&[Severity]; 7] = [
    &[Warning],
    &[Critical, Warning],
    &[Critical],
    &[Critical, Warning],
    &[Info],
    &[Warning],
    &[Warning],
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    item_key: String,
    kind: &'static str,
    severity: Severity,
    title_key: String,
    title_params: Value,
    detail_key: String,
    detail_params: Value,
    provider_key: Value,
    unit_key: Value,
    observed_at: String,
    resolution: Value,
    secondary_resolutions: Vec<Value>,
}

impl Item {
    /// `words` is what its title is called among the queue's texts. Its detail is called the same.
    fn new(kind: &'static str, key: &str, severity: Severity, words: &str, since: &str) -> Self {
        let named = |part: &str| format!("catalog.features.attentionQueue.item.{words}.{part}");
        Self {
            item_key: format!("{kind}:{key}"),
            kind,
            severity,
            title_key: named("title"),
            title_params: Value::Null,
            detail_key: named("detail"),
            detail_params: Value::Null,
            provider_key: Value::Null,
            unit_key: Value::Null,
            observed_at: since.to_owned(),
            resolution: Value::Null,
            secondary_resolutions: Vec::new(),
        }
    }
}

/// `sortCatalogAttentionItems`
fn sort(items: &mut [Item]) {
    items.sort_by(|left, right| {
        (left.severity.cmp(&right.severity))
            .then_with(|| compare(&left.observed_at, &right.observed_at))
            .then_with(|| compare(&left.item_key, &right.item_key))
    });
}

fn label(action: &str) -> String {
    format!("catalog.features.attentionQueue.action.{action}")
}

/// `drawerResolution`: what an operator opens, and the page it is on when there is one.
fn drawer(intent: &str, action: &str, fields: Value, page: Option<String>) -> Value {
    let mut told =
        json!({ "intent": intent, "mode": "drawer", "labelKey": label(action), "fields": fields });
    match page {
        Some(page) => told["href"] = page.into(),
        None => told["unavailable"] = true.into(),
    }
    told
}

/// Percent-encodes everything but letters, digits and what `kept` names.
fn encoded(text: &str, kept: &str) -> String {
    let mut told = String::new();
    for byte in text.bytes() {
        let one = char::from(byte);
        if one.is_ascii_alphanumeric() || kept.contains(one) && one.is_ascii() {
            told.push(one);
        } else {
            _ = write!(told, "%{byte:02X}");
        }
    }
    told
}

/// `encodeURIComponent`
fn component(text: &str) -> String {
    encoded(text, "-_.!~*'()")
}

/// `URLSearchParams`
fn search(pairs: &[(&str, &str)]) -> String {
    let pairs = pairs.iter().map(|(name, value)| {
        // A plus that was there is already encoded.
        let value = encoded(value, "*-._ ").replace(' ', "+");
        format!("{name}={value}")
    });
    pairs.collect::<Vec<_>>().join("&")
}

fn scope_page(scope: Option<&str>) -> Option<String> {
    let scope = scope.filter(|scope| !scope.is_empty())?;
    Some(format!("/catalog/scopes/{}", component(scope)))
}

fn some<'a>(row: &'a Row, name: &str) -> Option<&'a str> {
    row.get(name).and_then(Value::as_str)
}

fn text<'a>(row: &'a Row, name: &str) -> Result<&'a str, Failed> {
    some(row, name).ok_or_else(unread)
}

fn count(row: &Row, name: &str) -> Result<i64, Failed> {
    row.get(name).and_then(Value::as_i64).ok_or_else(unread)
}

fn as_row(value: &Value) -> Result<&Row, Failed> {
    value.as_object().ok_or_else(unread)
}

/// `activeDismissalSql`: whether what is put aside is so at `$1`.
macro_rules! aside {
    ($of:literal) => {
        concat!(
            "(",
            $of,
            ".disposition = 'dismissed' OR (",
            $of,
            ".disposition = 'deferred' AND ",
            $of,
            ".deferred_until IS NOT NULL AND ",
            $of,
            ".deferred_until > $1::timestamptz))"
        )
    };
}

/// `catalogAttentionItemParkedSql`
macro_rules! parked {
    ($key:literal) => {
        concat!(
            "EXISTS ( SELECT 1 FROM catalog_attention_dismissals parked WHERE parked.item_key = ",
            $key,
            " AND ",
            aside!("parked"),
            " )"
        )
    };
}

pub const ASIDE: &str = concat!(
    "SELECT dismissal.item_key FROM catalog_attention_dismissals dismissal WHERE dismissal.item_key = ANY($2::text[]) AND ",
    aside!("dismissal")
);

/// A kind that is counted in the database, where only the part that is told is read.
#[derive(Debug)]
pub struct Source {
    counts: &'static str,
    columns: &'static str,
    /// The columns that are times, each with the name it is told by.
    times: &'static [(&'static str, &'static str)],
    /// Those that wait, but for what is put aside.
    waiting: &'static str,
    order: &'static str,
    /// How many parameters `waiting` has.
    asks: usize,
}

const TOTAL: &str = "COUNT(*)::integer AS total";

pub const MAPPINGS: Source = Source {
    counts: TOTAL,
    columns: "scope_mapping.mapping_id, scope_mapping.scope_record_id, scope_mapping.provider_key, scope_mapping.unit_key, scope_mapping.set_id, scope_mapping.set_name, scope_mapping.confidence, scope_mapping.review_status",
    times: &[("scope_mapping.proposed_at", "proposed_at")],
    waiting: concat!(
        "FROM catalog_provider_scope_mappings scope_mapping WHERE scope_mapping.review_status = 'proposed' AND NOT ",
        parked!("'unmapped-scope:' || scope_mapping.mapping_id")
    ),
    order: "scope_mapping.proposed_at ASC, scope_mapping.mapping_id ASC",
    asks: 1,
};

pub const CANDIDATES: Source = Source {
    counts: "COUNT(*) FILTER (WHERE c.status = 'has-conflicts')::integer AS conflict_total, COUNT(*) FILTER (WHERE c.status = 'stale')::integer AS stale_total",
    columns: "c.candidate_id, c.scope_record_id, c.status, c.status_reason, (SELECT COUNT(*)::integer FROM jsonb_array_elements( CASE WHEN jsonb_typeof(c.conflicts_json) = 'array' THEN c.conflicts_json ELSE '[]'::jsonb END ) AS conflict_entry(value) WHERE conflict_entry.value->>'severity' = 'blocking') AS blocking_conflict_count, (SELECT COUNT(*)::integer FROM catalog_merge_candidate_observations candidate_member WHERE candidate_member.candidate_id = c.candidate_id) AS observation_count",
    times: &[
        ("c.created_at", "created_at"),
        ("c.updated_at", "updated_at"),
        ("c.stale_at", "stale_at"),
    ],
    waiting: concat!(
        "FROM catalog_merge_candidates c WHERE c.status IN ('has-conflicts', 'stale') AND NOT (c.status = 'stale' AND NOT EXISTS ( SELECT 1 FROM catalog_merge_candidate_observations released_member WHERE released_member.candidate_id = c.candidate_id )) AND NOT ",
        parked!("'merge-conflict:' || c.candidate_id")
    ),
    order: "(c.status = 'has-conflicts') DESC, CASE WHEN c.status = 'has-conflicts' THEN c.updated_at ELSE COALESCE(c.stale_at, c.updated_at) END ASC, c.candidate_id ASC",
    asks: 1,
};

pub const ALIASES: Source = Source {
    counts: TOTAL,
    columns: "candidate.alias_hash, candidate.target_kind, candidate.target_id, candidate.target_key, candidate.alias_text, candidate.alias_type, candidate.confidence, COALESCE(item.review_status, reference.review_status, 'pending') AS review_status, candidate.provider_key",
    times: &[("candidate.first_observed_at", "first_observed_at")],
    waiting: concat!(
        "FROM catalog_source_observation_alias_candidates candidate LEFT JOIN catalog_item_aliases item ON item.alias_hash = candidate.alias_hash LEFT JOIN catalog_reference_record_aliases reference ON reference.alias_hash = candidate.alias_hash WHERE COALESCE(item.review_status, reference.review_status, 'pending') = 'pending' AND candidate.target_id IS NOT NULL AND NOT ",
        parked!("'alias-candidate:' || candidate.alias_hash")
    ),
    order: "candidate.first_observed_at ASC, candidate.alias_hash ASC",
    asks: 1,
};

pub const SCOPES: Source = Source {
    counts: TOTAL,
    columns: "scope_record.scope_record_id, scope_record.name, scope_record.product_domain, scope_record.scope_kind, scope_record.lifecycle_status",
    times: &[("scope_record.updated_at", "updated_at")],
    waiting: concat!(
        "FROM catalog_scope_records scope_record WHERE scope_record.lifecycle_status = 'active' AND scope_record.updated_at < $2::timestamptz AND NOT ",
        parked!("'stale-scope-sync:' || scope_record.scope_record_id")
    ),
    order: "scope_record.updated_at ASC, scope_record.scope_record_id ASC",
    asks: 2,
};

impl Source {
    pub fn counted(&self) -> String {
        format!("SELECT {} {}", self.counts, self.waiting)
    }

    pub fn told(&self) -> String {
        let times: String = (self.times.iter())
            .map(|(column, name)| format!(", {}", iso_utc(column, name)))
            .collect();
        let Self {
            columns,
            waiting,
            order,
            asks,
            ..
        } = self;
        format!(
            "SELECT {columns}{times} {waiting} ORDER BY {order} LIMIT ${} OFFSET ${}",
            asks + 1,
            asks + 2
        )
    }

    async fn read(
        &self,
        db: &Pool,
        binds: &[&str],
        (offset, limit): (i64, i64),
    ) -> Result<(Row, Vec<Row>), Failed> {
        let mut binds: Vec<_> = binds.iter().map(|bind| Bind::Text(bind)).collect();
        let counts = rows::all(db, &self.counted(), &binds).await?;
        let counts = counts.into_iter().next().ok_or_else(unread)?;
        if limit == 0 {
            return Ok((counts, Vec::new()));
        }
        binds.extend([Bind::Whole(limit), Bind::Whole(offset)]);
        Ok((counts, rows::all(db, &self.told(), &binds).await?))
    }
}

/// `collectUnmappedScopeItems`
fn mapping(row: &Row) -> Result<Item, Failed> {
    let id = text(row, "mapping_id")?;
    let scope = some(row, "scope_record_id");
    let called = ["set_name", "set_id", "scope_record_id"];
    let called = called.into_iter().find_map(|name| some(row, name));
    let (provider, unit) = (&row["provider_key"], &row["unit_key"]);
    let since = text(row, "proposed_at")?;
    Ok(Item {
        title_params: json!({ "label": called, "provider": provider }),
        detail_params: json!({ "unit": unit, "confidence": row["confidence"] }),
        provider_key: provider.clone(),
        unit_key: unit.clone(),
        resolution: drawer(
            "review-scope-mapping",
            "reviewMapping",
            json!({ "mappingId": id, "scopeRecordId": scope, "providerKey": provider, "unitKey": unit }),
            scope_page(scope),
        ),
        ..Item::new("unmapped-scope", id, Warning, "unmappedScope", since)
    })
}

/// `collectMergeConflictItems`
fn candidate(row: &Row) -> Result<Item, Failed> {
    let id = text(row, "candidate_id")?;
    let scope = some(row, "scope_record_id");
    let (severity, words, times) = if row["status"] == "has-conflicts" {
        (Critical, "mergeConflict", &["updated_at", "created_at"][..])
    } else {
        let times = &["stale_at", "updated_at", "created_at"][..];
        (Warning, "mergeStale", times)
    };
    let since = times.iter().find_map(|name| some(row, name));
    Ok(Item {
        title_params: json!({ "candidate": id, "conflicts": row["blocking_conflict_count"] }),
        detail_params: json!({
            "reason": some(row, "status_reason").unwrap_or_default(),
            "observations": row["observation_count"],
        }),
        resolution: drawer(
            "review-merge-conflict",
            "resolveConflict",
            json!({ "candidateId": id, "scopeRecordId": scope.unwrap_or_default() }),
            scope_page(scope),
        ),
        ..Item::new(
            "merge-conflict",
            id,
            severity,
            words,
            since.ok_or_else(unread)?,
        )
    })
}

/// `collectAliasCandidateItems`. None for one whose target has no name.
fn alias(row: &Row) -> Result<Option<Item>, Failed> {
    let hash = text(row, "alias_hash")?;
    let target = some(row, "target_id").unwrap_or_default();
    if target.is_empty() {
        return Ok(None);
    }
    let decide = |intent: &str, action: &str, requires_reason: bool| {
        json!({
            "intent": intent,
            "mode": "command",
            "labelKey": label(action),
            "fields": {
                "aliasHashes": hash,
                "targetKind": row["target_kind"],
                "targetId": target,
                "targetKey": row["target_key"],
            },
            "requiresReason": requires_reason,
        })
    };
    let since = text(row, "first_observed_at")?;
    Ok(Some(Item {
        title_params: json!({ "alias": row["alias_text"] }),
        detail_params: json!({
            "provider": row["provider_key"],
            "type": row["alias_type"],
            "confidence": row["confidence"],
        }),
        provider_key: row["provider_key"].clone(),
        resolution: decide("alias.accept", "acceptAlias", false),
        secondary_resolutions: vec![decide("alias.reject", "rejectAlias", true)],
        ..Item::new("alias-candidate", hash, Info, "aliasCandidate", since)
    }))
}

/// `collectStaleScopeSyncItems`. None for one that was read at no time that can be told.
fn scope(row: &Row) -> Result<Option<Item>, Failed> {
    let id = text(row, "scope_record_id")?;
    let Some(since) = some(row, "updated_at") else {
        return Ok(None);
    };
    Ok(Some(Item {
        title_params: json!({ "scope": row["name"], "domain": row["product_domain"] }),
        detail_params: json!({ "kind": row["scope_kind"], "updatedAt": since }),
        resolution: drawer(
            "review-scope-sync",
            "reviewScopeSync",
            json!({ "scopeRecordId": id }),
            scope_page(Some(id)),
        ),
        ..Item::new("stale-scope-sync", id, Warning, "staleScopeSync", since)
    }))
}

/// `collectProviderHealthItems`: a unit of the readiness document that cannot work, and why not.
fn unit(unit: &Value, now: &str) -> Result<Option<Item>, Failed> {
    let blocked = |of: &str| unit[of] == "blocked";
    let blocker = if blocked("credentialReadiness") {
        "credential"
    } else if blocked("transportReadiness") {
        "transport"
    } else if blocked("semanticReadiness") {
        "semantic"
    } else if unit["diagnosticCounts"]["error"].as_i64() > Some(0) {
        "diagnostic"
    } else {
        return Ok(None);
    };
    let row = as_row(unit)?;
    let (provider, key) = (text(row, "providerKey")?, text(row, "unitKey")?);
    let codes = ["credentialDiagnosticCode", "latestDiagnosticText"];
    let code = codes.into_iter().find_map(|name| some(row, name));
    let page = (!provider.is_empty() && !key.is_empty()).then(|| {
        let (provider, key) = (component(provider), component(key));
        format!("/catalog/providers/{provider}?unitKey={key}")
    });
    Ok(Some(Item {
        title_params: json!({ "unit": unit["displayName"], "provider": provider }),
        detail_params: json!({ "blocker": blocker, "code": code.unwrap_or_default() }),
        provider_key: provider.into(),
        unit_key: key.into(),
        resolution: drawer(
            "review-provider-health",
            "reviewHealth",
            json!({ "providerKey": provider, "unitKey": key }),
            page,
        ),
        ..Item::new(
            "provider-health",
            &format!("{provider}:{key}"),
            Critical,
            "providerHealth",
            now,
        )
    }))
}

/// `collectImportJobItems`: an import that failed, did a part, or stands still.
fn import(job: &Value) -> Result<Option<Item>, Failed> {
    let row = as_row(job)?;
    let status = text(row, "operatorStatus")?;
    let severity = match status {
        "failed" => Critical,
        "partial" | "stale" => Warning,
        _ => return Ok(None),
    };
    let (id, provider) = (text(row, "jobId")?, text(row, "providerKey")?);
    let since = some(row, "startedAt").map_or_else(|| text(row, "createdAt"), Ok)?;
    let page = (!provider.is_empty() && !id.is_empty()).then(|| {
        let (provider, id) = (component(provider), component(id));
        format!("/catalog/providers/{provider}?jobId={id}")
    });
    let unit = some(row, "unitKey");
    Ok(Some(Item {
        title_params: json!({ "job": id, "status": status }),
        detail_params: json!({
            "provider": provider,
            "action": job["action"],
            "scope": some(row, "importScope").unwrap_or_default(),
        }),
        provider_key: provider.into(),
        unit_key: job["unitKey"].clone(),
        resolution: drawer(
            "review-import-job",
            "reviewJob",
            json!({ "jobId": id, "providerKey": provider, "unitKey": unit.unwrap_or_default() }),
            page,
        ),
        ..Item::new("import-job", id, severity, "importJob", since)
    }))
}

/// The drafts that came from a provider, by what they have: `readCatalogMissingFieldAttentionRows`.
pub const DRAFTS: &str = r#"SELECT draft.blueprint_id, draft.blueprint_name, draft.set_id, draft.set_name, draft.populated_field_ids, COUNT(*)::integer AS item_count, bool_and(draft.set_name_finds_item) AS set_name_finds_items, to_char(MIN(draft.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at FROM ( SELECT item.blueprint_id, blueprint.name AS blueprint_name, item.updated_at, reference.reference_record_id AS set_id, NULLIF(btrim(reference.name), '') AS set_name, held.field_ids AS populated_field_ids, COALESCE( strpos(lower(listed.title), lower(btrim(reference.name))) > 0 OR strpos(lower(listed.subtitle), lower(btrim(reference.name))) > 0, false ) AS set_name_finds_item FROM catalog_admin_catalog_item_list_pages AS listed JOIN catalog_items AS item ON item.catalog_item_id = listed.catalog_item_id JOIN catalog_blueprints AS blueprint ON blueprint.blueprint_id = item.blueprint_id CROSS JOIN LATERAL ( SELECT COALESCE(array_agg(DISTINCT field.field_id) FILTER (WHERE field.field_id <> ''), '{}') AS field_ids, COALESCE( MAX(field.reference_id) FILTER (WHERE field.field_id = $1), MAX(field.reference_id) FILTER (WHERE field.field_id = $2) ) AS set_id FROM ( SELECT entry->>'fieldId' AS field_id, COALESCE(entry->'value'->>'referenceId', entry->'value'->>'reference_record_id') AS reference_id FROM jsonb_array_elements( CASE WHEN jsonb_typeof(item.field_values) = 'array' THEN item.field_values ELSE '[]'::jsonb END ) AS entry ) AS field ) AS held LEFT JOIN catalog_reference_records AS reference ON reference.reference_record_id = held.set_id WHERE listed.status = 'draft' AND item.status = 'draft' AND ( EXISTS ( SELECT 1 FROM catalog_external_product_references AS source WHERE source.catalog_item_id = item.catalog_item_id ) OR EXISTS ( SELECT 1 FROM catalog_external_catalog_item_references AS source WHERE source.catalog_item_id = item.catalog_item_id ) ) ) AS draft GROUP BY draft.blueprint_id, draft.blueprint_name, draft.set_id, draft.set_name, draft.populated_field_ids"#;

/// The drafts of one set and blueprint that lack one field.
struct Lacking<'a> {
    row: &'a Row,
    field: String,
    name: String,
    items: i64,
    /// Whether the list of items finds them all when it is searched for the name of the set.
    is_found: bool,
    since: &'a str,
}

/// What each group of drafts lacks. The rules are those that publishing goes by.
fn lacking<'a>(
    groups: &'a [Row],
    rules: &HashMap<&str, Rules>,
) -> Result<Vec<Lacking<'a>>, Failed> {
    let mut all: Vec<Lacking<'a>> = Vec::new();
    let mut places = HashMap::new();
    for row in groups {
        let blueprint = text(row, "blueprint_id")?;
        let Some(rules) = rules.get(blueprint) else {
            continue;
        };
        let has = row["populated_field_ids"].as_array().ok_or_else(unread)?;
        let has: HashSet<_> = has.iter().filter_map(Value::as_str).collect();
        let Some(unmet) = rules.unmet("draft", Some(blueprint), &has) else {
            continue;
        };
        let mut seen = HashSet::new();
        for field in unmet.missing {
            if !seen.insert(field.clone()) {
                continue;
            }
            let mut one = Lacking {
                row,
                name: rules.name(&field),
                field: field.clone(),
                items: count(row, "item_count")?,
                is_found: row["set_name_finds_items"] == true,
                since: text(row, "observed_at")?,
            };
            let at = *places
                .entry((blueprint, some(row, "set_id"), field))
                .or_insert(all.len());
            let Some(before) = all.get_mut(at) else {
                all.push(one);
                continue;
            };
            one.items += before.items;
            one.is_found &= before.is_found;
            one.since = one.since.min(before.since);
            *before = one;
        }
    }
    Ok(all)
}

/// `collectMissingRequiredFieldItems`
fn drafts(lacking: &Lacking<'_>) -> Result<Item, Failed> {
    let Lacking { row, field, .. } = lacking;
    let blueprint = text(row, "blueprint_id")?;
    let (set, called) = (some(row, "set_id"), some(row, "set_name"));
    let mut asked = vec![
        ("status", "draft"),
        ("missingRequiredFields", "true"),
        ("hasSourceReferences", "true"),
        ("blueprintId", blueprint),
    ];
    let mut title = json!({ "field": lacking.name });
    let mut words = "missingRequiredFieldNoSet";
    if let Some(called) = called.filter(|called| !called.is_empty()) {
        if lacking.is_found {
            asked.push(("search", called));
        }
        title["set"] = called.into();
        words = "missingRequiredField";
    }
    let key = format!("{blueprint}:{}:{field}", set.unwrap_or("no-set"));
    Ok(Item {
        title_params: title,
        detail_key: "catalog.features.attentionQueue.item.missingRequiredField.detail".into(),
        detail_params: json!({ "blueprint": row["blueprint_name"], "count": lacking.items }),
        resolution: drawer(
            "review-missing-field",
            "reviewDrafts",
            json!({ "fieldId": field, "blueprintId": blueprint, "setId": set.unwrap_or_default() }),
            Some(format!("/catalog/catalog-items?{}", search(&asked))),
        ),
        ..Item::new(
            "missing-required-field",
            &key,
            Warning,
            words,
            lacking.since,
        )
    })
}

/// What one kind has: how many of each severity, whether that is all of them, and those that are told.
#[derive(Debug)]
struct Slice {
    counts: [i64; 3],
    is_all: bool,
    items: Vec<Item>,
}

impl Slice {
    fn counted(counts: [i64; 3], items: Vec<Item>) -> Self {
        Self {
            counts,
            is_all: true,
            items,
        }
    }

    /// `observedSlice`: of what was read whole.
    fn seen(mut items: Vec<Item>, is_all: bool, (offset, limit): (i64, i64)) -> Self {
        sort(&mut items);
        let counts = SEVERITIES.map(|(_, severity)| {
            items.iter().filter(|one| one.severity == severity).count() as i64
        });
        let from = usize::try_from(offset).unwrap_or(usize::MAX);
        let most = usize::try_from(limit).unwrap_or_default();
        Self {
            counts,
            is_all,
            items: items.into_iter().skip(from).take(most).collect(),
        }
    }

    fn total(&self) -> i64 {
        self.counts.iter().sum()
    }
}

const fn basis(is_all: bool) -> &'static str {
    if is_all { "exact" } else { "lower-bound" }
}

/// `buildCatalogAttentionQueueReadModel`. The slices are in the order of [`KINDS`].
fn whole(slices: [Slice; 7], window: &Window, now: &str) -> Value {
    let (mut kinds, mut coverage) = (Map::new(), Map::new());
    for (kind, slice) in KINDS.into_iter().zip(&slices) {
        let (offset, limit) = window.within(kind);
        let (total, returned) = (slice.total(), slice.items.len() as i64);
        let end = offset + returned;
        let has_more = end < total;
        kinds.insert(kind.into(), total.into());
        coverage.insert(
            kind.into(),
            json!({
                "total": total,
                "totalKind": basis(slice.is_all),
                "offset": offset,
                "limit": limit,
                "returned": returned,
                "truncated": has_more || !slice.is_all,
                "nextOffset": has_more.then_some(end),
            }),
        );
    }
    let total: i64 = slices.iter().map(Slice::total).sum();
    let is_all = slices.iter().all(|slice| slice.is_all);
    let (mut counts, mut bases) = (Map::new(), Map::new());
    for (at, (name, severity)) in SEVERITIES.into_iter().enumerate() {
        let of = slices.iter().map(|slice| slice.counts[at]);
        counts.insert(name.into(), of.sum::<i64>().into());
        let mut known = slices.iter().zip(POSSIBLE);
        let is_known = known.all(|(slice, can)| slice.is_all || !can.contains(&severity));
        bases.insert(name.into(), basis(is_known).into());
    }
    let mut items: Vec<Item> = slices.into_iter().flat_map(|slice| slice.items).collect();
    sort(&mut items);
    let times = || items.iter().map(|one| one.observed_at.as_str());
    json!({
        "generatedAt": now,
        "empty": total == 0 && is_all,
        "items": items,
        "counts": { "total": total, "bySeverity": counts, "byKind": kinds },
        "countBasis": { "total": basis(is_all), "bySeverity": bases },
        "coverage": coverage,
        "window": window,
        "freshness": {
            "generatedAt": now,
            "oldestObservedAt": times().min_by(|left, right| compare(left, right)),
            "newestObservedAt": times().max_by(|left, right| compare(left, right)),
        },
    })
}

/// What is not read from the Catalog's tables by the queue itself.
pub struct Observed {
    /// The units of the readiness document.
    pub units: Vec<Value>,
    /// The caller's open imports that belong to one of them, as an overview tells an import.
    pub jobs: Vec<Value>,
    /// Whether those are all there are.
    pub has_all_jobs: bool,
}

/// `getCatalogAttentionQueueReadModel`
pub async fn told(db: &Pool, observed: &Observed, window: &Window) -> Result<Value, Failed> {
    let at = dates::now();
    let now = time::iso(at).ok_or_else(unread)?;
    let before = time::iso(at - STALE_MS).ok_or_else(unread)?;
    let within = |kind: &str| window.within(kind);

    let (mapped, mappings) = MAPPINGS.read(db, &[&now], within("unmapped-scope")).await?;
    let (found, candidates) = CANDIDATES
        .read(db, &[&now], within("merge-conflict"))
        .await?;
    let (named, aliases) = ALIASES.read(db, &[&now], within("alias-candidate")).await?;
    let (left, scopes) = SCOPES
        .read(db, &[&now, &before], within("stale-scope-sync"))
        .await?;

    let units = observed.units.iter().map(|one| unit(one, &now));
    let mut units: Vec<Item> = units
        .filter_map(Result::transpose)
        .collect::<Result<_, _>>()?;
    let jobs = observed.jobs.iter().map(import);
    let mut jobs: Vec<Item> = jobs
        .filter_map(Result::transpose)
        .collect::<Result<_, _>>()?;
    let groups = rows::all(db, DRAFTS, &SET_FIELDS.map(Bind::Text)).await?;
    let mut rules = HashMap::new();
    for group in &groups {
        let blueprint = text(group, "blueprint_id")?;
        if !rules.contains_key(blueprint) {
            let asked = found::rules(&Reads(db), blueprint).await;
            let asked = asked.map_err(|_| Failed("the rules of a blueprint were not read".into()));
            rules.insert(blueprint, asked?);
        }
    }
    let lacking = lacking(&groups, &rules)?;
    let mut missing: Vec<Item> = lacking.iter().map(drafts).collect::<Result<_, _>>()?;

    let keys = units.iter().chain(&jobs).chain(&missing);
    let keys: Vec<&str> = keys.map(|one| one.item_key.as_str()).collect();
    let aside = if keys.is_empty() {
        Vec::new()
    } else {
        rows::all(db, ASIDE, &[Bind::Text(&now), Bind::Texts(&keys)]).await?
    };
    let aside: HashSet<&str> = aside
        .iter()
        .filter_map(|row| some(row, "item_key"))
        .collect();
    for of in [&mut units, &mut jobs, &mut missing] {
        of.retain(|one| !aside.contains(one.item_key.as_str()));
    }

    let each = |rows: &[Row], item: fn(&Row) -> Result<Option<Item>, Failed>| {
        let items = rows.iter().map(item);
        items
            .filter_map(Result::transpose)
            .collect::<Result<Vec<_>, _>>()
    };
    let slices = [
        Slice::counted(
            [0, count(&mapped, "total")?, 0],
            each(&mappings, |row| mapping(row).map(Some))?,
        ),
        Slice::counted(
            [
                count(&found, "conflict_total")?,
                count(&found, "stale_total")?,
                0,
            ],
            each(&candidates, |row| candidate(row).map(Some))?,
        ),
        Slice::seen(units, true, within("provider-health")),
        Slice::seen(jobs, observed.has_all_jobs, within("import-job")),
        Slice::counted([0, 0, count(&named, "total")?], each(&aliases, alias)?),
        Slice::counted([0, count(&left, "total")?, 0], each(&scopes, scope)?),
        Slice::seen(missing, true, within("missing-required-field")),
    ];
    Ok(whole(slices, window, &now))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(query: &str) -> Option<Window> {
        Window::of(&Query::parse(Some(query)))
    }

    #[test]
    fn a_part_of_the_queue_is_asked_for_as_node_reads_numbers() {
        let window = |kind, offset, limit| {
            Some(Window {
                kind,
                offset,
                limit,
            })
        };
        for (query, expected) in [
            ("", window(None, 0, 20)),
            ("kind=&limit=&offset=", window(None, 0, 20)),
            (
                "kind=%20import-job%20&limit=7",
                window(Some("import-job"), 0, 7),
            ),
            ("limit=0&offset=-3", window(None, 0, 1)),
            ("limit=201&offset=1e3", window(None, 1000, 200)),
            ("limit=2.9&offset=2.9", window(None, 2, 2)),
            ("limit=ten&offset=ten", window(None, 0, 20)),
            ("limit=0x10&offset=1e99", window(None, FURTHEST, 16)),
            ("kind=Import-job", None),
            ("kind=other", None),
        ] {
            assert_eq!(asked(query), expected, "{query}");
        }
    }

    #[test]
    fn a_page_is_named_as_node_encodes_it() {
        assert_eq!(component("a b/c'(é)*~"), "a%20b%2Fc'(%C3%A9)*~");
        let told = search(&[("a", "x y+z"), ("b", "é'(*)-._~&=")]);
        assert_eq!(told, "a=x+y%2Bz&b=%C3%A9%27%28*%29-._%7E%26%3D");
    }

    fn group(set: Option<&str>, has: &[&str], items: i64, since: &str) -> Row {
        let is_found = has.is_empty();
        let row = json!({
            "blueprint_id": "blp_1", "blueprint_name": "Card", "set_id": set, "set_name": set,
            "populated_field_ids": has, "item_count": items, "set_name_finds_items": is_found,
            "observed_at": since,
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn drafts_are_counted_by_their_set_and_the_field_they_lack() {
        let rule = |field: &str| json!({ "fieldId": field, "required": true });
        let rules = Rules {
            status: Some("active".into()),
            fields: json!([rule("a"), rule("b"), rule("a")]),
            names: json!({ "a": "Artist" }),
        };
        let groups = [
            group(Some("base"), &[], 2, "2026-01-02"),
            group(Some("base"), &["b"], 3, "2026-01-01"),
            group(None, &["a", "c"], 4, "2026-01-03"),
            group(None, &["a", "b"], 5, "2026-01-04"),
        ];
        let of = |rules: Rules| HashMap::from([("blp_1", rules)]);
        let told = |rules: &HashMap<&str, Rules>| -> Vec<(String, Value, Value)> {
            let lacking = lacking(&groups, rules).unwrap();
            let items = lacking.iter().map(|one| drafts(one).unwrap());
            let items = items.map(|one| {
                let page = one.resolution["href"].clone();
                (
                    format!("{} {}", one.item_key, one.observed_at),
                    json!([one.title_params, one.detail_params["count"]]),
                    page,
                )
            });
            items.collect()
        };
        let page = "/catalog/catalog-items?status=draft&missingRequiredFields=true&hasSourceReferences=true&blueprintId=blp_1";
        let expected = [
            (
                "missing-required-field:blp_1:base:a 2026-01-01".to_owned(),
                json!([{ "field": "Artist", "set": "base" }, 5]),
                json!(page),
            ),
            (
                "missing-required-field:blp_1:base:b 2026-01-02".to_owned(),
                json!([{ "field": "unnamed field (b)", "set": "base" }, 2]),
                json!(format!("{page}&search=base")),
            ),
            (
                "missing-required-field:blp_1:no-set:b 2026-01-03".to_owned(),
                json!([{ "field": "unnamed field (b)" }, 4]),
                json!(page),
            ),
        ];
        assert_eq!(told(&of(rules.clone())), expected);
        // Of a blueprint that is not in force nothing can be published, whatever it asks.
        let status = Some("draft".to_owned());
        assert!(told(&of(Rules { status, ..rules })).is_empty());
        assert!(told(&HashMap::new()).is_empty());
    }

    #[test]
    fn a_kind_that_was_not_counted_whole_leaves_what_it_can_be_open() {
        let window = asked("kind=import-job&limit=1").unwrap();
        let empty = || Slice::counted([0; 3], Vec::new());
        let job = |id: &str, status: &str| {
            let job = json!({
                "jobId": id, "operatorStatus": status, "providerKey": "tcgdex", "action": "import",
                "importScope": null, "unitKey": null, "startedAt": null, "createdAt": "2026-01-01",
            });
            import(&job).unwrap()
        };
        let jobs = ["b", "a"].map(|id| job(id, "stale").unwrap());
        assert!(job("c", "running").is_none());
        let slice = |is_all| Slice::seen(jobs.to_vec(), is_all, window.within("import-job"));
        let told = |is_all| {
            let slices = [
                empty(),
                empty(),
                empty(),
                slice(is_all),
                Slice::counted([0, 0, 3], Vec::new()),
                empty(),
                empty(),
            ];
            whole(slices, &window, "2026-01-02")
        };
        let some = told(false);
        assert_eq!(some["items"][0]["itemKey"], "import-job:a");
        assert_eq!(some["countBasis"]["total"], "lower-bound");
        let known = json!({ "critical": "lower-bound", "warning": "lower-bound", "info": "exact" });
        assert_eq!(some["countBasis"]["bySeverity"], known);
        let coverage = json!({
            "total": 2, "totalKind": "lower-bound", "offset": 0, "limit": 1, "returned": 1,
            "truncated": true, "nextOffset": 1,
        });
        assert_eq!(some["coverage"]["import-job"], coverage);
        let of_names = json!({
            "total": 3, "totalKind": "exact", "offset": 0, "limit": 0, "returned": 0,
            "truncated": true, "nextOffset": 0,
        });
        assert_eq!(some["coverage"]["alias-candidate"], of_names);
        assert_eq!(told(true)["countBasis"]["total"], "exact");
        let none = [(); 7].map(|()| empty());
        let none = whole(none, &asked("").unwrap(), "2026-01-02");
        assert_eq!(none["empty"], true);
        assert_eq!(none["freshness"]["oldestObservedAt"], Value::Null);
    }
}
