//! The leased passes of Catalog's Product Measure resolution reaction, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. When a Catalog Item is published or its
//! Categories or Field values change, the reaction resolves the measures of
//! every Product the item's Blueprint allows and appends them to the item's
//! Product Measure Publication stream, unless its latest complete publication
//! already says the same. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js, measures};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const EVENT_TYPES: [&str; 5] = [
    "catalog.catalog-item.published",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.field-value-set",
    "catalog.catalog-item.field-value-cleared",
];
/// The checkpoint of the projection that writes the item rows this reads.
pub const ITEM_PROJECTION_KEY: &str = "catalog-item-projection:catalog:v1";
/// The reaction writes no table. Its events are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

pub const RESOLVED: &str = "catalog.catalog-item.product-measures-resolved";
pub const PART_RECORDED: &str = "catalog.catalog-item.product-measures-publication-part-recorded";
pub const COMPLETED: &str = "catalog.catalog-item.product-measures-publication-completed";
/// `publicationPayloadBudgetBytes`.
const BUDGET: usize = 64_512;
const ITEM_STREAM: &str = "catalog.item-";

pub const REPLAY: Replay = Replay {
    subscription: "catalog.product-measure-resolution",
    projection: "catalog-product-measure-resolution",
    source: "catalog",
    target: "catalog",
    version: 2,
    revision: 1,
    checkpoint: "catalog-product-measure-resolution:catalog:v2",
    lease: "projection-group:catalog.catalog-product-measure-resolution",
    event_types: &EVENT_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "catalog product measure resolution rejected",
    interrupted: "catalog product measure resolution transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
    /// `ProductMeasurePublicationTooLargeError`, with the Product no event can hold,
    /// or without one when it is the completion. It quarantines the stream too.
    TooLarge(Option<String>),
    /// A stored value this port does not evaluate: an id that is a list or an
    /// object, or a profile snapshot that is neither an object nor null.
    Shape,
}

/// Whether the fact is one of the reaction's.
pub fn subscribed(row: &Fact) -> Result<bool, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(false);
    }
    match row.payload {
        Value::Object(_) => Ok(true),
        _ => Err(Stop::Data),
    }
}

/// `catalogItemIdFromStreamId`.
pub fn item_id(stream: &str) -> Result<&str, Stop> {
    stream.strip_prefix(ITEM_STREAM).ok_or(Stop::Poison)
}

/// The item's row beside its Blueprint's, as the resolver reads both.
#[derive(Debug)]
pub struct Item {
    pub id: String,
    pub blueprint: String,
    pub categories: Value,
    pub fields: Value,
    pub rules: Value,
    pub order: Value,
    /// The Options of the Blueprint's Dimensions that apply only with certain
    /// other Options.
    pub applicability: Value,
}

/// One Product Measure Profile, in the order the resolver tries them.
#[derive(Debug)]
pub struct Profile {
    pub active: bool,
    pub blueprint: Option<String>,
    pub categories: Value,
    pub options: Value,
    pub fields: Value,
    pub snapshot: Value,
}

/// An event the resolver decides to append.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// One selected Option, `(dimensionId, optionId)`.
pub type Selected = (String, String);

#[derive(Debug, PartialEq)]
pub struct Product {
    pub id: String,
    pub selected: Vec<Selected>,
}

/// Every item, or why there is none. The incumbent coerces what this port does
/// not evaluate and goes on, so a later throw wins over it.
fn each<T>(items: impl IntoIterator<Item = Result<T, Stop>>) -> Result<Vec<T>, Stop> {
    let mut found = Vec::new();
    let mut stalled = None;
    for item in items {
        match item {
            Ok(item) => found.push(item),
            Err(Stop::Poison) => return Err(Stop::Poison),
            Err(stop) => stalled = Some(stop),
        }
    }
    stalled.map_or(Ok(found), Err)
}

/// `String(value)`. A list or an object is not evaluated.
fn string(value: &Value) -> Result<String, Stop> {
    match value {
        Value::String(text) => Ok(text.clone()),
        Value::Array(_) | Value::Object(_) => Err(Stop::Shape),
        scalar => Ok(js::stringify(scalar)),
    }
}

/// `value.name ?? undefined`. Only null has no members to read.
fn member<'v>(value: &'v Value, name: &str) -> Result<Option<&'v Value>, Stop> {
    match value {
        Value::Null => Err(Stop::Poison),
        Value::Object(members) => Ok(members.get(name).filter(|value| !value.is_null())),
        _ => Ok(None),
    }
}

