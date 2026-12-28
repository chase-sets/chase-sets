//! `catalog-mirror.ts`'s `buildCatalogMirrorProjectionHandlers`, as a plan of
//! statements with the binds node-postgres would send. A consumer's runner
//! crate chooses the [`Spec`] its incumbent passes, checks the subscription
//! and payload, and executes the plan on its own session. Pure: no session,
//! no driver.
use serde_json::{Map, Value, json};

pub mod js;
pub mod measures;
pub mod schema;
pub mod sql;
#[cfg(test)]
mod tests;
pub mod text;

pub use sql::Statements;

/// `catalog-mirror.ts`'s stream prefixes, which `extractIdFromStreamId` strips.
pub const ITEM_STREAM_PREFIX: &str = "catalog.item-";
pub const BLUEPRINT_STREAM_PREFIX: &str = "catalog.blueprint-";
pub const DIMENSION_STREAM_PREFIX: &str = "catalog.dimension-";

pub const ITEM_CREATED_EVENT: &str = "catalog.catalog-item.created";
pub const BLUEPRINT_ASSIGNED_EVENT: &str = "catalog.catalog-item.blueprint-assigned";
pub const ITEM_PUBLISHED_EVENT: &str = "catalog.catalog-item.published";
pub const ITEM_RETIRED_EVENT: &str = "catalog.catalog-item.retired";
pub const ITEM_ARCHIVED_EVENT: &str = "catalog.catalog-item.archived";
pub const BLUEPRINT_CREATED_EVENT: &str = "catalog.blueprint.created";
pub const BLUEPRINT_REVISED_EVENT: &str = "catalog.blueprint.revised";
pub const DIMENSIONS_SET_EVENT: &str = "catalog.blueprint.dimensions-set";
pub const RESOLUTION_RULES_SET_EVENT: &str = "catalog.blueprint.product-resolution-rules-set";
pub const BLUEPRINT_PUBLISHED_EVENT: &str = "catalog.blueprint.published";
pub const DIMENSION_CREATED_EVENT: &str = "catalog.dimension.created";
pub const DIMENSION_REVISED_EVENT: &str = "catalog.dimension.revised";
pub const OPTION_ADDED_EVENT: &str = "catalog.dimension.option-added";
pub const OPTION_REVISED_EVENT: &str = "catalog.dimension.option-revised";
pub const METADATA_REVISED_EVENT: &str = "catalog.catalog-item.metadata-revised";
pub const DISPLAY_IDENTITY_EVENT: &str = "catalog.catalog-item.display-identity-resolved";

/// The handlers every mirror has, in the incumbent's order.
pub const CORE_EVENTS: [&str; 14] = [
    ITEM_CREATED_EVENT,
    BLUEPRINT_ASSIGNED_EVENT,
    ITEM_PUBLISHED_EVENT,
    ITEM_RETIRED_EVENT,
    ITEM_ARCHIVED_EVENT,
    BLUEPRINT_CREATED_EVENT,
    BLUEPRINT_REVISED_EVENT,
    DIMENSIONS_SET_EVENT,
    RESOLUTION_RULES_SET_EVENT,
    BLUEPRINT_PUBLISHED_EVENT,
    DIMENSION_CREATED_EVENT,
    DIMENSION_REVISED_EVENT,
    OPTION_ADDED_EVENT,
    OPTION_REVISED_EVENT,
];

/// A consumer's `CatalogMirrorSpec`, with its defaults made explicit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Spec {
    /// The statements over `tablePrefix`'s four tables.
    pub statements: Statements,
    /// `itemStatusTransitions` (each defaults to `active`, `archived`,
    /// `archived`).
    pub published: &'static str,
    pub retired: &'static str,
    pub archived: &'static str,
    /// `refreshProductSchemaOnItemPublished` (default false).
    pub refresh_on_publish: bool,
    /// `blueprintDraftStatusOnUpsert` (default true).
    pub draft_status: bool,
    /// `optionalHandlers.metadataRevised`.
    pub metadata_revised: bool,
    /// `optionalHandlers.displayIdentityResolved`.
    pub display_identity: bool,
}

