//! The leased Catalog admin component detail page replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored component, field
//! or dimension fact first waits for the Catalog projection that writes that
//! kind's table to have applied it (the incumbent's
//! `afterCatalogSourceProjections`), then refreshes the detail page rows the
//! incumbent's `buildCatalogAdminComponentProjectionHandlers` refreshes: the
//! component's own, or every component whose rules name the field, dimension
//! or option. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Number, Value};
use std::collections::HashMap;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-admin-component-detail-projection";
pub const PROJECTION: &str = "catalog-admin-component-detail-projection";
pub const CHECKPOINT: &str = "catalog-admin-component-detail-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-admin-component-detail-projection";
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
pub const EVENT_TYPES: [&str; 25] = [
    "catalog.component.activated",
    "catalog.component.archived",
    COMPONENT_CREATED,
    "catalog.component.deprecated",
    "catalog.component.dimension-rule-added",
    "catalog.component.dimension-rule-removed",
    "catalog.component.field-rule-added",
    "catalog.component.field-rule-removed",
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
    rejected: "catalog admin component detail mutation rejected",
    interrupted: "catalog admin component detail transaction interrupted",
};

/// `localProjectionCheckpointKey("catalog", catalogSourceProjectionFor(type))`:
/// the projection that writes the table an event's kind refreshes from,
/// which its handler waits on first.
pub fn source_projection_key(kind: &str) -> Option<&'static str> {
    match kind.split('.').nth(1)? {
        "component" => Some("catalog-component-projection:catalog:v1"),
        "dimension" => Some("catalog-dimension-projection:catalog:v1"),
        "field" => Some("catalog-field-projection:catalog:v1"),
        _ => None,
    }
}

/// The incumbent's read of the component is `SELECT *`; this port reads the
/// same row with its jsonb and time columns as text, to bind them back as
/// the incumbent does: the jsonb as stored (the component group writes only
/// string texts in its name and description maps, which `JSON.parse` and
/// `JSON.stringify` keep) and `updated_at` as the JavaScript `Date`
/// node-postgres parses it to, whole milliseconds.
pub const COMPONENT_SQL: &str =
    "SELECT component_id, key, name_i18n::text, name, description_i18n::text, description, status,
  field_rules::text, dimension_rules::text, date_trunc('milliseconds', updated_at)::text,
  (NOT isfinite(updated_at) OR updated_at < '275760-09-12 00:00:00+00'::timestamptz) AS in_date_range,
  current_setting('DateStyle') LIKE 'ISO,%' AS iso_dates
FROM catalog_components WHERE component_id = $1";
/// The incumbent's statements, as its text (see the tests).
pub const DELETE_SQL: &str =
    r#"DELETE FROM catalog_admin_component_detail_pages WHERE component_id = $1"#;
pub const UPSERT_SQL: &str = r#"INSERT INTO catalog_admin_component_detail_pages (
      component_id,
      key,
      name_i18n,
      name,
      description_i18n,
      description,
      status,
      field_rules,
      dimension_rules,
      updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (component_id) DO UPDATE SET
      key = EXCLUDED.key,
      name_i18n = EXCLUDED.name_i18n,
      name = EXCLUDED.name,
      description_i18n = EXCLUDED.description_i18n,
      description = EXCLUDED.description,
      status = EXCLUDED.status,
      field_rules = EXCLUDED.field_rules,
      dimension_rules = EXCLUDED.dimension_rules,
      updated_at = EXCLUDED.updated_at"#;
pub const DEPENDENCIES_SQL: &str = r#"SELECT 'component' AS dependency_kind,
            component_id AS id,
            name,
            NULL::text AS code,
            NULL::integer AS display_order,
            NULL::float8 AS numeric_value
     FROM catalog_components
     WHERE component_id = ANY($1::text[])
     UNION ALL
     SELECT 'field', field_id, name, NULL::text, NULL::integer, NULL::float8
     FROM catalog_fields
     WHERE field_id = ANY($2::text[])
     UNION ALL
     SELECT 'dimension', dimension_id, name, NULL::text, NULL::integer, NULL::float8
     FROM catalog_dimensions
     WHERE dimension_id = ANY($3::text[])
     UNION ALL
     SELECT 'option', option_id, label, code, display_order, numeric_value::float8
     FROM catalog_dimension_options
     WHERE option_id = ANY($4::text[])"#;
