//! The leased Catalog scope registry projection replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored reference record
//! fact becomes the writes of the incumbent
//! `buildCatalogScopeRegistryProjectionHandlers`, with the values
//! node-postgres would bind, including its refresh of every dependent record
//! read from Catalog's reference records. See the README for what it does not
//! cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod text;

pub const SUBSCRIPTION: &str = "catalog.catalog-scope-registry-projection";
pub const PROJECTION: &str = "catalog-scope-registry-projection";
pub const CHECKPOINT: &str = "catalog-scope-registry-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-scope-registry-projection";
pub const ARCHIVED: &str = "catalog.reference-record.archived";
pub const CREATED: &str = "catalog.reference-record.created";
pub const DEPRECATED: &str = "catalog.reference-record.deprecated";
pub const PUBLISHED: &str = "catalog.reference-record.published";
pub const REVISED: &str = "catalog.reference-record.revised";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [ARCHIVED, CREATED, DEPRECATED, PUBLISHED, REVISED];
/// The group's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// `REFERENCE_RECORD_STREAM_PREFIX`, which `extractIdFromStreamId` strips.
pub const RECORD_STREAM_PREFIX: &str = "catalog.reference-record-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["catalog_scope_records"];
pub const TRUNCATE: &str = "TRUNCATE TABLE catalog_scope_records";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "catalog",
    version: 1,
    revision: 2,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "catalog scope registry mutation rejected",
    interrupted: "catalog scope registry transaction interrupted",
};

/// `resolveParentScopeRecord`'s read.
pub const PARENT_SQL: &str = r#"SELECT scope_record_id,
            reference_record_id,
            product_domain,
            scope_kind,
            product_line_scope_record_id,
            series_scope_record_id
     FROM catalog_scope_records
     WHERE reference_record_id = ANY($1::text[])
     ORDER BY CASE scope_kind
       WHEN 'series' THEN 0
       WHEN 'product-line' THEN 1
       ELSE 2
     END,
     scope_record_id ASC"#;

/// `upsertScopeRecord`.
pub const UPSERT_SQL: &str = r#"INSERT INTO catalog_scope_records (
       scope_record_id,
       product_domain,
       scope_kind,
       reference_type_key,
       reference_record_id,
       reference_record_key,
       name_i18n,
       name,
       parent_scope_record_id,
       product_line_scope_record_id,
       series_scope_record_id,
       release_date,
       official_set_code,
       language_editions,
       attributes,
       relationships,
       lifecycle_status,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::date, $13, $14, $15, $16, COALESCE($17, 'draft'), $18)
     ON CONFLICT (scope_record_id) DO UPDATE SET
       product_domain = EXCLUDED.product_domain,
       scope_kind = EXCLUDED.scope_kind,
       reference_type_key = EXCLUDED.reference_type_key,
       reference_record_id = EXCLUDED.reference_record_id,
       reference_record_key = EXCLUDED.reference_record_key,
       name_i18n = EXCLUDED.name_i18n,
       name = EXCLUDED.name,
       parent_scope_record_id = EXCLUDED.parent_scope_record_id,
       product_line_scope_record_id = EXCLUDED.product_line_scope_record_id,
       series_scope_record_id = EXCLUDED.series_scope_record_id,
       release_date = EXCLUDED.release_date,
       official_set_code = EXCLUDED.official_set_code,
       language_editions = EXCLUDED.language_editions,
       attributes = EXCLUDED.attributes,
       relationships = EXCLUDED.relationships,
       lifecycle_status = COALESCE($17, catalog_scope_records.lifecycle_status),
       updated_at = EXCLUDED.updated_at"#;

/// `setCatalogScopeRecordStatus`.
pub const STATUS_SQL: &str = r#"UPDATE catalog_scope_records
     SET lifecycle_status = $2,
         updated_at = $3
     WHERE reference_record_id = $1"#;

/// `refreshDependentScopeRecords`'s read, with the same filter and order.
/// node-postgres parses `updated_at` into a JavaScript Date, which keeps
/// milliseconds, and binds it back as that instant, so the read truncates it
/// the same way. The Date parse needs the ISO output style and a time inside
/// the Date range; the two flags let the port stall where either fails.
pub const DEPENDENTS_SQL: &str = r#"SELECT reference_record_id,
            type_key,
            key,
            name,
            attributes::text AS attributes,
            relationships::text AS relationships,
            status,
            date_trunc('milliseconds', updated_at)::text AS updated_at,
            (NOT isfinite(updated_at) OR updated_at < '275760-09-12 00:00:00+00'::timestamptz) AS in_date_range,
            current_setting('DateStyle') LIKE 'ISO,%' AS iso_dates
     FROM catalog_reference_records
     WHERE relationships @> $1::jsonb
     ORDER BY type_key ASC, key ASC"#;

