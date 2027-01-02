//! The Dimensions, Fields, reference data, Components, Blueprints, Categories and display templates an environment
//! begins with: `seedTcgdexCatalogIntegrationProfile`. Each bootstrap makes those that are missing, ends what one
//! that was cut off had begun, and adds what the code says more of one that is there. What an operator wrote stays,
//! but for a display template, which is as the code has it. No route leads here.

use crate::{
    Refused, Stop,
    authored::Written,
    blueprints::Blueprint,
    categories::Category,
    command::{Commands, Event, Record, Status, told},
    components::Component,
    dimensions::Dimension,
    fields::Field,
    references::{ReferenceRecord, ReferenceType},
    templates::Template,
};
use chase_sets_api_mounts::{Commits, Failed};
use chase_sets_catalog_admin_item_runner::{
    Target, blueprints,
    sql::{ALL_ITEMS_SQL, ENQUEUE_SQL, ITEMS_OF_BLUEPRINTS_SQL},
};
use chase_sets_event_store::{
    Context, Pool, Session, Stored, Type, column, create_id, read_stream,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{collections::BTreeSet, sync::LazyLock};

/// What an empty database gets, in the order it is made in: `native-first-records.test.ts` writes it.
static IN_CODE: LazyLock<Vec<Line>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("first/records.json")).expect("the first records are JSON")
});

/// Who has the keys. Two records with one key would be two answers to one question.
const KEYS: &str = "SELECT stream_id, event_type, payload->>'key', payload->>'typeKey' FROM event_store_events WHERE event_type = ANY($1::text[]) AND payload->>'key' = ANY($2::text[])";
/// What was last decided about each name a provider has for a record. The read model may not have all of them.
const MAPPINGS: &str = "SELECT count(*)::integer FROM (SELECT DISTINCT ON (stream_id) payload->>'reviewStatus' AS status FROM event_store_events WHERE stream_id IN (SELECT stream_id FROM event_store_events WHERE event_type = 'catalog.provider-scope-mapping.proposed' AND payload->>'scopeRecordId' = $1) ORDER BY stream_id, stream_version DESC) AS mapping WHERE status IN ('accepted', 'auto-accepted')";
const DEPRECATED: &str = "catalog.reference-record.deprecated";
const TEMPLATE: &str = "Display Template";

#[derive(Deserialize)]
#[serde(untagged)]
enum Line {
    One(First),
    Twice(Duplicate),
}

/// A record, and the events that make it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct First {
    one: String,
    stream: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    pub key: String,
    type_key: Option<String>,
    /// What an earlier release wrote for some attributes, and nobody since.
    #[serde(default)]
    pub superseded: Map<String, Value>,
    events: Vec<(String, Value)>,
}

/// A record that a provider's import made beside one of these.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Duplicate {
    reference_record_id: String,
    canonical_reference_record_id: String,
    type_key: String,
    attribute_key: String,
}

impl First {
    /// What the event that makes it says.
    pub fn said(&self, member: &str) -> &Value {
        &self.events[0].1[member]
    }

    fn told(&self, what: &str) -> Failed {
        Failed(format!("{} {} {what}", self.one, self.key))
    }
}

/// A kind of record an environment begins with.
pub(crate) trait Begun: Record {
    /// What one that is there lacks, whatever its status is. `history` are its events.
    fn lacking(&self, _first: &First, _history: &[Stored]) -> Result<Option<Event>, Refused> {
        Ok(None)
    }

    /// The Field rules of one in use, if what they change asks nothing more of its items.
    fn eased(&self, _rules: &Value) -> Option<Event> {
        None
    }
}

/// How many were not as they are now.
pub async fn make_sure(db: &Pool) -> Result<usize, Failed> {
    // Nobody in particular does it, as in the TypeScript seed.
    let context = Context {
        tenant_id: create_id("tnt"),
        performed_by_user_id: create_id("usr"),
        for_account_id: create_id("acc"),
        trace: None,
    };
    let commands = Commands {
        db,
        requests: db,
        context,
        commits: &Commits::default(),
    };
    let mut db = db.session().await?;
    let keys = keys(&mut db).await?;
    let mut changed = 0;
    for line in IN_CODE.iter() {
        let name = match line {
            Line::One(first) => first.stream.as_str(),
            Line::Twice(duplicate) => duplicate.reference_record_id.as_str(),
        };
        let done = match line {
            Line::One(first) => one(&commands, &mut db, first, &keys).await,
            Line::Twice(duplicate) => retire(&commands, &mut db, duplicate).await,
        };
        changed += usize::from(done.map_err(|stop| match stop {
            Stop::Failed(Failed(told)) => Failed(format!("{name}: {told}")),
            Stop::Told(_) => Failed(format!("{name} was changed meanwhile or cannot be so")),
        })?);
    }
    Ok(changed)
}

