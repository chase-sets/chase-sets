//! The display identity the pages show, as `display-identity.ts` and
//! `display-alias-policy.ts` resolve it: the best active display template
//! whose required fields the item has, rendered over the item, its fields and
//! the reference records they name, with an accepted English alias in front.
use crate::history::{Blueprint, Item, resolved};
use crate::{Collation, MAX_REFERENCE_DEPTH, Stop, array, strings, unique};
use chase_sets_catalog_item_runner::text::{INHERITED, Text, truthy};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

/// `DISPLAY_IDENTITY_RESOLVER_VERSION`.
pub const RESOLVER_VERSION: i32 = 3;
/// `NO_TEMPLATE_MATCHED_TOKEN`.
const NO_TEMPLATE: &str = "template";
/// The review statuses the publishable alias queries take.
pub const PUBLISHABLE: [&str; 2] = ["accepted", "auto-accepted"];

/// An active `catalog_display_templates` row.
#[derive(Clone, Debug)]
pub struct Template {
    pub key: String,
    pub target_kind: String,
    pub target_id: Option<String>,
    pub priority: i32,
    pub title: String,
    pub subtitle: Option<String>,
    pub required: Value,
}

/// An alias row, and the alias the display policy chose from several.
#[derive(Clone, Debug, PartialEq)]
pub struct Alias {
    pub text: String,
    pub normalized: String,
    pub language: String,
    pub kind: String,
    pub confidence: String,
}

/// A stored event of a reference record's stream.
pub struct ReferenceEvent {
    pub record: String,
    pub version: i64,
    pub kind: String,
    pub payload: Value,
}

/// A reference record as its events leave it.
#[derive(Debug, PartialEq)]
pub struct Record {
    pub id: String,
    pub type_key: String,
    pub key: String,
    pub name: String,
    pub attributes: Map<String, Value>,
    pub relationships: Vec<Relationship>,
}

/// A member that is not a string is `None`: it names no type and no record.
#[derive(Debug, PartialEq)]
pub struct Relationship {
    pub kind: Option<String>,
    pub record: Option<String>,
}

/// `ResolvedDisplayIdentity`.
#[derive(Debug, PartialEq)]
pub struct Identity {
    pub language: String,
    pub title: String,
    pub subtitle: Option<String>,
    /// The template's key, target kind and target id.
    pub template: Option<(String, String, Option<String>)>,
    pub hash: String,
    pub status: &'static str,
    pub missing: Vec<String>,
}

/// `loadReferenceRecordRows`: folds each record's stream, in the order the
/// records first appear. A history the domain does not allow throws.
pub fn records(events: &[ReferenceEvent]) -> Result<Vec<Record>, Stop> {
    events
        .chunk_by(|left, right| left.record == right.record)
        .map(record)
        .collect()
}

/// `isLegalReferenceRecordTransition` and `evolveReferenceRecord` over one
/// record's events.
fn record(events: &[ReferenceEvent]) -> Result<Record, Stop> {
    let mut content: Option<&Value> = None;
    let mut status = "draft";
    for (version, event) in (1..).zip(events) {
        let change = event.kind.strip_prefix("catalog.reference-record.");
        let named = event
            .payload
            .get("referenceRecordId")
            .and_then(Value::as_str)
            == Some(&event.record);
        let legal = event.version == version
            && match change {
                Some("created") => content.is_none() && named,
                Some("revised") => content.is_some() && status != "archived",
                Some("aliases-resolved") => content.is_some() && named,
                Some("published") => content.is_some() && status == "draft",
                Some("deprecated") => content.is_some() && status == "active",
                Some("archived") => content.is_some() && status == "deprecated",
                _ => false,
            };
        if !legal {
            return Err(Stop::Poison);
        }
        match change {
            Some("created" | "revised") => content = Some(&event.payload),
            Some("published") => status = "active",
            Some("deprecated") => status = "deprecated",
            Some("archived") => status = "archived",
            _ => {}
        }
    }
    let (Some(first), Some(content)) = (events.first(), content) else {
        return Err(Stop::Poison);
    };
    let text = |name: &'static str| match content.get(name).filter(|value| truthy(value)) {
        None => Err(Stop::Poison),
        Some(Value::String(text)) => Ok(text.clone()),
        Some(_) => Err(Stop::Unported(name)),
    };
    let name = content
        .get("name")
        .filter(|value| truthy(value))
        .ok_or(Stop::Poison)?;
    Ok(Record {
        id: first.record.clone(),
        type_key: text("typeKey")?,
        key: text("key")?,
        name: resolved(&Text::Raw(Some(name)), "name")?,
        attributes: content
            .get("attributes")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default(),
        relationships: content
            .get("relationships")
            .map_or(&[][..], array)
            .iter()
            .map(relationship)
            .collect::<Result<_, _>>()?,
    })
}