/// `String(value.name ?? "")`.
fn text(value: &Value, name: &str) -> Result<String, Stop> {
    member(value, name)?.map_or_else(|| Ok(String::new()), string)
}

/// `value.name ?? []`, of which `map` is called: anything else has none.
fn list<'v>(value: &'v Value, name: &str) -> Result<&'v [Value], Stop> {
    match member(value, name)? {
        None => Ok(&[]),
        Some(Value::Array(items)) => Ok(items),
        Some(_) => Err(Stop::Poison),
    }
}

/// `Array.isArray(value) ? value.map(String) : []`.
fn strings(value: &Value) -> Result<Vec<String>, Stop> {
    value
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .map(string)
        .collect()
}

/// `Boolean(value)`.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

/// A Dimension and the Options of it that make the clause hold.
type Clause = (String, Vec<String>);

/// `applicabilityClauses` of `value.appliesWhen`.
fn clauses(value: &Value) -> Result<Vec<Clause>, Stop> {
    each(list(value, "appliesWhen")?.iter().map(|clause| {
        let options = each(list(clause, "optionIds")?.iter().map(string))?;
        Ok((text(clause, "dimensionId")?, options))
    }))
}

/// `everyClauseHolds`.
fn every_clause_holds(clauses: &[Clause], selected: &[Selected]) -> bool {
    clauses.iter().all(|(dimension, options)| {
        selected
            .iter()
            .find(|(id, _)| id == dimension)
            .is_some_and(|(_, option)| !option.is_empty() && options.contains(option))
    })
}

#[derive(Debug)]
struct Dimension {
    id: String,
    required: bool,
    /// Each Option once, in stored order.
    options: Vec<String>,
    applies_when: Vec<Clause>,
}

impl Dimension {
    fn read(rule: &Value) -> Result<Self, Stop> {
        let named = list(rule, "allowedOptions")?.iter();
        let named = each(named.map(|option| text(option, "optionId")));
        let ids = each(list(rule, "allowedOptionIds")?.iter().map(string));
        let applies_when = clauses(rule);
        if [named.as_ref().err(), applies_when.as_ref().err()].contains(&Some(&Stop::Poison)) {
            return Err(Stop::Poison);
        }
        let mut options = named?;
        options.retain(|id| !id.is_empty());
        options.extend(ids?);
        let mut seen = std::collections::HashSet::new();
        options.retain(|id| seen.insert(id.clone()));
        Ok(Self {
            id: text(rule, "dimensionId")?,
            required: truthy(member(rule, "required")?),
            options,
            applies_when: applies_when?,
        })
    }
}

/// `enumerateProducts`: every Product the Blueprint's rules allow whose Options
/// all apply, the ones that leave an optional Dimension out included.
pub fn products(item: &Item) -> Result<Vec<Product>, Stop> {
    let restricted = item.applicability.as_array().map_or(&[][..], Vec::as_slice);
    let restricted = each(restricted.iter().map(|option| {
        let clauses = clauses(option)?;
        Ok((
            (text(option, "dimensionId")?, text(option, "optionId")?),
            clauses,
        ))
    }));
    if restricted.as_ref().err() == Some(&Stop::Poison) {
        return Err(Stop::Poison);
    }
    let empty = Value::Object(Map::new());
    let rules = item.rules.as_array().map_or(&[][..], Vec::as_slice);
    let rules = rules
        .iter()
        .map(|rule| if rule.is_object() { rule } else { &empty });
    let mut dimensions = each(rules.map(Dimension::read))?;
    let order = strings(&item.order)?;
    // With no rule at all the incumbent reads no order.
    let order = if dimensions.is_empty() {
        Vec::new()
    } else {
        order
    };
    dimensions.retain(|dimension| !dimension.id.is_empty());
    let mut found = Vec::new();
    visit(item, &dimensions, &order, 0, &mut Vec::new(), &mut found);
    // An Option's clauses can name a Dimension that comes after its own, so
    // they are read against whole selections.
    let restricted = restricted?;
    found.retain(|product| {
        restricted.iter().all(|(option, clauses)| {
            !product.selected.contains(option) || every_clause_holds(clauses, &product.selected)
        })
    });
    Ok(found)
}