struct Key {
    stream: String,
    created: String,
    key: String,
    type_key: Option<String>,
}

async fn keys(db: &mut Session) -> Result<Vec<Key>, Failed> {
    let firsts = || {
        IN_CODE.iter().filter_map(|line| match line {
            Line::One(first) if !first.key.is_empty() => Some(first),
            _ => None,
        })
    };
    let kinds: BTreeSet<String> = firsts().map(|first| first.events[0].0.clone()).collect();
    let kinds: Vec<String> = kinds.into_iter().collect();
    let keys: Vec<String> = firsts().map(|first| first.key.clone()).collect();
    let binds = [
        (&kinds as _, Type::TEXT_ARRAY),
        (&keys as _, Type::TEXT_ARRAY),
    ];
    let rows = db.query(KEYS, &binds).await?;
    let keys = rows.iter().map(|row| {
        Ok(Key {
            stream: column(row, 0)?,
            created: column(row, 1)?,
            key: column(row, 2)?,
            type_key: column(row, 3)?,
        })
    });
    keys.collect()
}

/// Whether anything was written.
async fn one(
    commands: &Commands<'_>,
    db: &mut Session,
    first: &'static First,
    keys: &[Key],
) -> Result<bool, Stop> {
    let is_another = |key: &Key| {
        key.created == first.events[0].0
            && key.key == first.key
            && (first.type_key.is_none() || key.type_key == first.type_key)
            && key.stream != first.stream
    };
    if keys.iter().any(is_another) {
        return Err(first.told("has its key from another record").into());
    }
    let history = read_stream(db, &first.stream, usize::MAX).await?;
    let events = needed(first, &history)?;
    if events.is_empty() {
        return Ok(false);
    }
    if first.one == TEMPLATE {
        // As the TypeScript bootstrap does, but before the change. An item the worker takes in between keeps its old
        // name until the projection of items queues it once more, which it does for each template's event.
        name_again(db, &targets(&history, &events)).await?;
    }
    let version = history.last().map_or(0, |event| event.version);
    let stored = commands.append_on(db, &first.stream, version, events);
    stored.await?;
    Ok(true)
}

/// What a template is for after these events, and before them too if one revises it.
fn targets(history: &[Stored], events: &[Event]) -> Vec<Target> {
    let mut of: Vec<(&str, &Value)> = Vec::new();
    of.extend(
        history
            .iter()
            .map(|event| (event.kind.as_str(), &event.payload)),
    );
    of.extend(events.iter().map(|(kind, payload)| (*kind, payload)));
    of.retain(|(kind, _)| kind.ends_with(".created") || kind.ends_with(".revised"));
    let is_revised = events.iter().any(|(kind, _)| kind.ends_with(".revised"));
    let latest = of.iter().rev().take(if is_revised { 2 } else { 1 });
    let member = |target: &Value, name: &str| target[name].as_str().map(str::to_owned);
    latest
        .map(|(_, payload)| &payload["target"])
        .map(|target| (member(target, "kind"), member(target, "id")))
        .collect()
}

/// Queues the items templates with these targets can name, for their names to be put together anew, which the worker
/// does some minutes later: `enqueueDisplayTemplateTargetRecomputeWork`.
async fn name_again(db: &mut Session, targets: &[Target]) -> Result<(), Failed> {
    let items = match blueprints(targets) {
        Some(of) => {
            let binds = [(&of as _, Type::TEXT_ARRAY)];
            db.query(ITEMS_OF_BLUEPRINTS_SQL, &binds).await?
        }
        None => db.query(ALL_ITEMS_SQL, &[]).await?,
    };
    let items = items.iter().map(|row| column(row, 0));
    let items: Vec<String> = items.collect::<Result<_, _>>()?;
    let sql = ENQUEUE_SQL.replace("$3, $4, $5", "NULL, NULL, NULL");
    let binds = [
        (&items as _, Type::TEXT_ARRAY),
        (&"seed-template-reconciled" as _, Type::TEXT),
    ];
    db.query(&sql, &binds).await?;
    Ok(())
}