/// `catalogScopeRecordKinds`.
pub const SCOPE_KINDS: [&str; 4] = ["product-line", "series", "expansion", "set"];
/// `catalogScopeProductDomains` with each contract's product line key and
/// leaf reference type.
pub const DOMAINS: [(&str, &str, &str); 5] = [
    ("pokemon", "pokemon-trading-card-game", "expansion"),
    ("magic", "magic-the-gathering", "set"),
    ("yugioh", "yu-gi-oh-official-card-game", "set"),
    ("one-piece", "one-piece-card-game", "set"),
    ("lorcana", "disney-lorcana", "set"),
];

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream:
    /// `extractIdFromStreamId` on a stream outside the prefix, or
    /// `normalizeLocaleCode` on a localized name key.
    Poison,
    /// A localized name key with a character outside ASCII, whose JavaScript
    /// case mapping this port does not reproduce; the group stalls.
    ForeignLocale,
    /// Language editions that `localeCompare` would order with a character
    /// outside ASCII letters, digits and hyphens, whose collation this port
    /// does not reproduce; the group stalls.
    Collation,
}

/// A reference record's relationship as `relationshipsFromUnknown` keeps it.
#[derive(Clone, Debug, PartialEq)]
pub struct Relationship {
    pub relationship_type: String,
    pub reference_id: String,
}

/// `ReferenceRecordProjectionSnapshot`.
#[derive(Clone, Debug, PartialEq)]
pub struct Snapshot {
    pub id: String,
    pub type_key: String,
    pub key: String,
    /// A string or an object; anything else is the empty string.
    pub name: Value,
    pub attributes: Map<String, Value>,
    pub relationships: Vec<Relationship>,
}

/// The parent scope record `resolveParentScopeRecord` reads.
#[derive(Clone, Debug, PartialEq)]
pub struct Parent {
    pub scope_record_id: String,
    pub product_domain: String,
    pub scope_kind: String,
    pub product_line_scope_record_id: Option<String>,
    pub series_scope_record_id: Option<String>,
}

/// The handler for a stored fact.
#[derive(Debug, PartialEq)]
pub enum Plan {
    /// `setCatalogScopeRecordStatus`: id, status, time.
    Status([String; 3]),
    /// `projectReferenceRecordSnapshot` with its lifecycle status.
    Project {
        snapshot: Snapshot,
        lifecycle: Option<&'static str>,
    },
}

/// The incumbent's handler for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let status = match row.kind.as_str() {
        PUBLISHED => "active",
        DEPRECATED => "deprecated",
        ARCHIVED => "archived",
        CREATED => {
            return Ok(Some(Plan::Project {
                snapshot: snapshot(data),
                lifecycle: Some("draft"),
            }));
        }
        _ => {
            let mut snapshot = snapshot(data);
            snapshot.id = stream_id(&row.stream)?;
            return Ok(Some(Plan::Project {
                snapshot,
                lifecycle: None,
            }));
        }
    };
    Ok(Some(Plan::Status([
        stream_id(&row.stream)?,
        status.to_owned(),
        row.recorded_at.clone(),
    ])))
}

/// `extractIdFromStreamId(event.streamId, REFERENCE_RECORD_STREAM_PREFIX)`.
pub fn stream_id(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(RECORD_STREAM_PREFIX)
        .map(str::to_owned)
        .ok_or(Stop::Poison)
}

/// `stringAttribute`: a string that is not blank, trimmed.
pub fn string_attribute(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(s)) if !js::trim(s).is_empty() => Some(js::trim(s).to_owned()),
        _ => None,
    }
}

/// `snapshotFromEventData`.
pub fn snapshot(data: &Map<String, Value>) -> Snapshot {
    Snapshot {
        id: string_attribute(data.get("referenceRecordId")).unwrap_or_default(),
        type_key: string_attribute(data.get("typeKey")).unwrap_or_default(),
        key: string_attribute(data.get("key")).unwrap_or_default(),
        name: match data.get("name") {
            Some(name @ (Value::String(_) | Value::Object(_))) => name.clone(),
            _ => Value::String(String::new()),
        },
        attributes: object(data.get("attributes")),
        relationships: relationships(data.get("relationships")),
    }
}

