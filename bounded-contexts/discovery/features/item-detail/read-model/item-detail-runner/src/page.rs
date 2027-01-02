//! `refreshDiscoveryItemDetailPageChunk`: one chunk of pages rebuilt from the
//! mirrors, with the product schema memoized per blueprint for the caller.
use crate::plan::{Bind, json, localized_map, node, text};
use crate::postgres::Db;
use crate::sql;
use chase_sets_projection_runner::{js, postgres::Error};
use chrono::{DateTime, SecondsFormat, Utc};
use icu_collator::{Collator, options::CollatorOptions};
use icu_locale_core::locale;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Number, Value, json};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use tokio_postgres::{
    Row,
    types::{Json, ToSql},
};

/// Product schemas by blueprint, shared across one cascade slice.
pub(crate) type Schemas = HashMap<String, Value>;

/// The incumbent reads references at most this many relationships deep.
const DEPTH: usize = 4;

fn jsonb(row: &Row, column: &str) -> Result<Value, Error> {
    row.try_get::<_, Option<Json<Value>>>(column)
        .map(|v| v.map_or(Value::Null, |j| j.0))
        .map_err(|_| Error::State)
}

fn string(row: &Row, column: &str) -> Result<String, Error> {
    row.try_get(column).map_err(|_| Error::State)
}

fn optional(row: &Row, column: &str) -> Result<Option<String>, Error> {
    row.try_get(column).map_err(|_| Error::State)
}

/// `asArray`.
fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// `asStringArray`.
fn strings(value: &Value) -> Vec<&str> {
    items(value).iter().filter_map(Value::as_str).collect()
}

/// `[...new Set(values)]`.
fn unique<T: std::hash::Hash + Eq>(values: impl IntoIterator<Item = T>) -> Vec<T> {
    values
        .into_iter()
        .collect::<IndexSet<_>>()
        .into_iter()
        .collect()
}

/// A JavaScript Date read by node-postgres and bound again: millisecond
/// precision, the same instant.
fn millis(at: DateTime<Utc>) -> Result<String, Error> {
    DateTime::from_timestamp_millis(at.timestamp_millis())
        .map(|at| at.to_rfc3339_opts(SecondsFormat::Millis, true))
        .ok_or(Error::State)
}

/// `referenceIdFromValue`.
fn reference_id(value: Option<&Value>) -> Option<&str> {
    let value = value.filter(|v| v.is_object())?;
    ["referenceId", "reference_record_id"]
        .into_iter()
        .find_map(|key| value[key].as_str().filter(|s| !s.is_empty()))
}

struct Item {
    id: String,
    slug: String,
    language_code: String,
    title_i18n: Value,
    title: String,
    subtitle_i18n: Value,
    subtitle: Option<String>,
    display_badges: Value,
    description_i18n: Value,
    description: String,
    blueprint_id: Option<String>,
    status: String,
    field_values: Value,
    category_ids: Value,
    tags: Value,
    image_urls: Value,
    product_asset_sets: Value,
    image_fallback: Value,
    updated_at: String,
}

impl Item {
    /// `item.blueprint_id` when truthy: an empty id is no blueprint.
    fn blueprint(&self) -> Option<&str> {
        self.blueprint_id.as_deref().filter(|id| !id.is_empty())
    }
    fn read(row: &Row) -> Result<Self, Error> {
        Ok(Self {
            id: string(row, "catalog_item_id")?,
            slug: string(row, "slug")?,
            language_code: string(row, "language_code")?,
            title_i18n: jsonb(row, "title_i18n")?,
            title: string(row, "title")?,
            subtitle_i18n: jsonb(row, "subtitle_i18n")?,
            subtitle: optional(row, "subtitle")?,
            display_badges: jsonb(row, "display_badges")?,
            description_i18n: jsonb(row, "description_i18n")?,
            description: string(row, "description")?,
            blueprint_id: optional(row, "blueprint_id")?,
            status: string(row, "status")?,
            field_values: jsonb(row, "field_values")?,
            category_ids: jsonb(row, "category_ids")?,
            tags: jsonb(row, "tags")?,
            image_urls: jsonb(row, "image_urls")?,
            product_asset_sets: jsonb(row, "product_asset_sets")?,
            image_fallback: jsonb(row, "image_fallback")?,
            updated_at: millis(row.try_get("updated_at").map_err(|_| Error::State)?)?,
        })
    }
}