/// The events a record still needs, which are stored at once.
fn needed(first: &'static First, history: &[Stored]) -> Result<Vec<Event>, Stop> {
    match first.one.as_str() {
        "Dimension" => left::<Dimension>(first, history),
        "Field" => left::<Field>(first, history),
        "Reference Type" => left::<Written<ReferenceType>>(first, history),
        "Reference Record" => left::<Written<ReferenceRecord>>(first, history),
        "Component" => left::<Component>(first, history),
        "Blueprint" => left::<Blueprint>(first, history),
        "Category" => left::<Written<Category>>(first, history),
        TEMPLATE => left::<Written<Template>>(first, history),
        _ => alias(first, history).map_err(Stop::from),
    }
}

fn left<R: Begun>(first: &'static First, history: &[Stored]) -> Result<Vec<Event>, Stop> {
    let snapshot = |now: &R| {
        serde_json::to_value(now).map_err(|_| Failed("a record could not be written".into()))
    };
    let mut now: Option<R> = told(None, history)?;
    let mut events: Vec<Event> = Vec::new();
    let mut is_active = false;
    if let Some(record) = &now {
        let seen = snapshot(record)?;
        let is_it = seen["id"] == *first.id
            && seen["key"] == *first.key
            && first.type_key.iter().all(|key| seen["typeKey"] == **key);
        if !is_it {
            return Err(first.told("is another record by now").into());
        }
        is_active = seen["status"] == json!(Status::Active);
        if !is_active && seen["status"] != json!(Status::Draft) {
            return Err(first.told("is no longer in use").into());
        }
        if let Some(event) = record.lacking(first, history)? {
            now = R::after(now, event.0, &event.1);
            events.push(event);
        }
    }
    for (kind, payload) in &first.events {
        let event = match &now {
            None => Some((kind.as_str(), payload.clone())),
            // One in use keeps its structure.
            Some(record) if is_active => match kind.as_str() {
                "catalog.blueprint.fields-set" => record.eased(&payload["fieldRules"]),
                _ => None,
            },
            Some(record) => missing(&snapshot(record)?, kind, payload)
                .map_err(|what| first.told(&format!("has another {what} than it begins with")))?,
        };
        if let Some(event) = event {
            now = R::after(now, event.0, &event.1);
            now.as_ref().ok_or_else(|| first.told("cannot be made"))?;
            events.push(event);
        }
    }
    Ok(events)
}

/// An event that a draft does not have yet. What a draft has instead of it is an error.
fn missing(
    now: &Value,
    kind: &'static str,
    payload: &Value,
) -> Result<Option<Event>, &'static str> {
    let list = |name: &str| now[name].as_array().map_or(&[][..], Vec::as_slice);
    let of = |rules: &str, id: &str| list(rules).iter().find(|rule| rule[id] == payload[id]);
    let (_, name) = kind.rsplit_once('.').unwrap_or_default();
    let has_it = match name {
        "created" => true,
        "option-added" => {
            let options = list("options");
            let at = |own: &str, sent: &str| {
                let mut options = options.iter();
                options.position(|option| option[own] == payload[sent])
            };
            match (at("id", "optionId"), at("code", "code")) {
                (None, None) => {
                    let mut payload = payload.clone();
                    payload["displayOrder"] = options.len().into();
                    return Ok(Some((kind, payload)));
                }
                (id, code) if id == code => true,
                _ => return Err("option"),
            }
        }
        "field-rule-added" => match of("fieldRules", "fieldId") {
            Some(rule) if rule["required"] != payload["required"] => return Err("rule of a field"),
            rule => rule.is_some(),
        },
        "dimension-rule-added" => match of("dimensionRules", "dimensionId") {
            Some(rule) if plain(rule) != plain(payload) => return Err("rule of a dimension"),
            rule => rule.is_some(),
        },
        "component-attached" => list("componentIds").contains(&payload["componentId"]),
        "fields-set" => {
            let plain = |rules: &[Value]| {
                sorted(
                    rules
                        .iter()
                        .map(|rule| json!([rule["fieldId"], rule["required"]])),
                )
            };
            plain(list("fieldRules")) == plain(items(&payload["fieldRules"]))
        }
        "dimensions-set" => {
            let plain = |rules: &[Value]| sorted(rules.iter().map(plain));
            plain(list("dimensionRules")) == plain(items(&payload["dimensionRules"]))
        }
        "product-resolution-rules-set" => {
            now["canonicalDimensionOrder"] == payload["canonicalDimensionOrder"]
        }
        _ => false,
    };
    Ok((!has_it).then(|| (kind, payload.clone())))
}