fn relationship(entry: &Value) -> Result<Relationship, Stop> {
    // Reading a member of null throws.
    if entry.is_null() {
        return Err(Stop::Poison);
    }
    let text = |name: &str| entry.get(name).and_then(Value::as_str).map(str::to_owned);
    Ok(Relationship {
        kind: text("relationshipType"),
        record: text("referenceId"),
    })
}

/// The resolver's `referenceIdFromValue`: an empty or malformed `referenceId`
/// hides the snake-case one, unlike the pages'.
pub fn reference_id(value: Option<&Value>) -> Option<&str> {
    let map = value?.as_object()?;
    let present = |name: &str| map.get(name).filter(|value| !value.is_null());
    present("referenceId")
        .or_else(|| present("reference_record_id"))?
        .as_str()
        .filter(|id| !id.is_empty())
}

/// `selectDisplayAlias`.
pub fn select_alias(candidates: Vec<Alias>, collation: Collation) -> Option<Alias> {
    let rank = |confidence: &str| match confidence {
        "exact" => 3,
        "manual" => 2,
        "high" => 1,
        _ => 0,
    };
    let mut eligible: Vec<Alias> = candidates
        .into_iter()
        .filter(|alias| {
            is_english(&js::trim(&alias.language).to_lowercase())
                && !["generated-translation", "species-name", "romanization"]
                    .contains(&alias.kind.as_str())
                && rank(&alias.confidence) > 0
                && !js::trim(&alias.text).is_empty()
        })
        .collect();
    let official = |alias: &Alias| alias.kind == "official-equivalent";
    eligible.sort_by(|left, right| {
        official(right)
            .cmp(&official(left))
            .then_with(|| rank(&right.confidence).cmp(&rank(&left.confidence)))
            .then_with(|| collation.compare(&left.normalized, &right.normalized))
            .then_with(|| collation.compare(&left.text, &right.text))
    });
    eligible.into_iter().next().map(|alias| Alias {
        text: js::trim(&alias.text).to_owned(),
        ..alias
    })
}

fn is_english(language: &str) -> bool {
    language == "en" || language.starts_with("en-")
}

/// `composeDisplayWithNativeSecondary`.
fn compose(alias: &str, native: &str) -> String {
    let (primary, secondary) = (js::trim(alias), js::trim(native));
    if primary.is_empty() {
        secondary.to_owned()
    } else if secondary.is_empty() || primary == secondary {
        primary.to_owned()
    } else {
        format!("{primary} ({secondary})")
    }
}

/// `normalizeLanguageCode`. Lowercasing outside ASCII is not followed.
fn language(code: Option<&str>) -> Result<String, Stop> {
    let code = js::trim(code.unwrap_or_default());
    if !code.is_ascii() {
        return Err(Stop::Unported("languageCode"));
    }
    Ok(if code.is_empty() {
        "en".to_owned()
    } else {
        code.to_ascii_lowercase()
    })
}

/// A record where a graph reached it: `ReferenceRecordRef`, whose
/// relationships are followed when they are read.
#[derive(Clone)]
struct Node<'a> {
    record: &'a Record,
    depth: u32,
    /// The records above it, and itself.
    path: Vec<&'a str>,
}

impl<'a> Node<'a> {
    fn root(record: &'a Record) -> Self {
        Self {
            record,
            depth: 0,
            path: vec![&record.id],
        }
    }

