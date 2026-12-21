//! The leased Catalog admin blueprint detail page replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored blueprint,
//! component, field or dimension fact first waits for the Catalog projection
//! that writes that kind's table to have applied it (the incumbent's
//! `afterCatalogSourceProjections`), then refreshes the detail page rows the
//! incumbent's `buildCatalogAdminBlueprintProjectionHandlers` refreshes: the
//! blueprint's own, or every blueprint that names the component, field,
//! dimension or option. The rule assembly is the admin component detail
//! page's, which the incumbent duplicates. See the README for what it does
//! not cover.
pub use chase_sets_catalog_admin_component_runner::{
    Dependencies, Ids, Rules, Stop, bind, containment,
};
use chase_sets_catalog_admin_component_runner::{name_or_id, put};
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-admin-blueprint-detail-projection";
pub const PROJECTION: &str = "catalog-admin-blueprint-detail-projection";
pub const CHECKPOINT: &str = "catalog-admin-blueprint-detail-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-admin-blueprint-detail-projection";
pub const BLUEPRINT_CREATED: &str = "catalog.blueprint.created";
pub const COMPONENT_CREATED: &str = "catalog.component.created";
pub const FIELD_CREATED: &str = "catalog.field.created";
pub const DIMENSION_CREATED: &str = "catalog.dimension.created";
/// The dimension handlers that refresh by the payload's `optionId`.
pub const OPTION_TYPES: [&str; 4] = [
    "catalog.dimension.option-added",
    "catalog.dimension.option-deprecated",
    "catalog.dimension.option-reactivated",
    "catalog.dimension.option-revised",
];
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 31] = [
    "catalog.blueprint.archived",
    "catalog.blueprint.component-attached",
    "catalog.blueprint.component-detached",
    BLUEPRINT_CREATED,
    "catalog.blueprint.deprecated",
    "catalog.blueprint.dimensions-set",
    "catalog.blueprint.fields-set",
    "catalog.blueprint.product-resolution-rules-set",
    "catalog.blueprint.published",
    "catalog.blueprint.revised",
    "catalog.component.activated",
    "catalog.component.archived",
    COMPONENT_CREATED,
    "catalog.component.deprecated",
    "catalog.component.revised",
    "catalog.component.rules-configured",
    "catalog.dimension.activated",
    "catalog.dimension.archived",
    DIMENSION_CREATED,
    "catalog.dimension.deprecated",
    "catalog.dimension.option-added",
    "catalog.dimension.option-deprecated",
    "catalog.dimension.option-reactivated",
    "catalog.dimension.option-revised",
    "catalog.dimension.options-reordered",
    "catalog.dimension.revised",
    "catalog.field.activated",
    "catalog.field.archived",
    "catalog.field.configured",
    FIELD_CREATED,
    "catalog.field.deprecated",
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The prefixes `extractIdFromStreamId` requires of each kind's streams.
pub const BLUEPRINT_STREAM_PREFIX: &str = "catalog.blueprint-";
pub const COMPONENT_STREAM_PREFIX: &str = "catalog.component-";
pub const DIMENSION_STREAM_PREFIX: &str = "catalog.dimension-";
pub const FIELD_STREAM_PREFIX: &str = "catalog.field-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "catalog",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "catalog admin blueprint detail mutation rejected",
    interrupted: "catalog admin blueprint detail transaction interrupted",
};

/// `localProjectionCheckpointKey("catalog", catalogSourceProjectionFor(type))`:
/// the projection that writes the table an event's kind refreshes from,
/// which its handler waits on first.
pub fn source_projection_key(kind: &str) -> Option<&'static str> {
    match kind.split('.').nth(1)? {
        "blueprint" => Some("catalog-blueprint-projection:catalog:v1"),
        "component" => Some("catalog-component-projection:catalog:v1"),
        "dimension" => Some("catalog-dimension-projection:catalog:v1"),
        "field" => Some("catalog-field-projection:catalog:v1"),
        _ => None,
    }
}

