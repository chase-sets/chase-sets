//! What a request that changed more than one context tells its caller of it, so that a later read can wait for all
//! of it: `checkoutCommitMetadataFromSources` of `route.ts`, over what each of them said.

use chase_sets_api_mounts::{Told, coerce};
use chase_sets_event_store::Stored;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::{
    collections::BTreeMap,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Receipts {
    /// Decimal text, as in what others say.
    position: Option<String>,
    events: Vec<String>,
    /// By the name of their context.
    sources: BTreeMap<String, Source>,
}

#[derive(Clone, Debug, PartialEq)]
struct Source {
    position: String,
    /// None where a write was too large to list them, which then says it of all that is added to it.
    events: Vec<String>,
}

impl Receipts {
    /// `commitMetadataFromStoredEvents`
    pub fn of_stored(stored: &[Stored]) -> Self {
        let Some(last) = stored.iter().map(|event| event.position).max() else {
            return Self::default();
        };
        let events: Vec<String> = stored.iter().map(|event| event.id.clone()).collect();
        let position = last.to_string();
        let source = Source {
            position: position.clone(),
            events: events.clone(),
        };
        Self {
            position: Some(position),
            events,
            sources: BTreeMap::from([(crate::NAME.to_owned(), source)]),
        }
    }

    /// Of positions that were kept, each with its context and its events.
    pub fn of_kept(positions: &[Value]) -> Self {
        let mut kept = Self::default();
        for (name, source) in positions.iter().filter_map(source) {
            kept.put(name, source);
        }
        kept
    }

    /// What another route stored: as the headers of its answer say, or its body where it stored nothing now and
    /// tells of what it stored before.
    pub fn heard(told: &Told) -> Self {
        let headers = told.commits.headers();
        let header = |name: &str| {
            let mut headers = headers.iter();
            headers
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value)
        };
        let Some(position) = header("chase-sets-commit-position") else {
            return Self::told(&told.body);
        };
        let sources = header("chase-sets-commit-receipt")
            .and_then(|receipt| coerce::decode_uri_component(receipt))
            .and_then(|receipt| coerce::parse(receipt.as_bytes()));
        let mut heard = Self::of_kept(
            sources
                .as_ref()
                .and_then(Value::as_array)
                .map_or(&[], Vec::as_slice),
        );
        heard.position = Some(position.clone());
        if let Some(events) = header("chase-sets-commit-event-ids") {
            heard.name(events.split(',').map(str::to_owned));
        }
        heard
    }

    fn told(body: &Value) -> Self {
        let positions = body["commitPositions"].as_array();
        let mut told = Self::of_kept(positions.map_or(&[], Vec::as_slice));
        let position = body["commitPosition"].as_str();
        told.position = position
            .filter(|position| is_position(position))
            .map(str::to_owned);
        let events = body["commitEventIds"].as_array().into_iter().flatten();
        told.name(events.filter_map(Value::as_str).map(str::to_owned));
        told
    }

    /// Only what one context stored, with its events named and no position but its own.
    pub fn from(&self, context: &str) -> Self {
        let mut one = Self::default();
        if let Some(source) = self.sources.get(context) {
            one.name(source.events.iter().cloned());
            one.sources.insert(context.to_owned(), source.clone());
        }
        one
    }

    /// Whether it says where anything was stored.
    pub fn is_empty(&self) -> bool {
        self.position.is_none() && self.sources.is_empty()
    }

    pub fn add(&mut self, other: &Self) {
        self.position = highest(self.position.take(), other.position.clone());
        self.name(other.events.iter().cloned());
        self.add_sources(other);
    }

    /// Only where each context stored something, which names no event besides.
    pub fn add_sources(&mut self, other: &Self) {
        for (name, source) in &other.sources {
            self.put(name.clone(), source.clone());
        }
    }

    fn put(&mut self, name: String, source: Source) {
        let Some(known) = self.sources.get_mut(&name) else {
            self.sources.insert(name, source);
            return;
        };
        if is_past(&source.position, &known.position) {
            known.position = source.position;
        }
        if known.events.is_empty() || source.events.is_empty() {
            known.events.clear();
        } else {
            add_new(&mut known.events, source.events);
        }
    }

    fn name(&mut self, events: impl IntoIterator<Item = String>) {
        add_new(&mut self.events, events);
    }

    /// As a list, each with its context: `SourceCommitPosition`.
    pub fn positions(&self) -> Vec<Value> {
        let sources = self.sources.iter().map(|(name, source)| {
            json!({
                "sourceContextName": name,
                "maxGlobalPosition": source.position,
                "eventIds": source.events,
            })
        });
        sources.collect()
    }

    /// Adds to an answer what there is to tell.
    pub fn onto(&self, mut told: Value) -> Value {
        if let Some(position) = &self.position {
            told["commitPosition"] = json!(position);
        }
        if !self.events.is_empty() {
            told["commitEventIds"] = json!(self.events);
        }
        if !self.sources.is_empty() {
            told["commitPositions"] = self.positions().into();
        }
        told
    }

    /// The header of a request that is to read after all this: `encodeFreshWriteReceipt`. None where there is
    /// nothing to wait for.
    pub fn header(&self) -> Option<String> {
        if self.is_empty() {
            return None;
        }
        let since = SystemTime::now().duration_since(UNIX_EPOCH);
        let at = since.unwrap_or_default().as_millis() as u64;
        let mut receipt = Map::from_iter([("observedAtMs".to_owned(), json!(at))]);
        if let Some(position) = &self.position {
            receipt.insert("commitPosition".into(), json!(position));
        }
        receipt.insert("sources".into(), self.positions().into());
        Some(coerce::encode_uri_component(&js::stringify(
            &receipt.into(),
        )))
    }
}