    fn follow(
        &self,
        relationship: &'a Relationship,
        records: &'a HashMap<String, Record>,
    ) -> Option<Self> {
        let record = records.get(relationship.record.as_deref()?)?;
        if self.depth >= MAX_REFERENCE_DEPTH || self.path.contains(&record.id.as_str()) {
            return None;
        }
        let mut path = self.path.clone();
        path.push(&record.id);
        Some(Self {
            record,
            depth: self.depth + 1,
            path,
        })
    }
}

/// The records an item reaches: `referencesById`, in insertion order.
#[derive(Default)]
struct Graph<'a> {
    nodes: Vec<Node<'a>>,
    at: HashMap<&'a str, usize>,
}

impl<'a> Graph<'a> {
    /// `addReferenceGraph`: a shallower node takes the held one's place.
    fn add(&mut self, node: Node<'a>, records: &'a HashMap<String, Record>) {
        for relationship in self.hold(node.clone()) {
            if let Some(related) = node.follow(relationship, records) {
                self.add(related, records);
            }
        }
    }

    fn hold(&mut self, node: Node<'a>) -> &'a [Relationship] {
        let record = node.record;
        match self.at.get(record.id.as_str()) {
            Some(&at) if node.depth < self.nodes[at].depth => self.nodes[at] = node,
            Some(_) => {}
            None => {
                self.at.insert(&record.id, self.nodes.len());
                self.nodes.push(node);
            }
        }
        &record.relationships
    }

    fn get(&self, id: &str) -> Option<&Node<'a>> {
        self.at.get(id).map(|&at| &self.nodes[at])
    }

    /// `referencesByType`: of a type's records, the deepest, and of those the
    /// last one reached.
    fn of_type(&self, type_key: &str) -> Option<&Node<'a>> {
        self.nodes
            .iter()
            .filter(|node| node.record.type_key == type_key)
            .max_by_key(|node| node.depth)
    }
}

/// `catalogItemOwnDisplayIdentity`: an item by its own title and subtitle. No
/// template was looked for, so none is missing.
pub fn own(item: &Item, collation: Collation) -> Result<Identity, Stop> {
    let subtitle = item.subtitle.as_deref().map(js::trim);
    let mut identity = Identity {
        language: language(item.language.as_deref())?,
        title: item.title.clone(),
        subtitle: subtitle.filter(|text| !text.is_empty()).map(str::to_owned),
        template: None,
        hash: String::new(),
        status: "degraded",
        missing: Vec::new(),
    };
    identity.hash = hash(&snapshot(&identity, item, None, collation));
    Ok(identity)
}

/// What a refresh loads for all of its items.
pub struct Resolver<'a> {
    /// Each field's key.
    pub definitions: &'a HashMap<String, String>,
    pub templates: &'a [Template],
    pub records: &'a HashMap<String, Record>,
    pub reference_aliases: &'a HashMap<String, Alias>,
    pub collation: Collation,
}

/// `ResolutionContext`.
struct Context<'a> {
    item: &'a Item,
    fields: HashMap<&'a str, Option<&'a Value>>,
    graph: Graph<'a>,
    records: &'a HashMap<String, Record>,
    /// Absent unless the item's language prefers an English alias.
    reference_aliases: Option<&'a HashMap<String, Alias>>,
}