/// The incumbent's read of the blueprint is `SELECT *`; this port reads the
/// same row with its jsonb and time columns as text, to bind them back as
/// the incumbent does: the jsonb maps as stored (the blueprint group writes
/// only string texts in its name and description maps, which `JSON.parse`
/// and `JSON.stringify` keep) and `updated_at` as the JavaScript `Date`
/// node-postgres parses it to, whole milliseconds.
pub const BLUEPRINT_SQL: &str = "SELECT blueprint_id, key, name_i18n::text, name, description_i18n::text, description, status,
  component_ids::text, field_rules::text, dimension_rules::text, canonical_dimension_order::text,
  date_trunc('milliseconds', updated_at)::text,
  (NOT isfinite(updated_at) OR updated_at < '275760-09-12 00:00:00+00'::timestamptz) AS in_date_range,
  current_setting('DateStyle') LIKE 'ISO,%' AS iso_dates
FROM catalog_blueprints WHERE blueprint_id = $1";
/// The incumbent's statements, as its text (see the tests). The dependency
/// read is the admin component detail page's.
pub const DELETE_SQL: &str =
    r#"DELETE FROM catalog_admin_blueprint_detail_pages WHERE blueprint_id = $1"#;
pub const UPSERT_SQL: &str = r#"INSERT INTO catalog_admin_blueprint_detail_pages (
      blueprint_id,
      key,
      name_i18n,
      name,
      description_i18n,
      description,
      status,
      components,
      field_rules,
      dimension_rules,
      canonical_dimension_order,
      updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    ON CONFLICT (blueprint_id) DO UPDATE SET
      key = EXCLUDED.key,
      name_i18n = EXCLUDED.name_i18n,
      name = EXCLUDED.name,
      description_i18n = EXCLUDED.description_i18n,
      description = EXCLUDED.description,
      status = EXCLUDED.status,
      components = EXCLUDED.components,
      field_rules = EXCLUDED.field_rules,
      dimension_rules = EXCLUDED.dimension_rules,
      canonical_dimension_order = EXCLUDED.canonical_dimension_order,
      updated_at = EXCLUDED.updated_at"#;
pub const BY_FIELD_SQL: &str =
    r#"SELECT blueprint_id FROM catalog_blueprints WHERE field_rules @> $1::jsonb"#;
pub const BY_DIMENSION_SQL: &str = r#"SELECT blueprint_id
     FROM catalog_blueprints
     WHERE dimension_rules @> $1::jsonb
        OR canonical_dimension_order @> $2::jsonb
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(dimension_rules) AS rule
          WHERE EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(rule->'appliesWhen', '[]'::jsonb)) AS clause
            WHERE clause->>'dimensionId' = $3
          )
        )"#;
pub const BY_CHOICE_SQL: &str = r#"SELECT blueprint_id
     FROM catalog_blueprints
     WHERE EXISTS (
       SELECT 1
       FROM jsonb_array_elements(dimension_rules) AS rule
       WHERE (rule->'allowedOptionIds') @> to_jsonb(ARRAY[$1]::text[])
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(rule->'appliesWhen', '[]'::jsonb)) AS clause
            WHERE (clause->'optionIds') @> to_jsonb(ARRAY[$1]::text[])
          )
     )"#;
pub const BY_COMPONENT_SQL: &str =
    r#"SELECT blueprint_id FROM catalog_blueprints WHERE component_ids @> $1::jsonb"#;

/// The pages a handled fact refreshes.
#[derive(Debug, PartialEq, Eq)]
pub enum Refresh {
    /// One blueprint's page, by its bound id: `None` is SQL NULL.
    Blueprint(Option<String>),
    /// Every blueprint whose `component_ids` contain this JSON text,
    /// `JSON.stringify([componentId])`.
    Component(String),
    /// Every blueprint whose field rules contain this JSON text,
    /// `JSON.stringify([{ fieldId }])`.
    Field(String),
    /// Every blueprint whose dimension rules contain the first JSON text,
    /// `JSON.stringify([{ dimensionId }])`, whose canonical order contains the
    /// second, `JSON.stringify([dimensionId])`, or whose clauses name the
    /// bound id.
    Dimension(String, String, Option<String>),
    /// Every blueprint whose allowed or clause options hold the bound id.
    Choice(Option<String>),
}

/// `JSON.stringify([value])`, where an undefined value is written as null.
pub fn element(value: Option<&Value>) -> String {
    js::stringify(&Value::Array(vec![value.cloned().unwrap_or(Value::Null)]))
}

/// Whether the stored fact is one of the subscription's. A payload that is
/// not an object is refused first, as the incumbent's page read refuses it.
pub fn subscribed(row: &Fact) -> Result<bool, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(false);
    }
    match row.payload {
        Value::Object(_) => Ok(true),
        _ => Err(Stop::Data),
    }
}