/// A field-value entry's `fieldId` as the incumbent reads it.
enum FieldId<'a> {
    /// `entry.fieldId` is undefined: the page entry omits fieldId and fieldName.
    Absent,
    /// A string id, looked up by name.
    Text(&'a str),
    /// null, a number or a boolean: never a name map key, so it is its own name.
    Raw(&'a Value),
}

struct Field<'a> {
    id: FieldId<'a>,
    entry: &'a Value,
}

struct Parsed<'a> {
    item: &'a Item,
    fields: Vec<Field<'a>>,
    categories: Vec<&'a str>,
}

/// The field-value entries this port reproduces. The incumbent throws on a
/// null entry (`entry.fieldId`), and an array or object id reaches
/// node-postgres's array encoding; both refuse.
fn fields(item: &Item) -> Result<Vec<Field<'_>>, Error> {
    items(&item.field_values)
        .iter()
        .map(|entry| {
            let id = match entry {
                Value::Null => return Err(Error::State),
                Value::Object(map) => match map.get("fieldId") {
                    None => FieldId::Absent,
                    Some(Value::String(id)) => FieldId::Text(id),
                    Some(Value::Array(_) | Value::Object(_)) => return Err(Error::State),
                    Some(raw) => FieldId::Raw(raw),
                },
                // A primitive or array entry has no fieldId or value member.
                _ => FieldId::Absent,
            };
            Ok(Field { id, entry })
        })
        .collect()
}

async fn names(
    db: &mut Db<'_, '_>,
    sql: &'static str,
    ids: &[&str],
) -> Result<HashMap<String, String>, Error> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    db.query(sql, &[&ids])
        .await?
        .iter()
        .map(|row| Ok((string(row, "id")?, string(row, "name")?)))
        .collect()
}