/// One step of a handler, in the incumbent's order. Binds are the text
/// node-postgres sends, or `None` for SQL NULL.
#[derive(Debug, Clone, PartialEq)]
pub enum Op {
    /// One statement.
    Write(&'static str, Vec<Option<String>>),
    /// `refreshCatalogMirrorItem` for this item id bind.
    RefreshItem(Option<String>),
    /// `refreshCatalogMirrorItemsByBlueprint`.
    RefreshBlueprint(String),
    /// `findBlueprintIdsByDimension` with these binds, then a refresh of each
    /// blueprint found.
    RefreshByDimension([Option<String>; 3]),
    /// `findBlueprintIdsByDimensionOption` with this bind, then a refresh of
    /// each blueprint found.
    RefreshByOption(Option<String>),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls.
    ObjectBind(&'static str),
    /// `extractIdFromStreamId` throws: the stream lacks the prefix.
    WrongStream,
    /// `normalizeLocaleCode` throws on a localized text key.
    Locale,
    /// A localized text key with a character outside ASCII, whose JavaScript
    /// case mapping this port does not reproduce; the group stalls.
    ForeignLocale,
    /// `data.subtitle?.trim()` throws: the subtitle is neither a string nor
    /// nullish.
    Subtitle,
    /// A stored blueprint's rules have a shape this port does not rebuild a
    /// product schema from (see `schema::rules`); the group stalls.
    Schema,
}

impl Refusal {
    /// Whether the incumbent throws a plain Error for this fact, which
    /// quarantines its stream. Every other refusal stalls the group.
    pub fn quarantines(&self) -> bool {
        matches!(self, Self::WrongStream | Self::Locale | Self::Subtitle)
    }
}

impl Spec {
    /// The incumbent's handler keys for this spec, in their order: the core
    /// handlers, then the optional ones it enables.
    pub fn handlers(&self) -> Vec<&'static str> {
        let mut handlers = CORE_EVENTS.to_vec();
        if self.metadata_revised {
            handlers.push(METADATA_REVISED_EVENT);
        }
        if self.display_identity {
            handlers.push(DISPLAY_IDENTITY_EVENT);
        }
        handlers
    }

    /// The steps of this spec's handler for a fact of `kind` on `stream`
    /// with object payload `data` recorded `at`; None when the spec has no
    /// handler for `kind`.
    pub fn plan(
        &self,
        kind: &str,
        stream: &str,
        data: &Map<String, Value>,
        at: &str,
    ) -> Option<Result<Vec<Op>, Refusal>> {
        if !self.handlers().contains(&kind) {
            return None;
        }
        Some(self.steps(kind, stream, data, at))
    }

    fn steps(
        &self,
        kind: &str,
        stream: &str,
        data: &Map<String, Value>,
        at_text: &str,
    ) -> Result<Vec<Op>, Refusal> {
        let sql = &self.statements;
        let at = || Some(at_text.to_owned());
        let member = |name: &'static str| bind(data.get(name), name);
        let id = |prefix: &str| stream_id(stream, prefix);
        let owned = |s: &str| Some(s.to_owned());
        Ok(match kind {
            ITEM_CREATED_EVENT => {
                let title = text::resolve(&text::coerce(data.get("title"))?);
                let subtitle = optional_text(data.get("subtitle"))?;
                let item = member("itemId")?;
                vec![
                    Op::Write(
                        sql.item_created,
                        vec![item.clone(), language(data)?, Some(title), subtitle, at()],
                    ),
                    Op::RefreshItem(item),
                ]
            }
            METADATA_REVISED_EVENT => {
                let item = id(ITEM_STREAM_PREFIX)?;
                let title = text::resolve(&text::coerce(data.get("title"))?);
                let subtitle = optional_text(data.get("subtitle"))?;
                vec![
                    Op::Write(
                        sql.metadata_revised,
                        vec![
                            Some(item.clone()),
                            language(data)?,
                            Some(title),
                            subtitle,
                            at(),
                        ],
                    ),
                    Op::RefreshItem(Some(item)),
                ]
            }
            BLUEPRINT_ASSIGNED_EVENT => {
                let item = id(ITEM_STREAM_PREFIX)?;
                vec![
                    Op::Write(
                        sql.blueprint_assigned,
                        vec![Some(item.clone()), member("blueprintId")?, at()],
                    ),
                    Op::RefreshItem(Some(item)),
                ]
            }
            ITEM_PUBLISHED_EVENT => {
                let item = id(ITEM_STREAM_PREFIX)?;
                let mut ops = vec![Op::Write(
                    sql.item_published,
                    vec![Some(item.clone()), owned(self.published), at()],
                )];
                if self.refresh_on_publish {
                    ops.push(Op::RefreshItem(Some(item)));
                }
                ops
            }
            ITEM_RETIRED_EVENT | ITEM_ARCHIVED_EVENT => {
                let item = id(ITEM_STREAM_PREFIX)?;
                let status = if kind == ITEM_RETIRED_EVENT {
                    self.retired
                } else {
                    self.archived
                };
                vec![Op::Write(
                    sql.item_status,
                    vec![Some(item), owned(status), at()],
                )]
            }
            BLUEPRINT_CREATED_EVENT => {
                let name = text::resolve(&text::coerce(data.get("name"))?);
                let statement = if self.draft_status {
                    sql.blueprint_created_draft
                } else {
                    sql.blueprint_created
                };
                vec![Op::Write(
                    statement,
                    vec![member("blueprintId")?, Some(name), at()],
                )]
            }
            BLUEPRINT_REVISED_EVENT => {
                let blueprint = id(BLUEPRINT_STREAM_PREFIX)?;
                let name = text::resolve(&text::coerce(data.get("name"))?);
                let statement = if self.draft_status {
                    sql.blueprint_revised_draft
                } else {
                    sql.blueprint_revised
                };
                vec![
                    Op::Write(statement, vec![Some(blueprint.clone()), Some(name), at()]),
                    Op::RefreshBlueprint(blueprint),
                ]
            }
            DIMENSIONS_SET_EVENT | RESOLUTION_RULES_SET_EVENT => {
                let blueprint = id(BLUEPRINT_STREAM_PREFIX)?;
                let (statement, name) = if kind == DIMENSIONS_SET_EVENT {
                    (sql.blueprint_rules, "dimensionRules")
                } else {
                    (sql.blueprint_order, "canonicalDimensionOrder")
                };
                // `JSON.stringify(Array.isArray(value) ? value : [])`
                let list = match data.get(name) {
                    Some(value @ Value::Array(_)) => js::stringify(value),
                    _ => "[]".to_owned(),
                };
                vec![
                    Op::Write(statement, vec![Some(blueprint.clone()), Some(list), at()]),
                    Op::RefreshBlueprint(blueprint),
                ]
            }
            BLUEPRINT_PUBLISHED_EVENT => {
                let blueprint = id(BLUEPRINT_STREAM_PREFIX)?;
                let statement = if self.draft_status {
                    sql.blueprint_published_draft
                } else {
                    sql.blueprint_published
                };
                vec![
                    Op::Write(statement, vec![Some(blueprint.clone()), at()]),
                    Op::RefreshBlueprint(blueprint),
                ]
            }
            DIMENSION_CREATED_EVENT => {
                let name = text::resolve(&text::coerce(data.get("name"))?);
                let dimension = data.get("dimensionId");
                vec![
                    Op::Write(
                        sql.dimension,
                        vec![bind(dimension, "dimensionId")?, Some(name), at()],
                    ),
                    Op::RefreshByDimension(dimension_binds(dimension)?),
                ]
            }
            DIMENSION_REVISED_EVENT => {
                let dimension = Value::String(id(DIMENSION_STREAM_PREFIX)?);
                let name = text::resolve(&text::coerce(data.get("name"))?);
                vec![
                    Op::Write(
                        sql.dimension,
                        vec![bind(Some(&dimension), "dimensionId")?, Some(name), at()],
                    ),
                    Op::RefreshByDimension(dimension_binds(Some(&dimension))?),
                ]
            }
            OPTION_ADDED_EVENT | OPTION_REVISED_EVENT => {
                let dimension = id(DIMENSION_STREAM_PREFIX)?;
                // `label ?? labels`
                let label = match data.get("label") {
                    None | Some(Value::Null) => data.get("labels"),
                    present => present,
                };
                let values = text::coerce_option_label(label)?;
                let option = member("optionId")?;
                vec![
                    Op::Write(
                        sql.option,
                        vec![
                            option.clone(),
                            Some(dimension),
                            member("code")?,
                            Some(js::stringify(&text::to_json(&values))),
                            Some(text::resolve(&values)),
                            at(),
                            applies_when(data),
                        ],
                    ),
                    Op::RefreshByOption(option),
                ]
            }
            DISPLAY_IDENTITY_EVENT => {
                // `data.subtitle?.trim() || null`, evaluated before any bind.
                let subtitle = match data.get("subtitle") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => {
                        Some(js::trim(s).to_owned()).filter(|s| !s.is_empty())
                    }
                    Some(_) => return Err(Refusal::Subtitle),
                };
                let item = member("catalogItemId")?;
                vec![
                    Op::Write(
                        sql.display_identity,
                        vec![
                            item.clone(),
                            language(data)?,
                            member("title")?,
                            subtitle,
                            at(),
                        ],
                    ),
                    Op::RefreshItem(item),
                ]
            }
            _ => unreachable!("every handler has steps"),
        })
    }
}