fn visit(
    item: &Item,
    dimensions: &[Dimension],
    order: &[String],
    index: usize,
    selected: &mut Vec<Selected>,
    found: &mut Vec<Product>,
) {
    let Some(id) = order.get(index) else {
        found.push(product(item, order, selected));
        return;
    };
    let dimension = dimensions.iter().find(|dimension| dimension.id == *id);
    let Some(dimension) = dimension.filter(|d| every_clause_holds(&d.applies_when, selected))
    else {
        return visit(item, dimensions, order, index + 1, selected, found);
    };
    for option in &dimension.options {
        selected.push((id.clone(), option.clone()));
        visit(item, dimensions, order, index + 1, selected, found);
        selected.pop();
    }
    if !dimension.required {
        visit(item, dimensions, order, index + 1, selected, found);
    }
}

/// The Product one complete selection names. A Dimension the order holds twice
/// keeps its last Option, as the incumbent's `Map` does.
fn product(item: &Item, order: &[String], selected: &[Selected]) -> Product {
    let chosen = |id: &String| {
        let last = selected.iter().rev().find(|(dimension, _)| dimension == id);
        last.map(|(_, option)| option.as_str())
    };
    let key: Vec<String> = order
        .iter()
        .map(|id| format!("{id}:{}", chosen(id).unwrap_or("-")))
        .collect();
    Product {
        id: format!("{}::{}", item.id, key.join("|")),
        selected: order
            .iter()
            .filter_map(|id| Some((id.clone(), chosen(id).filter(|o| !o.is_empty())?.to_owned())))
            .collect(),
    }
}

/// `fieldValuesFromUnknown`: an entry without two texts is dropped.
fn field_values(value: &Value) -> impl Iterator<Item = (&str, &str)> {
    value
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .filter_map(|entry| {
            Some((
                entry.get("fieldId")?.as_str()?,
                entry.get("value")?.as_str()?,
            ))
        })
}

/// What a profile must match, read once for all the item's Products.
struct Candidate<'p> {
    options: Vec<(&'p str, &'p str)>,
    snapshot: &'p Value,
}

/// `profileMatches`, for the part that does not depend on the Product.
fn candidate<'p>(
    profile: &'p Profile,
    item: &Item,
    categories: &[String],
) -> Result<Option<Candidate<'p>>, Stop> {
    let required = strings(&profile.categories)?;
    let blueprint = profile.blueprint.as_deref().filter(|id| !id.is_empty());
    if !profile.active
        || blueprint.is_some_and(|id| id != item.blueprint)
        || !required.iter().all(|id| categories.contains(id))
        || !field_values(&profile.fields)
            .all(|required| field_values(&item.fields).any(|stored| stored == required))
    {
        return Ok(None);
    }
    // `selectedOptionsFromUnknown` drops an entry without two texts.
    let options = profile.options.as_array().map_or(&[][..], Vec::as_slice);
    let options = options
        .iter()
        .filter_map(|entry| {
            Some((
                entry.get("dimensionId")?.as_str()?,
                entry.get("optionId")?.as_str()?,
            ))
        })
        .collect();
    Ok(Some(Candidate {
        options,
        snapshot: &profile.snapshot,
    }))
}

/// `resolveProductMeasures`: the snapshot of the first profile each Product
/// matches. A Product no profile matches is left out.
pub fn resolve(item: &Item, profiles: &[Profile]) -> Result<Vec<Value>, Stop> {
    let products = products(item)?;
    let categories = strings(&item.categories)?;
    let mut candidates = Vec::new();
    for profile in profiles {
        candidates.extend(candidate(profile, item, &categories)?);
    }
    let mut resolved = Vec::new();
    for product in products {
        let matching = candidates.iter().find(|candidate| {
            candidate.options.iter().all(|(dimension, option)| {
                let holds = |(id, chosen): &Selected| id == dimension && chosen == option;
                product.selected.iter().any(holds)
            })
        });
        let Some(Candidate { snapshot, .. }) = matching else {
            continue;
        };
        let mut measure = match snapshot {
            Value::Object(members) => members.clone(),
            Value::Null => Map::new(),
            _ => return Err(Stop::Shape),
        };
        let selected: Vec<Value> = product
            .selected
            .iter()
            .map(|(dimension, option)| json!({ "dimensionId": dimension, "optionId": option }))
            .collect();
        measure.insert("catalogItemId".into(), json!(item.id));
        measure.insert("productId".into(), json!(product.id));
        measure.insert("selectedOptions".into(), Value::Array(selected));
        resolved.push(Value::Object(measure));
    }
    Ok(resolved)
}