fn items(list: &Value) -> &[Value] {
    list.as_array().map_or(&[], Vec::as_slice)
}

fn sorted(items: impl Iterator<Item = Value>) -> Vec<String> {
    let mut items: Vec<String> = items.map(|item| item.to_string()).collect();
    items.sort();
    items
}

/// A rule about a Dimension in a form in which two that mean the same are the same.
fn plain(rule: &Value) -> Value {
    let options = |of: &Value, name: &str| sorted(items(&of[name]).iter().cloned());
    let clauses = items(&rule["appliesWhen"]).iter();
    let clauses = clauses.map(|when| json!([when["dimensionId"], options(when, "optionIds")]));
    json!([
        rule["dimensionId"],
        rule["required"],
        options(rule, "allowedOptionIds"),
        sorted(clauses),
    ])
}

/// Another name of a record. One that somebody decided about is proposed again only if what speaks for it changed.
fn alias(first: &'static First, history: &[Stored]) -> Result<Vec<Event>, Failed> {
    let (kind, payload) = &first.events[0];
    let mut payload = payload.clone();
    let mut proposals = history.iter().filter(|event| event.kind == *kind);
    if let Some(last) = proposals.next_back() {
        let now = &last.payload;
        if now["aliasHash"] != payload["aliasHash"] {
            return Err(Failed("is another name by now".into()));
        }
        let status = &history[history.len() - 1].payload["reviewStatus"];
        let is_same = ["confidence", "evidence", "sourceLanguageCode"];
        let is_same = is_same
            .iter()
            .all(|member| now[*member] == payload[*member])
            && now["target"]["targetId"] == payload["target"]["targetId"];
        if *status == "accepted" || *status == "auto-accepted" || is_same {
            return Ok(Vec::new());
        }
        payload["reviewStatus"] = "pending".into();
    } else if !history.is_empty() {
        return Err(Failed("was never proposed".into()));
    }
    Ok(vec![(kind, payload)])
}

/// `retireDuplicateReferenceRecord`: takes a record out of use that is the same as one of these. Its history stays,
/// and so does what refers to it.
async fn retire(
    commands: &Commands<'_>,
    db: &mut Session,
    duplicate: &Duplicate,
) -> Result<bool, Stop> {
    let stream = |id: &str| format!("catalog.reference-record-{id}");
    let own = stream(&duplicate.reference_record_id);
    let history = read_stream(db, &own, usize::MAX).await?;
    let now: Option<Written<ReferenceRecord>> = told(None, &history)?;
    let is_over = |status| matches!(status, Status::Deprecated | Status::Archived);
    let Some(now) = now.filter(|now| !is_over(now.status)) else {
        return Ok(false);
    };
    let other = stream(&duplicate.canonical_reference_record_id);
    let other = read_stream(db, &other, usize::MAX).await?;
    let other: Option<Written<ReferenceRecord>> = told(None, &other)?;
    let value = |of: &Written<ReferenceRecord>| {
        let value = of.said("attributes")?.get(&duplicate.attribute_key);
        value.cloned()
    };
    let active = |of: &Written<ReferenceRecord>| of.status == Status::Active;
    let shared = other.as_ref().filter(|other| active(other)).and_then(value);
    let is_twice = now.id == duplicate.reference_record_id
        && now.text("typeKey") == duplicate.type_key
        && active(&now)
        && shared.is_some()
        && value(&now) == shared;
    if !is_twice {
        return Err(Failed("is not the duplicate it was known as".into()).into());
    }
    let binds = [(&duplicate.reference_record_id as _, Type::TEXT)];
    let accepted: i32 = match db.query(MAPPINGS, &binds).await?.first() {
        Some(row) => column(row, 0)?,
        None => 0,
    };
    if accepted > 0 {
        return Err(Failed(format!("still has {accepted} accepted mappings")).into());
    }
    let version = history.last().map_or(0, |event| event.version);
    let stored = commands.append_on(db, &own, version, [(DEPRECATED, json!({}))]);
    stored.await?;
    Ok(true)
}

#[cfg(test)]
mod tests;