impl Resolver<'_> {
    /// `resolveCatalogItemDisplayIdentityWithLoadedData`.
    pub fn identity(&self, item: &Item, alias: Option<&Alias>) -> Result<Identity, Stop> {
        let language = language(item.language.as_deref())?;
        let english = is_english(&language);
        let alias = alias.filter(|_| english);
        let mut fields = HashMap::new();
        for entry in &item.fields {
            fields.insert(entry.field.as_str(), entry.value.as_ref());
            if let Some(key) = self.definitions.get(&entry.field) {
                fields.insert(key.as_str(), entry.value.as_ref());
            }
        }
        let mut graph = Graph::default();
        let direct = item
            .fields
            .iter()
            .filter_map(|entry| reference_id(entry.value.as_ref()));
        let mut seen = HashSet::new();
        for id in direct {
            if let Some(record) = self.records.get(id).filter(|_| seen.insert(id)) {
                graph.add(Node::root(record), self.records);
            }
        }
        let context = Context {
            item,
            fields,
            graph,
            records: self.records,
            reference_aliases: english.then_some(self.reference_aliases),
        };
        let titled = |native: &str| match alias {
            Some(alias) => compose(&alias.text, native),
            None => native.to_owned(),
        };
        let (template, title, subtitle, missing) = match self.select(&context)? {
            Ok(template) => {
                let missing = context.unresolved(&template.title)?;
                let rendered = context.render(&template.title)?;
                let native = match js::trim(&rendered) {
                    "" => item.title.as_str(),
                    rendered => rendered,
                };
                let subtitle = match template.subtitle.as_deref() {
                    Some(text) if !text.is_empty() => context.render(text)?,
                    _ => String::new(),
                };
                (Some(template), titled(native), subtitle, missing)
            }
            Err(missing) => (
                None,
                titled(&item.title),
                item.subtitle.clone().unwrap_or_default(),
                if missing.is_empty() {
                    vec![NO_TEMPLATE.to_owned()]
                } else {
                    missing
                },
            ),
        };
        let status = if template.is_some() && missing.is_empty() {
            "resolved"
        } else {
            "degraded"
        };
        let subtitle = js::trim(&subtitle);
        let mut missing = unique(missing.iter().map(String::as_str));
        missing.sort_by(|left, right| self.collation.compare(left, right));
        let mut identity = Identity {
            language,
            title,
            subtitle: (!subtitle.is_empty()).then(|| subtitle.to_owned()),
            template: template.map(|template| {
                (
                    template.key.clone(),
                    template.target_kind.clone(),
                    template.target_id.clone(),
                )
            }),
            hash: String::new(),
            status,
            missing,
        };
        identity.hash = hash(&snapshot(&identity, item, alias, self.collation));
        Ok(identity)
    }

    /// `selectDisplayTemplate`: the template, or the required keys the best
    /// one that targets the item misses.
    fn select(&self, context: &Context<'_>) -> Result<Result<&Template, Vec<String>>, Stop> {
        let mut targeted: Vec<(i64, &Template)> = self
            .templates
            .iter()
            .filter_map(|template| Some((context.score(template)?, template)))
            .collect();
        targeted.sort_by(|left, right| {
            right
                .0
                .cmp(&left.0)
                .then_with(|| self.collation.compare(&left.1.key, &right.1.key))
        });
        let mut best = None;
        for (_, template) in targeted {
            let missing = context.missing(template)?;
            if missing.is_empty() {
                return Ok(Ok(template));
            }
            best.get_or_insert(missing);
        }
        Ok(Err(best.unwrap_or_default()))
    }
}

impl<'a> Context<'a> {
    /// `templateScore`.
    fn score(&self, template: &Template) -> Option<i64> {
        let target = template.target_id.as_deref();
        let held = target.filter(|id| !id.is_empty());
        let base = match template.target_kind.as_str() {
            "catalog-item" => (target == Some(&self.item.id)).then_some(400_000),
            "reference-record" => self
                .graph
                .get(held?)
                .map(|node| 300_000 - i64::from(node.depth) * 1_000),
            "category" => self
                .item
                .categories
                .iter()
                .any(|id| Some(id.as_str()) == held)
                .then_some(200_000),
            "blueprint" => match (&self.item.blueprint, target) {
                (Blueprint::Id(id), Some(target)) => id == target,
                (Blueprint::Null, None) => true,
                _ => false,
            }
            .then_some(100_000),
            "global" => Some(0),
            _ => None,
        }?;
        Some(base + i64::from(template.priority))
    }

    /// `missingRequiredFieldKeys`.
    fn missing(&self, template: &Template) -> Result<Vec<String>, Stop> {
        let mut missing = Vec::new();
        for key in strings(&template.required) {
            if self.field(&key)?.is_none_or(|text| text.is_empty()) {
                missing.push(key);
            }
        }
        Ok(missing)
    }