pub(crate) async fn refresh(
    db: &mut Db<'_, '_>,
    ids: &[String],
    schemas: &mut Schemas,
) -> Result<(), Error> {
    let rows = db.query(sql::ITEMS, &[&ids]).await?;
    let mut by_id = HashMap::new();
    for row in &rows {
        let item = Item::read(row)?;
        by_id.insert(item.id.clone(), item);
    }
    let missing: Vec<&str> = ids
        .iter()
        .filter(|id| !by_id.contains_key(*id))
        .map(String::as_str)
        .collect();
    if !missing.is_empty() {
        db.query(sql::DELETE_PAGES, &[&missing]).await?;
    }
    let chunk: Vec<&Item> = ids.iter().filter_map(|id| by_id.get(id)).collect();
    if chunk.is_empty() {
        return Ok(());
    }

    let mut field_ids = IndexSet::new();
    let mut category_ids = IndexSet::new();
    let mut reference_ids = IndexSet::new();
    let mut blueprint_ids = IndexSet::new();
    let mut parsed = Vec::new();
    for item in &chunk {
        let fields = fields(item)?;
        let raw = strings(&item.category_ids);
        let categories = unique(raw.iter().copied());
        for field in &fields {
            if let FieldId::Text(id) = field.id {
                field_ids.insert(id);
            }
            if let Some(id) = reference_id(field.entry.get("value")) {
                reference_ids.insert(id);
            }
        }
        category_ids.extend(categories.iter().copied());
        if let Some(id) = item.blueprint() {
            blueprint_ids.insert(id);
        }
        if categories.len() != raw.len() {
            let deduped = Value::from(categories.clone());
            db.write(
                sql::DEDUPE_CATEGORIES,
                &[json(Some(&deduped)), text(&item.id)],
            )
            .await?;
        }
        parsed.push(Parsed {
            item,
            fields,
            categories,
        });
    }

    let field_ids: Vec<&str> = field_ids.into_iter().collect();
    let field_names = names(db, sql::FIELD_NAMES, &field_ids).await?;
    let category_ids: Vec<&str> = category_ids.into_iter().collect();
    let mut categories = HashMap::new();
    if !category_ids.is_empty() {
        for row in db.query(sql::CATEGORIES, &[&category_ids]).await? {
            categories.insert(
                string(&row, "category_id")?,
                (string(&row, "name")?, string(&row, "slug")?),
            );
        }
    }
    let blueprint_ids: Vec<&str> = blueprint_ids.into_iter().collect();
    let blueprint_names = names(db, sql::BLUEPRINT_NAMES, &blueprint_ids).await?;
    let references = references(db, reference_ids.into_iter().collect()).await?;
    for id in &blueprint_ids {
        if !schemas.contains_key(*id) {
            let schema = schema(db, id).await?;
            schemas.insert((*id).to_owned(), schema);
        }
    }

    for Parsed {
        item,
        fields,
        categories: ids,
    } in parsed
    {
        let field_values: Vec<Value> = fields
            .iter()
            .map(|field| {
                let mut out = Map::new();
                match field.id {
                    FieldId::Absent => {}
                    FieldId::Text(id) => {
                        out.insert("fieldId".into(), id.into());
                        let name = field_names.get(id).map_or(id, String::as_str);
                        out.insert("fieldName".into(), name.into());
                    }
                    FieldId::Raw(id) => {
                        out.insert("fieldId".into(), id.clone());
                        out.insert("fieldName".into(), id.clone());
                    }
                }
                if let Some(value) = field.entry.get("value") {
                    out.insert("value".into(), value.clone());
                }
                let reference = reference_id(field.entry.get("value"))
                    .and_then(|id| references.get(id))
                    .cloned()
                    .unwrap_or(Value::Null);
                out.insert("reference".into(), reference);
                Value::Object(out)
            })
            .collect();
        let category_refs: Vec<Value> = ids
            .iter()
            .map(|id| {
                let (name, slug) = categories
                    .get(*id)
                    .map_or((*id, *id), |(n, s)| (n.as_str(), s.as_str()));
                json!({ "categoryId": id, "slug": slug, "name": name })
            })
            .collect();
        let blueprint = item.blueprint().map(|id| named(id, &blueprint_names));
        let schema = item
            .blueprint()
            .and_then(|id| schemas.get(id))
            .cloned()
            .unwrap_or(Value::Null);
        let i18n = |value: &Value, fallback: &str| {
            if value.is_null() {
                localized_map(Some(&Value::String(fallback.into())))
            } else {
                value.clone()
            }
        };
        let optional = |value: &Option<String>| value.as_deref().map_or(Bind::Null, text);
        let binds = [
            text(&item.id),
            text(&item.slug),
            text(&item.language_code),
            json(Some(&i18n(&item.title_i18n, &item.title))),
            text(&item.title),
            node(Some(&item.subtitle_i18n)).map_err(|_| Error::State)?,
            optional(&item.subtitle),
            json(Some(&Value::from(items(&item.display_badges).to_vec()))),
            json(Some(&i18n(&item.description_i18n, &item.description))),
            text(&item.description),
            optional(&item.blueprint_id),
            node(blueprint.as_ref()).map_err(|_| Error::State)?,
            text(&item.status),
            json(Some(&Value::from(field_values))),
            json(Some(&Value::from(category_refs))),
            json(Some(&Value::from(strings(&item.tags)))),
            json(Some(&Value::from(strings(&item.image_urls)))),
            json(Some(&Value::from(items(&item.product_asset_sets).to_vec()))),
            node(Some(&item.image_fallback)).map_err(|_| Error::State)?,
            node(Some(&schema)).map_err(|_| Error::State)?,
            text(&item.updated_at),
        ];
        db.write(sql::PAGE, &binds).await?;
    }
    Ok(())
}

struct Reference {
    id: String,
    type_key: String,
    key: String,
    name: String,
    attributes: Value,
    relationships: Value,
    status: String,
}

/// A relationship's `referenceId`. A null entry throws in the incumbent.
fn relationship_ids(relationships: &Value) -> Result<Vec<&str>, Error> {
    let mut ids = Vec::new();
    for edge in items(relationships) {
        match edge {
            Value::Null => return Err(Error::State),
            edge => ids.extend(edge.get("referenceId").and_then(Value::as_str)),
        }
    }
    Ok(ids)
}