/// The handler's refresh for a fact the source projection has applied.
pub fn refresh(row: &Fact) -> Result<Option<Refresh>, Stop> {
    if !subscribed(row)? {
        return Ok(None);
    }
    let data = &row.payload;
    let stream = |prefix: &str| {
        row.stream
            .strip_prefix(prefix)
            .map(|id| Value::String(id.to_owned()))
            .ok_or(Stop::Poison)
    };
    let kind = row.kind.as_str();
    Ok(Some(if kind == BLUEPRINT_CREATED {
        Refresh::Blueprint(bind(data.get("blueprintId"), "blueprintId")?)
    } else if kind.starts_with("catalog.blueprint.") {
        Refresh::Blueprint(bind(
            Some(&stream(BLUEPRINT_STREAM_PREFIX)?),
            "blueprintId",
        )?)
    } else if kind == COMPONENT_CREATED {
        Refresh::Component(element(data.get("componentId")))
    } else if kind.starts_with("catalog.component.") {
        Refresh::Component(element(Some(&stream(COMPONENT_STREAM_PREFIX)?)))
    } else if kind == FIELD_CREATED {
        Refresh::Field(containment("fieldId", data.get("fieldId")))
    } else if kind.starts_with("catalog.field.") {
        Refresh::Field(containment("fieldId", Some(&stream(FIELD_STREAM_PREFIX)?)))
    } else if OPTION_TYPES.contains(&kind) {
        Refresh::Choice(bind(data.get("optionId"), "optionId")?)
    } else {
        let id = if kind == DIMENSION_CREATED {
            data.get("dimensionId").cloned()
        } else {
            Some(stream(DIMENSION_STREAM_PREFIX)?)
        };
        Refresh::Dimension(
            containment("dimensionId", id.as_ref()),
            element(id.as_ref()),
            bind(id.as_ref(), "dimensionId")?,
        )
    }))
}

/// `asStringArray` of a stored list read as its text: its string members,
/// and nothing when it is not an array, SQL NULL included. Text this port
/// cannot parse stalls (see `Stop::Rules`).
pub fn strings(text: Option<&str>) -> Result<Vec<String>, Stop> {
    let Some(text) = text else {
        return Ok(Vec::new());
    };
    Ok(match serde_json::from_str(text).map_err(|_| Stop::Rules)? {
        Value::Array(items) => items
            .into_iter()
            .filter_map(|item| match item {
                Value::String(s) => Some(s),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    })
}

/// A blueprint's stored lists, as the incumbent reads them.
#[derive(Debug, PartialEq)]
pub struct Blueprint {
    pub components: Vec<String>,
    pub rules: Rules,
    pub canonical: Vec<String>,
}

impl Blueprint {
    pub fn read(
        components: Option<&str>,
        fields: Option<&str>,
        dimensions: Option<&str>,
        canonical: Option<&str>,
    ) -> Result<Self, Stop> {
        Ok(Self {
            components: strings(components)?,
            rules: Rules::read(fields, dimensions)?,
            canonical: strings(canonical)?,
        })
    }

    /// The component, field, dimension (with the canonical order's) and
    /// option ids the refresh reads names for.
    pub fn ids(&self) -> Result<Ids, Stop> {
        let mut ids = self.rules.ids()?;
        ids.components = self.components.iter().cloned().map(Some).collect();
        ids.dimensions
            .extend(self.canonical.iter().cloned().map(Some));
        Ok(ids)
    }

    /// `JSON.stringify` of `namedComponents`, `namedFieldRules`,
    /// `namedDimensionRules` and `namedCanonicalOrder`.
    pub fn named(&self, names: &Dependencies) -> Result<[String; 4], Stop> {
        let (fields, dimensions) = self.rules.named(names)?;
        let named = |key: &str, id: &String, map, name: &str| {
            let id = Value::String(id.clone());
            let mut out = Map::new();
            out.insert(key.to_owned(), id.clone());
            put(&mut out, name, name_or_id(map, Some(&id)));
            Value::Object(out)
        };
        let components = self
            .components
            .iter()
            .map(|id| named("componentId", id, &names.components, "name"))
            .collect();
        let canonical = self
            .canonical
            .iter()
            .map(|id| named("dimensionId", id, &names.dimensions, "dimensionName"))
            .collect();
        Ok([
            js::stringify(&Value::Array(components)),
            fields,
            dimensions,
            js::stringify(&Value::Array(canonical)),
        ])
    }
}