    /// `unresolvedNonOptionalTitleTokens`.
    fn unresolved(&self, template: &str) -> Result<Vec<String>, Stop> {
        let required = replace(template, ('[', ']'), |_| Ok(String::new()))?;
        let mut unresolved = Vec::new();
        replace(&required, ('{', '}'), |token| {
            let token = js::trim(token);
            let rendered = self.token(token)?;
            if rendered.is_none_or(|text| js::trim(&text).is_empty()) {
                unresolved.push(token.to_owned());
            }
            Ok(String::new())
        })?;
        Ok(unresolved)
    }

    /// `renderTemplate`.
    fn render(&self, template: &str) -> Result<String, Stop> {
        let optional = replace(template, ('[', ']'), |segment| {
            let rendered = self.tokens(segment)?;
            Ok(if rendered.contains('{') {
                String::new()
            } else {
                rendered
            })
        })?;
        Ok(collapse(&self.tokens(&optional)?))
    }

    /// `renderTokens`.
    fn tokens(&self, text: &str) -> Result<String, Stop> {
        replace(text, ('{', '}'), |token| {
            Ok(self.token(js::trim(token))?.unwrap_or_default())
        })
    }

    /// `resolveToken`.
    fn token(&self, token: &str) -> Result<Option<String>, Stop> {
        let mut parts = token.splitn(3, '.');
        let (Some(subject), Some(name)) = (parts.next(), parts.next()) else {
            return Ok(None);
        };
        let rest = parts.next();
        Ok(match (subject, name) {
            (_, "") => None,
            ("field", _) => self.field(&token["field.".len()..])?,
            ("reference", _) => match self.graph.of_type(name) {
                Some(node) => self.reference(node, rest),
                None => None,
            },
            ("item", "title") => Some(self.item.title.clone()),
            ("item", "subtitle") => self.item.subtitle.clone(),
            _ => None,
        })
    }

    /// `resolveReferencePath`, whose path is still dotted. `None` is an empty
    /// path.
    fn reference(&self, node: &Node<'a>, path: Option<&str>) -> Option<String> {
        let Some(path) = path else {
            return Some(self.reference_name(node.record));
        };
        let (step, rest) = match path.split_once('.') {
            Some((step, rest)) => (step, Some(rest)),
            None => (path, None),
        };
        match (step, rest) {
            ("name", _) => Some(self.reference_name(node.record)),
            ("key", _) => Some(node.record.key.clone()),
            // The first part of the attribute's name must not be empty.
            ("attributes", Some(name)) if !name.is_empty() && !name.starts_with('.') => {
                plain(node.record.attributes.get(name))
            }
            ("relationship", Some(rest)) => {
                let (kind, rest) = match rest.split_once('.') {
                    Some((kind, rest)) => (kind, Some(rest)),
                    None => (rest, None),
                };
                if kind.is_empty() {
                    return None;
                }
                let relationship = node
                    .record
                    .relationships
                    .iter()
                    .find(|entry| entry.kind.as_deref() == Some(kind))?;
                self.reference(&node.follow(relationship, self.records)?, rest)
            }
            _ => None,
        }
    }

    /// `referenceDisplayName`.
    fn reference_name(&self, record: &Record) -> String {
        match self
            .reference_aliases
            .and_then(|aliases| aliases.get(&record.id))
        {
            Some(alias) => compose(&alias.text, &record.name),
            None => record.name.clone(),
        }
    }

    /// `formatCatalogValue` of the field held under this id or key.
    fn field(&self, key: &str) -> Result<Option<String>, Stop> {
        let value = self.fields.get(key).copied().flatten();
        if let Some(id) = reference_id(value) {
            let name = self.graph.get(id).map(|node| node.record.name.clone());
            return Ok(Some(name.unwrap_or_else(|| id.to_owned())));
        }
        if let Some(Value::Object(map)) = value
            && let Some(Value::Object(values)) = map.get("values")
        {
            return localized(map, values);
        }
        Ok(plain(value))
    }
}