/// `recordFromUnknown`.
pub fn object(value: Option<&Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    }
}

/// `relationshipsFromUnknown`.
pub fn relationships(value: Option<&Value>) -> Vec<Relationship> {
    let Some(Value::Array(entries)) = value else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|entry| {
            let entry = entry.as_object()?;
            Some(Relationship {
                relationship_type: string_attribute(entry.get("relationshipType"))?,
                reference_id: string_attribute(entry.get("referenceId"))?,
            })
        })
        .collect()
}

/// `value.trim().toLowerCase()` where it can equal an ASCII key: `None` when
/// it cannot. Of the characters outside ASCII, only U+212A lowercases to
/// ASCII alone ('k'); every other one keeps a character outside ASCII.
pub fn ascii_key(value: &str) -> Option<String> {
    js::trim(value)
        .chars()
        .map(|c| match c {
            '\u{212A}' => Some('k'),
            c if c.is_ascii() => Some(c.to_ascii_lowercase()),
            _ => None,
        })
        .collect()
}

/// `catalogScopeRecordKindForReferenceTypeKey`.
pub fn scope_kind(type_key: &str) -> Option<&'static str> {
    let key = ascii_key(type_key)?;
    SCOPE_KINDS.into_iter().find(|kind| *kind == key)
}

/// `catalogScopeProductDomainForProductLineKey`.
pub fn product_line_domain(key: &str) -> Option<&'static str> {
    let key = ascii_key(key)?;
    DOMAINS
        .into_iter()
        .find(|(_, line, _)| *line == key)
        .map(|(domain, _, _)| domain)
}

/// `normalizeCatalogScopeProductDomain`.
pub fn explicit_domain(value: Option<&str>) -> Option<&'static str> {
    let key = ascii_key(value?)?;
    let key = if key == "mtg" { "magic" } else { key.as_str() };
    DOMAINS
        .into_iter()
        .find(|(domain, _, _)| *domain == key)
        .map(|(domain, _, _)| domain)
}

/// `isReferenceTypeKeyAllowedForCatalogScopeProductDomain`; `None` for a
/// domain outside the contracts, whose lookup throws in the incumbent (an
/// `Object.prototype` name returns false there instead). Unreachable for a
/// stored parent: this projection is the only writer of
/// `catalog_scope_records`, whose CHECK limits `product_domain` to the
/// five contract domains.
pub fn allowed(domain: &str, type_key: &str) -> Option<bool> {
    let kind = scope_kind(type_key);
    if matches!(kind, Some("product-line" | "series")) {
        return Some(true);
    }
    let leaf = DOMAINS
        .into_iter()
        .find(|(name, _, _)| *name == domain)
        .map(|(_, _, leaf)| leaf)?;
    Some(kind == Some(leaf))
}

/// The part-of relationships' reference ids, once each.
pub fn parent_ids(relationships: &[Relationship]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for relationship in relationships {
        if relationship.relationship_type == "part-of" && !ids.contains(&relationship.reference_id)
        {
            ids.push(relationship.reference_id.clone());
        }
    }
    ids
}

/// One character's weight in `localeCompare`'s primary order for ASCII
/// letters, digits and the hyphen, with whether it is uppercase.
fn weight(c: char) -> Option<(u8, bool)> {
    Some(match c {
        '-' => (0, false),
        '0'..='9' => (1 + (c as u8 - b'0'), false),
        'a'..='z' => (11 + (c as u8 - b'a'), false),
        'A'..='Z' => (11 + (c as u8 - b'A'), true),
        _ => return None,
    })
}

/// `left.localeCompare(right)` for two strings of ASCII letters, digits and
/// hyphens under the worker's default locale: letters and digits by their
/// primary weight, a shorter prefix first, then lowercase before uppercase at
/// the first difference in case.
pub fn locale_compare(left: &str, right: &str) -> Ordering {
    let weights = |s: &str| s.chars().filter_map(weight).collect::<Vec<_>>();
    let (left, right) = (weights(left), weights(right));
    let primary = left.iter().map(|w| w.0).cmp(right.iter().map(|w| w.0));
    primary.then_with(|| {
        left.iter()
            .zip(&right)
            .find(|(l, r)| l.1 != r.1)
            .map_or(Ordering::Equal, |(l, r)| l.1.cmp(&r.1))
    })
}