/// `loadReferenceRecordMap`: rows through the relationship graph, then each
/// requested record expanded along every path up to the depth cap.
async fn references(db: &mut Db<'_, '_>, ids: Vec<&str>) -> Result<HashMap<String, Value>, Error> {
    let requested = unique(ids);
    if requested.is_empty() {
        return Ok(HashMap::new());
    }
    let mut rows: HashMap<String, Reference> = HashMap::new();
    let mut frontier: Vec<String> = requested.iter().map(|s| (*s).to_owned()).collect();
    for _ in 0..=DEPTH {
        if frontier.is_empty() {
            break;
        }
        let wanted: Vec<&str> = frontier
            .iter()
            .filter(|id| !rows.contains_key(*id))
            .map(String::as_str)
            .collect();
        let mut fetched = Vec::new();
        if !wanted.is_empty() {
            for row in db.query(sql::REFERENCES, &[&wanted]).await? {
                fetched.push(Reference {
                    id: string(&row, "reference_record_id")?,
                    type_key: string(&row, "type_key")?,
                    key: string(&row, "key")?,
                    name: string(&row, "name")?,
                    attributes: jsonb(&row, "attributes")?,
                    relationships: jsonb(&row, "relationships")?,
                    status: string(&row, "status")?,
                });
            }
        }
        let mut next = IndexSet::new();
        for row in &fetched {
            for id in relationship_ids(&row.relationships)? {
                next.insert(id.to_owned());
            }
        }
        for row in fetched {
            rows.insert(row.id.clone(), row);
        }
        frontier = next
            .into_iter()
            .filter(|id| !rows.contains_key(id))
            .collect();
    }
    let mut out = HashMap::new();
    for id in requested {
        if let Some(row) = rows.get(id) {
            out.insert(id.to_owned(), expand(row, &rows, 0, &HashSet::new())?);
        }
    }
    Ok(out)
}

fn expand(
    row: &Reference,
    rows: &HashMap<String, Reference>,
    depth: usize,
    path: &HashSet<&str>,
) -> Result<Value, Error> {
    let mut path = path.clone();
    path.insert(&row.id);
    let mut edges = Vec::new();
    for edge in items(&row.relationships) {
        if edge.is_null() {
            return Err(Error::State);
        }
        let target = edge.get("referenceId");
        let related = target
            .and_then(Value::as_str)
            .filter(|id| depth < DEPTH && !path.contains(id))
            .and_then(|id| rows.get(id));
        let mut out = Map::new();
        for key in ["relationshipType", "referenceId"] {
            if let Some(v) = edge.get(key) {
                out.insert(key.into(), v.clone());
            }
        }
        if let Some(related) = related {
            out.insert("reference".into(), expand(related, rows, depth + 1, &path)?);
        }
        edges.push(Value::Object(out));
    }
    Ok(json!({
        "referenceId": row.id,
        "typeKey": row.type_key,
        "key": row.key,
        "name": row.name,
        "attributes": row.attributes,
        "relationships": edges,
        "status": row.status,
    }))
}

type Clause<'a> = (&'a str, &'a [Value]);

struct Rule<'a> {
    dimension_id: &'a str,
    required: Option<&'a Value>,
    clauses: Vec<Clause<'a>>,
    allowed: Vec<&'a str>,
}

fn string_array(value: Option<&Value>) -> Result<&[Value], Error> {
    match value {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(a)) if a.iter().all(Value::is_string) => Ok(a),
        Some(_) => Err(Error::State),
    }
}

/// A rule's or an option's `appliesWhen`.
fn clauses(value: Option<&Value>) -> Result<Vec<Clause<'_>>, Error> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(clauses)) => clauses
            .iter()
            .map(|clause| {
                let id = clause
                    .get("dimensionId")
                    .and_then(Value::as_str)
                    .ok_or(Error::State)?;
                Ok((id, string_array(clause.get("optionIds"))?))
            })
            .collect(),
        Some(_) => Err(Error::State),
    }
}

/// `toApplicability`.
fn applicability(clauses: &[Clause<'_>]) -> Value {
    clauses
        .iter()
        .map(|(id, options)| json!({ "dimensionId": id, "optionIds": options }))
        .collect()
}

/// A dimension rule this port reproduces: string ids and arrays where the
/// incumbent spreads or maps.
fn rule(value: &Value) -> Result<Rule<'_>, Error> {
    let dimension_id = value
        .get("dimensionId")
        .and_then(Value::as_str)
        .ok_or(Error::State)?;
    let allowed = string_array(value.get("allowedOptionIds"))?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    Ok(Rule {
        dimension_id,
        required: value.get("required"),
        clauses: clauses(value.get("appliesWhen"))?,
        allowed,
    })
}