/// `values.en ?? values[defaultLocale] ?? Object.values(values)[0]`, formatted.
fn localized(
    map: &Map<String, Value>,
    values: &Map<String, Value>,
) -> Result<Option<String>, Stop> {
    let present = |key: &str| values.get(key).filter(|value| !value.is_null());
    if let Some(english) = present("en") {
        return Ok(plain(Some(english)));
    }
    let key = match map.get("defaultLocale") {
        None => "undefined".to_owned(),
        Some(Value::String(locale)) => locale.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Unported("defaultLocale")),
        Some(scalar) => js::stringify(scalar),
    };
    if let Some(found) = present(&key) {
        return Ok(plain(Some(found)));
    }
    // An inherited property is a function or an object, which formats as null.
    if !values.contains_key(&key) && INHERITED.contains(&key.as_str()) {
        return Ok(None);
    }
    Ok(plain(members(values).first().map(|member| member.1)))
}

/// `formatPlainValue`.
fn plain(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => Some(js::trim(text))
            .filter(|text| !text.is_empty())
            .map(str::to_owned),
        scalar @ (Value::Number(_) | Value::Bool(_)) => Some(js::stringify(scalar)),
        _ => None,
    }
}

/// `text.replace(/<open>([^<open><close>]+)<close>/g, with)`.
fn replace(
    text: &str,
    (open, close): (char, char),
    mut with: impl FnMut(&str) -> Result<String, Stop>,
) -> Result<String, Stop> {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((before, inner)) = rest.split_once(open) {
        out.push_str(before);
        match inner.find([open, close]) {
            Some(end) if end > 0 && inner[end..].starts_with(close) => {
                out.push_str(&with(&inner[..end])?);
                rest = &inner[end + close.len_utf8()..];
            }
            _ => {
                out.push(open);
                rest = inner;
            }
        }
    }
    out.push_str(rest);
    Ok(out)
}

/// `collapseDisplayWhitespace`.
fn collapse(value: &str) -> String {
    const MARKS: [char; 3] = [',', '/', ':'];
    // No whitespace before a mark.
    let mut tight = String::with_capacity(value.len());
    let mut run = String::new();
    for c in value.chars() {
        if js::is_whitespace(c) {
            run.push(c);
            continue;
        }
        if !MARKS.contains(&c) {
            tight.push_str(&run);
        }
        run.clear();
        tight.push(c);
    }
    tight.push_str(&run);
    // A space after a comma or colon.
    let mut spaced = String::with_capacity(tight.len());
    let mut chars = tight.chars().peekable();
    while let Some(c) = chars.next() {
        spaced.push(c);
        if matches!(c, ',' | ':') && chars.peek().is_some_and(|next| !js::is_whitespace(*next)) {
            spaced.push(' ');
        }
    }
    let words: Vec<&str> = spaced
        .split(js::is_whitespace)
        .filter(|word| !word.is_empty())
        .collect();
    let joined = words.join(" ");
    // One run of marks off each end.
    let mut text = joined.as_str();
    if text.starts_with(MARKS) {
        text = text.trim_start_matches(MARKS).trim_start_matches(' ');
    }
    if text.ends_with(MARKS) {
        text = text.trim_end_matches(MARKS).trim_end_matches(' ');
    }
    text.to_owned()
}

/// `Object.entries` of an object node-postgres parsed from jsonb: array-index
/// keys in number order, then the rest as jsonb orders them, by byte length
/// and then bytes.
fn members(map: &Map<String, Value>) -> Vec<(&str, &Value)> {
    let mut members: Vec<(&str, &Value)> = map
        .iter()
        .map(|(key, value)| (key.as_str(), value))
        .collect();
    members.sort_by(|left, right| {
        indexes_first(left.0, right.0).unwrap_or_else(|| {
            (left.0.len(), left.0.as_bytes()).cmp(&(right.0.len(), right.0.as_bytes()))
        })
    });
    members
}

/// The order of two keys when either is an array index.
fn indexes_first(left: &str, right: &str) -> Option<Ordering> {
    match (index(left), index(right)) {
        (Some(left), Some(right)) => Some(left.cmp(&right)),
        (Some(_), None) => Some(Ordering::Less),
        (None, Some(_)) => Some(Ordering::Greater),
        (None, None) => None,
    }
}

/// A key that is an array index: canonical decimal below 2^32 - 1.
fn index(key: &str) -> Option<u32> {
    let index: u32 = key.parse().ok()?;
    (index != u32::MAX && index.to_string() == key).then_some(index)
}