/// `stringArrayAttribute`: the strings, trimmed, once each, without the
/// empty one, in `localeCompare` order.
pub fn string_array(value: Option<&Value>) -> Result<Vec<String>, Stop> {
    let Some(Value::Array(entries)) = value else {
        return Ok(Vec::new());
    };
    let mut items: Vec<String> = Vec::new();
    for entry in entries {
        if let Value::String(s) = entry {
            let trimmed = js::trim(s);
            if !trimmed.is_empty() && !items.iter().any(|item| item == trimmed) {
                items.push(trimmed.to_owned());
            }
        }
    }
    if items.len() > 1
        && !items
            .iter()
            .all(|item| item.chars().all(|c| weight(c).is_some()))
    {
        return Err(Stop::Collation);
    }
    items.sort_by(|a, b| locale_compare(a, b));
    Ok(items)
}

/// The upsert's values, `None` binding NULL. `lifecycle` is `None` for a
/// revision, which keeps the stored status; `updated_at` is the bound time.
/// `None` when the record is no scope record (`buildScopeRecordProjection`
/// returns null). The caller reads the parent only for a scope kind, as the
/// incumbent does.
pub fn build(
    snapshot: &Snapshot,
    kind: &'static str,
    parent: Option<&Parent>,
    lifecycle: Option<&str>,
    updated_at: &str,
) -> Result<Option<Vec<Option<String>>>, Stop> {
    let explicit =
        explicit_domain(string_attribute(snapshot.attributes.get("product-domain")).as_deref());
    let domain = if kind == "product-line" {
        product_line_domain(&snapshot.key).or(explicit)
    } else {
        parent.map(|p| p.product_domain.as_str()).or(explicit)
    };
    let Some(domain) = domain else {
        return Ok(None);
    };
    if !allowed(domain, &snapshot.type_key).ok_or(Stop::Poison)? {
        return Ok(None);
    }
    let name = text::coerce(Some(&snapshot.name))?;
    let attributes = &snapshot.attributes;
    let optional = |key: &str| string_attribute(attributes.get(key));
    let release_date = optional("release-date");
    let official_set_code = optional("official-set-code")
        .or_else(|| optional("set-code"))
        .or_else(|| optional("abbreviation"));
    let editions = string_array(attributes.get("language-editions"))?;
    let lineage = |own: &str, stored: Option<&String>| -> Option<String> {
        if kind == own {
            Some(snapshot.id.clone())
        } else {
            match parent {
                Some(p) if p.scope_kind == own => Some(p.scope_record_id.clone()),
                Some(_) => stored.cloned(),
                None => None,
            }
        }
    };
    let product_line = lineage(
        "product-line",
        parent.and_then(|p| p.product_line_scope_record_id.as_ref()),
    );
    let series = lineage(
        "series",
        parent.and_then(|p| p.series_scope_record_id.as_ref()),
    );
    let relationships: Vec<Value> = snapshot
        .relationships
        .iter()
        .map(|r| json!({ "relationshipType": r.relationship_type, "referenceId": r.reference_id }))
        .collect();
    Ok(Some(vec![
        Some(snapshot.id.clone()),
        Some(domain.to_owned()),
        Some(kind.to_owned()),
        Some(snapshot.type_key.clone()),
        Some(snapshot.id.clone()),
        Some(snapshot.key.clone()),
        Some(text::to_json(&name).to_string()),
        Some(text::resolve(&name)),
        parent.map(|p| p.scope_record_id.clone()),
        product_line,
        series,
        release_date,
        official_set_code,
        Some(js::stringify(&json!(editions))),
        Some(js::stringify(&Value::Object(attributes.clone()))),
        Some(js::stringify(&Value::Array(relationships))),
        lifecycle.map(str::to_owned),
        Some(updated_at.to_owned()),
    ]))
}

/// A dependent reference record as `refreshDependentScopeRecords` reads it.
pub fn dependent(
    id: String,
    type_key: String,
    key: String,
    name: String,
    attributes: &str,
    relationships_text: &str,
) -> Option<Snapshot> {
    let attributes: Value = serde_json::from_str(attributes).ok()?;
    let relationships_value: Value = serde_json::from_str(relationships_text).ok()?;
    Some(Snapshot {
        id,
        type_key,
        key,
        name: Value::String(name),
        attributes: object(Some(&attributes)),
        relationships: relationships(Some(&relationships_value)),
    })
}

/// `JSON.stringify([{ referenceId }])`, the dependents' containment filter.
pub fn dependents_filter(reference_id: &str) -> String {
    js::stringify(&json!([{ "referenceId": reference_id }]))
}