/// What a page shows of a Blueprint.
fn named(id: &str, names: &HashMap<String, String>) -> Value {
    json!({
        "blueprintId": id,
        "name": names.get(id).map_or(id, String::as_str),
    })
}

/// Gives each item's page what it shows of its Blueprint, as the mirrors have it now.
/// `shown` keeps it for the next items.
pub(crate) async fn show_blueprints(
    db: &mut Db<'_, '_>,
    items: &[(String, String)],
    shown: &mut HashMap<String, (String, String)>,
) -> Result<(), Error> {
    let blueprints = unique(items.iter().map(|(_, blueprint)| blueprint.as_str()));
    let (mut labels, mut texts) = (Vec::new(), Vec::new());
    for id in &blueprints {
        if !shown.contains_key(*id) {
            let names = names(db, sql::BLUEPRINT_NAMES, &[id]).await?;
            let schema = schema(db, id).await?;
            let texts = (js::stringify(&named(id, &names)), js::stringify(&schema));
            shown.insert((*id).to_owned(), texts);
        }
        let (label, schema) = shown[*id].clone();
        labels.push(label);
        texts.push(schema);
    }
    let (ids, of): (Vec<&str>, Vec<&str>) = items
        .iter()
        .map(|(id, blueprint)| (id.as_str(), blueprint.as_str()))
        .unzip();
    let binds: [&(dyn ToSql + Sync); 5] = [&ids, &of, &blueprints, &labels, &texts];
    db.query(sql::PAGE_BLUEPRINTS, &binds).await?;
    Ok(())
}