pub const BY_FIELD_SQL: &str =
    r#"SELECT component_id FROM catalog_components WHERE field_rules @> $1::jsonb"#;
pub const BY_DIMENSION_SQL: &str = r#"SELECT component_id
     FROM catalog_components
     WHERE dimension_rules @> $1::jsonb
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(dimension_rules) AS rule
          WHERE EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(rule->'appliesWhen', '[]'::jsonb)) AS clause
            WHERE clause->>'dimensionId' = $2
          )
        )"#;
pub const BY_CHOICE_SQL: &str = r#"SELECT component_id
     FROM catalog_components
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

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: a
    /// stream outside its kind's prefix for every handler that reads the id
    /// from the stream (`extractIdFromStreamId`). Its strict-per-stream
    /// policy quarantines the stream, and so does this port.
    Poison,
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly as text. The incumbent sends its
    /// node-postgres array literal; this port does not build it, so it stalls
    /// the group until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly as text. The incumbent sends
    /// `JSON.stringify` of the object in the key order its jsonb payload
    /// parsed to; this port does not reproduce that order, so it stalls.
    ObjectBind(&'static str),
    /// A stored rule list the incumbent's page refresh throws on (a null
    /// rule or clause, or an option or clause list that is not an array),
    /// one whose text this port cannot parse, or an id inside it that
    /// node-postgres would send as a nested array or JSON text. The incumbent
    /// quarantines the stream of the fact that refreshed it; this port stalls
    /// the group until an operator hands it back.
    Rules,
}