/// `isSourceCommitPosition`
fn source(told: &Value) -> Option<(String, Source)> {
    let text = |name: &str| told.get(name)?.as_str().filter(|text| !text.is_empty());
    let events = told.get("eventIds")?.as_array()?.iter();
    let events = events.map(|id| id.as_str().filter(|id| !id.is_empty()).map(str::to_owned));
    let source = Source {
        position: text("maxGlobalPosition")
            .filter(|position| is_position(position))?
            .to_owned(),
        events: events.collect::<Option<_>>()?,
    };
    Some((text("sourceContextName")?.to_owned(), source))
}

fn add_new(known: &mut Vec<String>, events: impl IntoIterator<Item = String>) {
    for event in events {
        if !known.contains(&event) {
            known.push(event);
        }
    }
}

/// `/^(0|[1-9]\d*)$/`
pub fn is_position(text: &str) -> bool {
    let is_whole = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    is_whole && (text == "0" || !text.starts_with('0'))
}

/// Two decimal texts of any length, as `BigInt` compares them.
fn is_past(one: &str, other: &str) -> bool {
    (one.len(), one) > (other.len(), other)
}

fn highest(one: Option<String>, other: Option<String>) -> Option<String> {
    match (one, other) {
        (Some(one), Some(other)) if is_past(&other, &one) => Some(other),
        (one, other) => one.or(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::Commits;
    use http::StatusCode;

    fn kept(name: &str, position: &str, events: &[&str]) -> Receipts {
        let one =
            json!({ "sourceContextName": name, "maxGlobalPosition": position, "eventIds": events });
        Receipts::of_kept(&[one])
    }

    #[test]
    fn what_several_contexts_stored_is_told_once() {
        let mut all = Receipts::default();
        assert!(all.is_empty());
        assert_eq!(all.onto(json!({})), json!({}));
        assert_eq!(all.header(), None);
        all.add(&kept("ordering", "99", &["evt_1"]));
        all.add(&kept("checkout", "7", &["evt_2"]));
        all.add(&kept("ordering", "100", &["evt_3", "evt_1"]));
        assert_eq!(
            all.onto(json!({})).to_string(),
            concat!(
                r#"{"commitPositions":[{"sourceContextName":"checkout","maxGlobalPosition":"7","eventIds":["evt_2"]},"#,
                r#"{"sourceContextName":"ordering","maxGlobalPosition":"100","eventIds":["evt_1","evt_3"]}]}"#
            )
        );
        // One that could not list its events leaves only the position to wait for.
        all.add(&kept("ordering", "8", &[]));
        all.add(&kept("ordering", "101", &["evt_4"]));
        assert_eq!(all.positions()[1]["eventIds"], json!([]));
        assert_eq!(all.positions()[1]["maxGlobalPosition"], "101");
    }

    #[test]
    fn a_route_is_heard_by_its_headers_and_else_by_its_body() {
        let commits = Commits::default();
        commits.record_ids(
            "ordering",
            [("evt_1".to_owned(), 9), ("evt_2".to_owned(), 12)],
        );
        let before = json!({
            "commitPosition": "4", "commitEventIds": ["evt_0"],
            "commitPositions": [{ "sourceContextName": "ordering", "maxGlobalPosition": "4", "eventIds": ["evt_0"] }],
        });
        let mut told = Told {
            status: StatusCode::CREATED,
            body: before.clone(),
            commits,
        };
        let heard = Receipts::heard(&told).onto(json!({}));
        assert_eq!(
            (&heard["commitPosition"], &heard["commitEventIds"]),
            (&json!("12"), &json!(["evt_1", "evt_2"]))
        );
        assert_eq!(heard["commitPositions"][0]["maxGlobalPosition"], "12");
        told.commits = Commits::default();
        assert_eq!(Receipts::heard(&told).onto(json!({})), before);
        told.body = json!({ "commitPositions": "x", "commitPosition": 4 });
        assert!(Receipts::heard(&told).is_empty());
    }

    #[test]
    fn a_read_can_wait_for_one_context_alone() {
        let mut all = kept("ordering", "100", &["evt_1"]);
        all.position = Some("120".into());
        all.add(&kept("checkout", "120", &["evt_2"]));
        let one = all.from("ordering");
        assert_eq!(one.onto(json!({}))["commitEventIds"], json!(["evt_1"]));
        assert_eq!(one.positions().len(), 1);
        assert!(all.from("payments").is_empty());
        let header = coerce::decode_uri_component(&one.header().unwrap()).unwrap();
        let header = coerce::parse(header.as_bytes()).unwrap();
        assert_eq!(header["sources"], json!(one.positions()));
        assert!(header.get("commitPosition").is_none() && header["observedAtMs"].is_u64());
    }

    #[test]
    fn positions_of_any_length_are_compared_as_numbers() {
        assert!(is_past("10", "9") && !is_past("9", "10") && !is_past("9", "9"));
        assert!(
            is_position("0")
                && is_position("10")
                && !is_position("01")
                && !is_position("")
                && !is_position("-1")
        );
    }
}