/// `buildProductSchema`.
async fn schema(db: &mut Db<'_, '_>, blueprint_id: &str) -> Result<Value, Error> {
    let rows = db.query(sql::SCHEMA_BLUEPRINT, &[&blueprint_id]).await?;
    let Some(blueprint) = rows.first() else {
        return Ok(Value::Null);
    };
    let rules_value = jsonb(blueprint, "dimension_rules")?;
    let order_value = jsonb(blueprint, "canonical_dimension_order")?;
    let rules = items(&rules_value)
        .iter()
        .map(rule)
        .collect::<Result<Vec<_>, _>>()?;
    let order = strings(&order_value);
    let dimension_ids: Vec<&str> = unique(
        rules
            .iter()
            .map(|r| r.dimension_id)
            .chain(rules.iter().flat_map(|r| r.clauses.iter().map(|c| c.0)))
            .chain(order.iter().copied()),
    );
    let option_ids: Vec<&str> = rules
        .iter()
        .flat_map(|r| {
            r.allowed.iter().copied().chain(
                r.clauses
                    .iter()
                    .flat_map(|c| c.1.iter().filter_map(Value::as_str)),
            )
        })
        .collect();
    let mut dimensions = HashMap::new();
    if !dimension_ids.is_empty() {
        for row in db.query(sql::SCHEMA_DIMENSIONS, &[&dimension_ids]).await? {
            dimensions.insert(
                string(&row, "dimension_id")?,
                (string(&row, "name")?, string(&row, "value_kind")?),
            );
        }
    }
    let mut options = HashMap::new();
    if !option_ids.is_empty() {
        for row in db.query(sql::SCHEMA_OPTIONS, &[&option_ids]).await? {
            let numeric: Option<f64> = row.try_get("numeric_value").map_err(|_| Error::State)?;
            let order: i32 = row.try_get("display_order").map_err(|_| Error::State)?;
            let stored = jsonb(&row, "applies_when")?;
            let applies_when = clauses(Some(&stored))?;
            options.insert(
                string(&row, "option_id")?,
                (
                    string(&row, "code")?,
                    jsonb(&row, "label_i18n")?,
                    string(&row, "label")?,
                    i64::from(order),
                    numeric
                        .and_then(Number::from_f64)
                        .map_or(Value::Null, Value::Number),
                    (!applies_when.is_empty()).then(|| applicability(&applies_when)),
                ),
            );
        }
    }
    let name = |id: &str| dimensions.get(id).map_or(id.to_owned(), |d| d.0.clone());
    // localeCompare in the worker's default locale.
    let collator = Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .map_err(|_| Error::State)?;
    let dimensions_out: Vec<Value> = rules
        .iter()
        .map(|rule| {
            let mut allowed: Vec<(i64, String, Value)> = rule
                .allowed
                .iter()
                .enumerate()
                .map(|(fallback, id)| {
                    let detail = options.get(*id);
                    let code = detail.map_or((*id).to_owned(), |d| d.0.clone());
                    let label = detail.map_or((*id).to_owned(), |d| d.2.clone());
                    let label_i18n = match detail.map(|d| &d.1) {
                        Some(v) if !v.is_null() => v.clone(),
                        _ => localized_map(Some(&Value::String(label.clone()))),
                    };
                    let display = detail.map_or(fallback as i64, |d| d.3);
                    let mut option = json!({
                        "optionId": id,
                        "code": code,
                        "label_i18n": label_i18n,
                        "label": label,
                        "displayOrder": display,
                        "numericValue": detail.map_or(Value::Null, |d| d.4.clone()),
                    });
                    if let Some(applies_when) = detail.and_then(|d| d.5.as_ref()) {
                        option["appliesWhen"] = applies_when.clone();
                    }
                    (display, code, option)
                })
                .collect();
            allowed.sort_by(|a, b| match a.0.cmp(&b.0) {
                Ordering::Equal => collator.compare(&a.1, &b.1),
                other => other,
            });
            let mut out = IndexMap::new();
            out.insert("dimensionId", Value::from(rule.dimension_id));
            out.insert("dimensionName", Value::from(name(rule.dimension_id)));
            out.insert(
                "valueKind",
                Value::from(
                    dimensions
                        .get(rule.dimension_id)
                        .map_or("unordered", |d| d.1.as_str()),
                ),
            );
            if let Some(required) = rule.required {
                out.insert("required", required.clone());
            }
            out.insert("appliesWhen", applicability(&rule.clauses));
            out.insert(
                "allowedOptions",
                allowed.into_iter().map(|(_, _, option)| option).collect(),
            );
            Value::Object(out.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
        })
        .collect();
    Ok(json!({
        "canonicalDimensionOrder": order
            .iter()
            .map(|id| json!({ "dimensionId": id, "dimensionName": name(id) }))
            .collect::<Vec<_>>(),
        "dimensions": dimensions_out,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_reference_ids_as_the_incumbent_does() {
        assert_eq!(
            reference_id(Some(
                &json!({"referenceId": "", "reference_record_id": "r"})
            )),
            Some("r")
        );
        assert_eq!(
            reference_id(Some(&json!({"referenceId": 3, "reference_record_id": "r"}))),
            Some("r")
        );
        assert_eq!(reference_id(Some(&json!(["r"]))), None);
        assert_eq!(reference_id(Some(&json!("r"))), None);
        assert_eq!(reference_id(None), None);
    }

    #[test]
    fn keeps_first_positions_and_truncates_to_milliseconds() {
        assert_eq!(unique(["b", "a", "b"]), ["b", "a"]);
        let at = DateTime::parse_from_rfc3339("2026-01-02T03:04:05.678999Z")
            .unwrap()
            .to_utc();
        assert_eq!(millis(at).unwrap(), "2026-01-02T03:04:05.678Z");
    }

    #[test]
    fn refuses_rules_the_incumbent_would_throw_on_or_spread() {
        assert!(rule(&json!({"dimensionId": "d", "appliesWhen": [{"dimensionId": "e", "optionIds": ["o"]}]})).is_ok());
        assert!(rule(&json!({"dimensionId": 1})).is_err());
        assert!(rule(&json!({"dimensionId": "d", "allowedOptionIds": "ab"})).is_err());
        assert!(rule(&json!({"dimensionId": "d", "appliesWhen": [null]})).is_err());
        assert!(clauses(Some(&json!([{"dimensionId": "e"}]))).is_ok());
        assert!(clauses(Some(&json!("e"))).is_err());
        assert_eq!(
            relationship_ids(&json!([{"referenceId": "a"}, "x", 3, {"referenceId": 4}])).unwrap(),
            ["a"]
        );
        assert!(relationship_ids(&json!([null])).is_err());
    }
}