/// The item's Product Measure Publication stream.
pub fn publication_stream(item: &str) -> String {
    format!("{}{item}", measures::STREAM_PREFIX)
}

/// `latestCompletePublication`: what the stream's last publication says. None
/// when it has none, or when the last one is unfinished or does not hold
/// together, which `ProductMeasurePublicationError` means there.
fn published(history: &[Fact], stream: &str, item: &str) -> Option<Value> {
    let kinds = [RESOLVED, PART_RECORDED, COMPLETED];
    let last = history
        .iter()
        .rev()
        .find(|event| kinds.contains(&event.kind.as_str()))?;
    if last.kind == RESOLVED {
        return Some(last.payload.clone());
    }
    if last.kind == PART_RECORDED {
        return None;
    }
    let count = measures::completion(&last.payload).ok()?.part_count;
    let first = last.version.checked_sub(count)?;
    let parts: Vec<&Fact> = history
        .iter()
        .filter(|event| (first..last.version).contains(&event.version))
        .collect();
    if parts.iter().any(|event| event.kind != PART_RECORDED) {
        return None;
    }
    let parts: Vec<_> = parts
        .iter()
        .map(|event| (event.version, event.payload.clone()))
        .collect();
    let products = measures::assemble(stream, last.version, &last.payload, &parts).ok()?;
    Some(json!({ "catalogItemId": item, "products": products }))
}

/// `isDeepStrictEqual` of two payloads: numbers are doubles and key order does not count.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(name, a)| b.get(name).is_some_and(|b| same(a, b)))
        }
        _ => a == b,
    }
}

/// `payloadBytes`.
fn bytes(value: &Value) -> usize {
    js::stringify(value).len()
}

/// `productMeasuresAreCurrent`: whether `history`, or its last publication's events,
/// ends in these measures.
pub fn is_current(item: &str, history: &[Fact], products: &[Value]) -> bool {
    published(history, &publication_stream(item), item)
        .is_some_and(|current| same(&current, &payload(item, products)))
}

fn payload(item: &str, products: &[Value]) -> Value {
    json!({ "catalogItemId": item, "products": products })
}

/// `publishProductMeasures`: the events that publish these measures over the
/// stream's `history`, none when its latest publication already says the same.
pub fn publish(item: &str, history: &[Fact], products: Vec<Value>) -> Result<Vec<Decision>, Stop> {
    if is_current(item, history, &products) {
        return Ok(Vec::new());
    }
    let payload = payload(item, &products);
    if bytes(&payload) <= BUDGET {
        let kind = RESOLVED;
        return Ok(vec![Decision { kind, payload }]);
    }
    split(item, products)
}

/// `publicationEvents` past the budget: parts in Product order, then the
/// completion that counts and digests them. A Product or a completion no event
/// can hold is `Stop::TooLarge`.
fn split(item: &str, products: Vec<Value>) -> Result<Vec<Decision>, Stop> {
    let part = |index: usize, products: Vec<Value>| json!({ "catalogItemId": item, "partIndex": index, "products": products });
    let recorded = |payload| Decision {
        kind: PART_RECORDED,
        payload,
    };
    let count = products.len();
    let digest = measures::digest(&products);
    let mut events = Vec::new();
    let mut held = Vec::new();
    let mut size = bytes(&part(0, Vec::new()));
    for product in products {
        let own = bytes(&product);
        if !held.is_empty() && size + own + 1 > BUDGET {
            events.push(recorded(part(events.len(), std::mem::take(&mut held))));
            size = bytes(&part(events.len(), Vec::new()));
        }
        size += own + usize::from(!held.is_empty());
        if size > BUDGET {
            let product = product.get("productId").and_then(Value::as_str);
            return Err(Stop::TooLarge(product.map(str::to_owned)));
        }
        held.push(product);
    }
    if !held.is_empty() {
        events.push(recorded(part(events.len(), held)));
    }
    let payload = json!({
        "catalogItemId": item,
        "partCount": events.len(),
        "productCount": count,
        "productsDigest": digest,
    });
    if bytes(&payload) > BUDGET || events.is_empty() {
        return Err(Stop::TooLarge(None));
    }
    events.push(Decision {
        kind: COMPLETED,
        payload,
    });
    Ok(events)
}