/// `extractIdFromStreamId`.
pub fn stream_id(stream: &str, prefix: &str) -> Result<String, Refusal> {
    stream
        .strip_prefix(prefix)
        .map(str::to_owned)
        .ok_or(Refusal::WrongStream)
}

/// `appliesWhen == null ? null : JSON.stringify(appliesWhen)`.
fn applies_when(data: &Map<String, Value>) -> Option<String> {
    let clauses = data.get("appliesWhen").filter(|value| !value.is_null());
    clauses.map(js::stringify)
}

/// `languageCode ?? "en"`.
fn language(data: &Map<String, Value>) -> Result<Option<String>, Refusal> {
    match data.get("languageCode") {
        None | Some(Value::Null) => Ok(Some("en".to_owned())),
        present => bind(present, "languageCode"),
    }
}

/// A title-like subtitle: nullish is NULL, anything else its resolved text,
/// with empty text NULL.
fn optional_text(value: Option<&Value>) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        present => Some(text::resolve(&text::coerce(present)?)).filter(|s| !s.is_empty()),
    })
}

/// `findBlueprintIdsByDimension`'s binds: `JSON.stringify([{ dimensionId }])`
/// (an absent id leaves the object empty), `JSON.stringify([dimensionId])`
/// (absent is `null`) and the id itself.
fn dimension_binds(dimension: Option<&Value>) -> Result<[Option<String>; 3], Refusal> {
    let one = match dimension {
        None => json!([{}]),
        Some(value) => json!([{ "dimensionId": value }]),
    };
    let list = json!([dimension.cloned().unwrap_or(Value::Null)]);
    Ok([
        Some(js::stringify(&one)),
        Some(js::stringify(&list)),
        bind(dimension, "dimensionId")?,
    ])
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Refusal`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(js::number(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_)) => return Err(Refusal::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Refusal::ObjectBind(name)),
    })
}