/// The pages a handled fact refreshes.
#[derive(Debug, PartialEq, Eq)]
pub enum Refresh {
    /// One component's page, by its bound id: `None` is SQL NULL.
    Component(Option<String>),
    /// Every component whose field rules contain this JSON text,
    /// `JSON.stringify([{ fieldId }])`.
    Field(String),
    /// Every component whose dimension rules contain the JSON text
    /// `JSON.stringify([{ dimensionId }])` or name the bound id in a clause.
    Dimension(String, Option<String>),
    /// Every component whose allowed or clause options hold the bound id.
    Choice(Option<String>),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`. An
/// array or object is refused (see `Stop`).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// `JSON.stringify([{ [name]: value }])`, where an undefined value leaves
/// the member out.
pub fn containment(name: &str, value: Option<&Value>) -> String {
    let mut member = Map::new();
    if let Some(value) = value {
        member.insert(name.to_owned(), value.clone());
    }
    js::stringify(&Value::Array(vec![Value::Object(member)]))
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
    Ok(Some(if kind == COMPONENT_CREATED {
        Refresh::Component(bind(data.get("componentId"), "componentId")?)
    } else if kind.starts_with("catalog.component.") {
        Refresh::Component(bind(
            Some(&stream(COMPONENT_STREAM_PREFIX)?),
            "componentId",
        )?)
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
            bind(id.as_ref(), "dimensionId")?,
        )
    }))
}

/// A rule's member as JavaScript reads it: an object's own member, and
/// undefined on any other non-null value.
fn member<'a>(value: &'a Value, name: &str) -> Option<&'a Value> {
    value.as_object().and_then(|object| object.get(name))
}

/// `value ?? []` where the incumbent then maps or spreads it: an array, or
/// empty when undefined or null. Anything else throws there.
fn list(value: Option<&Value>) -> Result<&[Value], Stop> {
    match value {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(items)) => Ok(items),
        Some(_) => Err(Stop::Rules),
    }
}

/// `asArray` of a stored rule list read as its text: anything but an array
/// is empty, SQL NULL included.
fn as_array(text: Option<&str>) -> Result<Vec<Value>, Stop> {
    let Some(text) = text else {
        return Ok(Vec::new());
    };
    match serde_json::from_str(text).map_err(|_| Stop::Rules)? {
        Value::Array(items) => Ok(items),
        _ => Ok(Vec::new()),
    }
}

/// A member of an id array as node-postgres sends it: undefined and null as
/// NULL, a string as itself, a number or boolean through `String`.
fn array_bind(value: Option<&Value>) -> Result<Option<String>, Stop> {
    bind(value, "").map_err(|_| Stop::Rules)
}

/// A component's stored rules, as `asArray` reads them.
#[derive(Debug, PartialEq)]
pub struct Rules {
    pub fields: Vec<Value>,
    pub dimensions: Vec<Value>,
}

/// The ids `loadAdminProjectionDependencies` is asked for, each array member
/// as node-postgres binds it. Duplicates do not change the read.
#[derive(Debug, PartialEq, Eq, Default)]
pub struct Ids {
    pub components: Vec<Option<String>>,
    pub fields: Vec<Option<String>>,
    pub dimensions: Vec<Option<String>>,
    pub options: Vec<Option<String>>,
}

impl Rules {
    /// Reads both lists, refusing what the incumbent's refresh throws on
    /// before it writes (see `Stop::Rules`).
    pub fn read(fields: Option<&str>, dimensions: Option<&str>) -> Result<Self, Stop> {
        let rules = Self {
            fields: as_array(fields)?,
            dimensions: as_array(dimensions)?,
        };
        if rules.fields.iter().any(Value::is_null) {
            return Err(Stop::Rules);
        }
        for rule in &rules.dimensions {
            if rule.is_null() {
                return Err(Stop::Rules);
            }
            list(member(rule, "allowedOptionIds"))?;
            for clause in list(member(rule, "appliesWhen"))? {
                if clause.is_null() {
                    return Err(Stop::Rules);
                }
                list(member(clause, "optionIds"))?;
            }
        }
        Ok(rules)
    }

    /// The field, dimension and option ids the refresh reads names for.
    pub fn ids(&self) -> Result<Ids, Stop> {
        let mut ids = Ids::default();
        for rule in &self.fields {
            ids.fields.push(array_bind(member(rule, "fieldId"))?);
        }
        for rule in &self.dimensions {
            ids.dimensions
                .push(array_bind(member(rule, "dimensionId"))?);
            for option in list(member(rule, "allowedOptionIds"))? {
                ids.options.push(array_bind(Some(option))?);
            }
            for clause in list(member(rule, "appliesWhen"))? {
                ids.dimensions
                    .push(array_bind(member(clause, "dimensionId"))?);
                for option in list(member(clause, "optionIds"))? {
                    ids.options.push(array_bind(Some(option))?);
                }
            }
        }
        Ok(ids)
    }

    /// `JSON.stringify(namedFieldRules)` and
    /// `JSON.stringify(namedDimensionRules)` over the dependency read.
    pub fn named(&self, names: &Dependencies) -> Result<(String, String), Stop> {
        let fields = self
            .fields
            .iter()
            .map(|rule| {
                let id = member(rule, "fieldId");
                let mut out = Map::new();
                put(&mut out, "fieldId", id.cloned());
                put(&mut out, "fieldName", name_or_id(&names.fields, id));
                put(&mut out, "required", member(rule, "required").cloned());
                Value::Object(out)
            })
            .collect();
        let mut dimensions = Vec::with_capacity(self.dimensions.len());
        for rule in &self.dimensions {
            let id = member(rule, "dimensionId");
            let mut out = Map::new();
            put(&mut out, "dimensionId", id.cloned());
            put(&mut out, "dimensionName", name_or_id(&names.dimensions, id));
            put(&mut out, "required", member(rule, "required").cloned());
            let allowed = list(member(rule, "allowedOptionIds"))?;
            out.insert(
                "allowedOptions".into(),
                allowed.iter().map(|o| names.choice(o)).collect(),
            );
            let mut clauses = Vec::new();
            for clause in list(member(rule, "appliesWhen"))? {
                let id = member(clause, "dimensionId");
                let options = list(member(clause, "optionIds"))?;
                let mut c = Map::new();
                put(&mut c, "dimensionId", id.cloned());
                put(&mut c, "dimensionName", name_or_id(&names.dimensions, id));
                c.insert("optionIds".into(), Value::Array(options.to_vec()));
                c.insert(
                    "options".into(),
                    options.iter().map(|o| names.choice(o)).collect(),
                );
                clauses.push(Value::Object(c));
            }
            out.insert("appliesWhen".into(), Value::Array(clauses));
            dimensions.push(Value::Object(out));
        }
        Ok((
            js::stringify(&Value::Array(fields)),
            js::stringify(&Value::Array(dimensions)),
        ))
    }
}

/// A member `JSON.stringify` writes unless it is undefined.
pub fn put(out: &mut Map<String, Value>, name: &str, value: Option<Value>) {
    if let Some(value) = value {
        out.insert(name.to_owned(), value);
    }
}

/// `names.get(id) ?? id`: a string id's read name, else the id itself.
pub fn name_or_id(names: &HashMap<String, Option<String>>, id: Option<&Value>) -> Option<Value> {
    if let Some(Value::String(id)) = id
        && let Some(Some(name)) = names.get(id)
    {
        return Some(Value::String(name.clone()));
    }
    id.cloned()
}

/// An option as `loadAdminProjectionDependencies` keeps it.
#[derive(Debug, Clone, PartialEq)]
pub struct Choice {
    pub code: String,
    pub label: Option<String>,
    pub display_order: i32,
    pub numeric_value: Option<f64>,
}

/// `loadAdminProjectionDependencies`'s maps. A later row for an id replaces
/// an earlier one, as `Map.set` does; option ids are unique only within a
/// dimension.
#[derive(Debug, Default, PartialEq)]
pub struct Dependencies {
    pub components: HashMap<String, Option<String>>,
    pub fields: HashMap<String, Option<String>>,
    pub dimensions: HashMap<String, Option<String>>,
    pub options: HashMap<String, Choice>,
}

impl Dependencies {
    /// One row of the dependency read, in the order PostgreSQL returns them.
    pub fn add(
        &mut self,
        kind: Option<&str>,
        id: String,
        name: Option<String>,
        code: Option<String>,
        display_order: Option<i32>,
        numeric_value: Option<f64>,
    ) {
        match kind {
            Some("component") => {
                self.components.insert(id, name);
            }
            Some("field") => {
                self.fields.insert(id, name);
            }
            Some("dimension") => {
                self.dimensions.insert(id, name);
            }
            _ => {
                if let (Some(code), Some(display_order)) = (code, display_order) {
                    self.options.insert(
                        id,
                        Choice {
                            code,
                            label: name,
                            display_order,
                            numeric_value,
                        },
                    );
                }
            }
        }
    }

    /// The incumbent's option entry: the read option's code, label (its code
    /// when the label is null), display order and numeric value (null for a
    /// value JSON cannot hold), or the id as code and label alone.
    pub fn choice(&self, id: &Value) -> Value {
        let mut out = Map::new();
        out.insert("optionId".into(), id.clone());
        match id.as_str().and_then(|id| self.options.get(id)) {
            Some(option) => {
                out.insert("code".into(), Value::String(option.code.clone()));
                out.insert(
                    "label".into(),
                    Value::String(option.label.clone().unwrap_or_else(|| option.code.clone())),
                );
                out.insert("displayOrder".into(), option.display_order.into());
                out.insert(
                    "numericValue".into(),
                    option
                        .numeric_value
                        .and_then(Number::from_f64)
                        .map_or(Value::Null, Value::Number),
                );
            }
            None => {
                out.insert("code".into(), id.clone());
                out.insert("label".into(), id.clone());
            }
        }
        Value::Object(out)
    }
}