/// `JSON.stringify(canonicalHashValue(value))`.
fn canonical(value: &Value, collation: Collation, out: &mut String) {
    match value {
        Value::Array(entries) => {
            out.push('[');
            for (at, entry) in entries.iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                canonical(entry, collation, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut members = members(map);
            members.sort_by(|left, right| collation.compare(left.0, right.0));
            // The rebuilt object lists its array-index keys first again.
            members
                .sort_by(|left, right| indexes_first(left.0, right.0).unwrap_or(Ordering::Equal));
            out.push('{');
            for (at, (key, entry)) in members.into_iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                string(key, out);
                out.push(':');
                canonical(entry, collation, out);
            }
            out.push('}');
        }
        scalar => out.push_str(&js::stringify(scalar)),
    }
}

fn string(text: &str, out: &mut String) {
    out.push_str(&Value::String(text.to_owned()).to_string());
}

/// The text `displayIdentityHash` hashes, its members in the incumbent's
/// order. `None` is an undefined member, which is left out.
fn snapshot(
    identity: &Identity,
    item: &Item,
    alias: Option<&Alias>,
    collation: Collation,
) -> String {
    let text = |text: &str| Value::String(text.to_owned()).to_string();
    let nullable = |value: Option<&str>| value.map_or_else(|| "null".to_owned(), text);
    let list = |entries: Vec<String>| format!("[{}]", entries.join(","));
    let template = identity.template.as_ref();
    let mut fields: Vec<_> = item.fields.iter().collect();
    fields.sort_by(|left, right| collation.compare(&left.field, &right.field));
    let fields = fields.into_iter().map(|entry| {
        let mut out = format!("{{\"fieldId\":{}", text(&entry.field));
        if let Some(value) = &entry.value {
            out.push_str(",\"value\":");
            canonical(value, collation, &mut out);
        }
        out.push('}');
        out
    });
    let mut categories = item.categories.clone();
    categories.sort_by(|left, right| collation.compare(left, right));
    let inputs = object([
        ("fallbackTitle", Some(text(&item.title))),
        ("fallbackSubtitle", Some(nullable(item.subtitle.as_deref()))),
        (
            "blueprintId",
            match &item.blueprint {
                Blueprint::Undefined => None,
                blueprint => Some(nullable(blueprint.id())),
            },
        ),
        ("fieldValues", Some(list(fields.collect()))),
        (
            "categoryIds",
            Some(list(categories.iter().map(|id| text(id)).collect())),
        ),
    ]);
    let alias = alias.map_or_else(
        || "null".to_owned(),
        |alias| {
            object([
                ("normalizedAliasText", Some(text(&alias.normalized))),
                ("aliasType", Some(text(&alias.kind))),
                ("confidence", Some(text(&alias.confidence))),
            ])
        },
    );
    object([
        ("catalogItemId", Some(text(&item.id))),
        ("languageCode", Some(text(&identity.language))),
        ("title", Some(text(&identity.title))),
        ("subtitle", Some(nullable(identity.subtitle.as_deref()))),
        (
            "templateKey",
            Some(nullable(template.map(|template| template.0.as_str()))),
        ),
        (
            "templateTargetKind",
            Some(nullable(template.map(|template| template.1.as_str()))),
        ),
        (
            "templateTargetId",
            Some(nullable(
                template.and_then(|template| template.2.as_deref()),
            )),
        ),
        ("resolverVersion", Some(RESOLVER_VERSION.to_string())),
        ("resolutionStatus", Some(text(identity.status))),
        (
            "missingTokens",
            Some(list(
                identity.missing.iter().map(|token| text(token)).collect(),
            )),
        ),
        ("resolverInputs", Some(inputs)),
        ("displayAlias", Some(alias)),
    ])
}

fn object<const N: usize>(members: [(&str, Option<String>); N]) -> String {
    let members: Vec<String> = members
        .into_iter()
        .filter_map(|(name, value)| Some(format!("\"{name}\":{}", value?)))
        .collect();
    format!("{{{}}}", members.join(","))
}

fn hash(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
