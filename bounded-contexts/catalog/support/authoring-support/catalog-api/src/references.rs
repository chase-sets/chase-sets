//! Reference types, and the reference records that are of one: a set, a series, an artist.
//! `features/reference-data`.

use crate::{
    Refused,
    authored::{Command, Events, Kind, Written, events, paths},
    command::Event,
    dates,
    first_records::{Begun, First},
    must, order, sent,
    table::{Table, escaped},
    text,
};
use chase_sets_catalog_set_keys::claimed;
use chase_sets_event_store::Stored;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

pub mod types {
    use super::*;

    paths!("/api/catalog/reference-types");
    pub const PREVIEW: &str = "/api/catalog/reference-types/bulk-lifecycle/preview";
    pub const CONFIRM: &str = "/api/catalog/reference-types/bulk-lifecycle/confirm";
    pub const NOT_FOUND: &str = "Reference type not found.";

    pub static TABLE: Table = Table {
        name: "catalog_reference_types",
        detail: None,
        id: "reference_type_id",
        plural: "Reference Types",
        begin: ("publish", "published"),
        drafts_end: false,
        order: "name ASC",
        searched: &["key", "name"],
        equal: &[],
        flags: &[],
        more: |filter, asked| {
            if let Some(key) = asked("attributeKey") {
                filter.holding("attribute_keys", &json!([key]));
            }
        },
    };
}

pub mod records {
    use super::*;

    paths!("/api/catalog/reference-records");
    pub const PREVIEW: &str = "/api/catalog/reference-records/bulk-lifecycle/preview";
    pub const CONFIRM: &str = "/api/catalog/reference-records/bulk-lifecycle/confirm";
    pub const NOT_FOUND: &str = "Reference record not found.";

    pub static TABLE: Table = Table {
        name: "catalog_reference_records",
        detail: None,
        id: "reference_record_id",
        plural: "Reference Records",
        begin: ("publish", "published"),
        drafts_end: false,
        order: "name ASC",
        searched: &["key", "name"],
        equal: &[("type_key", "typeKey")],
        flags: &[],
        more: |filter, asked| {
            if let Some(kind) = asked("relationshipType") {
                filter.holding("relationships", &json!([{ "relationshipType": kind }]));
            }
            if let Some(to) = asked("relatedReferenceId") {
                filter.holding("relationships", &json!([{ "referenceId": to }]));
            }
            if let Some(key) = asked("attributeKey") {
                filter.with(key, |at| format!("attributes ? ${at}"));
                if let Some(value) = asked("attributeValue") {
                    filter.with(escaped(&value), |at| {
                        format!(r"attributes->>${} ILIKE ${at} ESCAPE '\'", at - 1)
                    });
                }
            }
        },
    };
}

/// `normalizeKey`
fn key(written: &str) -> Result<String, Refused> {
    text::key(written, "Reference keys are required.")
}

/// A type names the attributes its records may have.
#[derive(Clone, Debug)]
pub struct ReferenceType {
    key: String,
    name: Value,
    description: Value,
    attribute_keys: Vec<String>,
}

impl Kind for ReferenceType {
    const ALL: &'static str = types::ALL;
    const EVENTS: Events = events!("catalog.reference-type");
    const ID: (&'static str, &'static str) = ("rft", "referenceTypeId");
    const ONE: &'static str = "Reference type";
    const MANY: &'static str = "reference types";
    const MEMBERS: &'static [&'static str] = &[
        "id",
        "key",
        "name",
        "description",
        "status",
        "attributeKeys",
    ];

    fn sent(body: &Value) -> Result<Self, Refused> {
        let name = text::localized(body.get("name"))?;
        let description = text::localized(body.get("description"))?;
        let keys = items(body, "attributeKeys").iter().map(|key| {
            let key = key.as_str().map(str::to_owned);
            key.ok_or_else(|| Refused("attributeKeys must be texts.".into()))
        });
        Ok(Self {
            key: sent::text_or_none(body, "key")?,
            name,
            description,
            attribute_keys: keys.collect::<Result<_, _>>()?,
        })
    }

    fn payload(self, _: Option<&Written<Self>>) -> Result<Value, Refused> {
        let written = key(&self.key)?;
        let name = text::with_english(self.name)?;
        let keys = self.attribute_keys.iter().map(|written| key(written));
        Ok(json!({
            "key": written,
            "name": name,
            "description": self.description,
            "attributeKeys": order::sorted_unique(keys.collect::<Result<_, _>>()?),
        }))
    }
}

/// The event that creates the reference type `id` as a body describes it.
pub fn type_created(id: &str, body: &Value) -> Result<Event, Refused> {
    created::<ReferenceType>(id, body)
}

/// The event that creates the reference record `id` as a body describes it.
pub fn record_created(id: &str, body: &Value) -> Result<Event, Refused> {
    created::<ReferenceRecord>(id, body)
}

fn created<K: Kind>(id: &str, body: &Value) -> Result<Event, Refused> {
    Command::Create(id.to_owned(), K::sent(body)?).decide(None)
}

impl Begun for Written<ReferenceType> {
    /// `reconcileReferenceType`: the attributes its records may have by now.
    fn lacking(&self, first: &First, _: &[Stored]) -> Result<Option<Event>, Refused> {
        let texts = |list: Option<&Value>| {
            let list = list.and_then(Value::as_array).into_iter().flatten();
            let texts = list.filter_map(Value::as_str).map(str::to_owned);
            texts.collect::<Vec<_>>()
        };
        let mut keys = texts(self.said("attributeKeys"));
        let count = keys.len();
        for key in texts(Some(first.said("attributeKeys"))) {
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
        if keys.len() == count {
            return Ok(None);
        }
        let about = ReferenceType::sent(&json!({
            "key": first.key,
            "name": self.said("name"),
            "description": self.said("description"),
            "attributeKeys": keys,
        }))?;
        Command::Revise(about).decide(Some(self)).map(Some)
    }
}

impl Begun for Written<ReferenceRecord> {
    /// `reconcileExistingReferenceRecord`: the attributes it lacks, and those that still are as an earlier release
    /// wrote them. Any other value stays.
    fn lacking(&self, first: &First, _: &[Stored]) -> Result<Option<Event>, Refused> {
        let kept = self.said("attributes").and_then(Value::as_object);
        let mut kept = kept.cloned().unwrap_or_default();
        let before = kept.clone();
        for (name, value) in first.said("attributes").as_object().into_iter().flatten() {
            let now = before.get(name);
            if now.is_none() || now == first.superseded.get(name) {
                kept.insert(name.clone(), value.clone());
            }
        }
        if kept == before {
            return Ok(None);
        }
        let about = ReferenceRecord::sent(&json!({
            "typeKey": first.said("typeKey"),
            "key": first.key,
            "name": self.said("name"),
            "description": self.said("description"),
            "attributes": kept,
            "relationships": self.said("relationships"),
        }))?;
        Command::Revise(about).decide(Some(self)).map(Some)
    }
}

/// How one record relates to another.
#[derive(Clone, Debug)]
struct Relationship {
    kind: String,
    to: String,
}

#[derive(Clone, Debug)]
pub struct ReferenceRecord {
    type_key: String,
    key: String,
    name: Value,
    description: Value,
    attributes: Map<String, Value>,
    relationships: Vec<Relationship>,
}

impl Kind for ReferenceRecord {
    const ALL: &'static str = records::ALL;
    const EVENTS: Events = events!("catalog.reference-record");
    const ID: (&'static str, &'static str) = ("ref", "referenceRecordId");
    const ONE: &'static str = "Reference record";
    const MANY: &'static str = "reference records";
    const MEMBERS: &'static [&'static str] = &[
        "id",
        "typeKey",
        "key",
        "name",
        "description",
        "attributes",
        "relationships",
        "status",
    ];
    const BESIDE: &'static [&'static str] = &["catalog.reference-record.aliases-resolved"];

    fn sent(body: &Value) -> Result<Self, Refused> {
        let name = text::localized(body.get("name"))?;
        let description = text::localized(body.get("description"))?;
        let relationships = items(body, "relationships").iter().map(|given| {
            let member = |name| given.get(name).and_then(Value::as_str).map(str::to_owned);
            let given = member("relationshipType").zip(member("referenceId"));
            let told = "A relationship needs a relationshipType and a referenceId.";
            let (kind, to) = given.ok_or_else(|| Refused(told.into()))?;
            Ok(Relationship { kind, to })
        });
        let attributes = body.get("attributes").and_then(Value::as_object);
        Ok(Self {
            type_key: sent::text_or_none(body, "typeKey")?,
            key: sent::text_or_none(body, "key")?,
            name,
            description,
            attributes: attributes.cloned().unwrap_or_default(),
            relationships: relationships.collect::<Result<_, _>>()?,
        })
    }

    fn payload(self, _: Option<&Written<Self>>) -> Result<Value, Refused> {
        Ok(json!({
            "typeKey": key(&self.type_key)?,
            "key": key(&self.key)?,
            "name": text::with_english(self.name)?,
            "description": self.description,
            "attributes": attributes(self.attributes)?,
            "relationships": relationships(self.relationships)?,
        }))
    }

    /// `assertReleaseDateExists`: the Scope Registry keeps it as a date.
    fn holds(&self) -> Result<(), Refused> {
        let dates = self.attributes.iter().filter_map(|(name, value)| {
            let is_release = js::trim(name).to_lowercase() == "release-date";
            value.as_str().filter(|_| is_release).map(js::trim)
        });
        let told = "The release-date attribute must be a date that exists, written as YYYY-MM-DD, for example 2024-01-26.";
        for date in dates {
            must(date.is_empty() || dates::exists(date), told)?;
        }
        Ok(())
    }

    /// A set or an expansion has a page of its own, at an address made from its key.
    fn claims(command: &Command<Self>, now: Option<&Written<Self>>) -> Option<String> {
        let (about, had) = match command {
            Command::Create(_, about) => (about, None),
            Command::Revise(about) => (about, now),
            _ => return None,
        };
        let had = had.map(|had| (had.text("typeKey"), had.text("key")));
        claimed(&about.type_key, &about.key, had)
    }
}

/// A list a body has. Anything else is an empty one.
fn items<'a>(body: &'a Value, name: &str) -> &'a [Value] {
    let items = body.get(name).and_then(Value::as_array);
    items.map_or(&[], Vec::as_slice)
}

/// `normalizeAttributes`: of two keys that are written differently and mean the same, the last one
/// counts.
fn attributes(sent: Map<String, Value>) -> Result<Value, Refused> {
    let named = sent
        .into_iter()
        .map(|(name, value)| Ok((key(&name)?, value)));
    let mut kept = named.collect::<Result<Vec<_>, Refused>>()?;
    kept.sort_by(|(left, _), (right, _)| order::compare(left, right));
    let kept: Map<String, Value> = kept.into_iter().collect();
    Ok(sent::as_written(&kept.into()))
}

/// `normalizeRelationships`
fn relationships(sent: Vec<Relationship>) -> Result<Value, Refused> {
    let named = sent.into_iter().map(|given| {
        let kind = key(&given.kind)?;
        Ok(Relationship { kind, ..given })
    });
    let mut kept = named.collect::<Result<Vec<_>, Refused>>()?;
    kept.sort_by(|left, right| {
        if left.kind == right.kind {
            order::compare(&left.to, &right.to)
        } else {
            // Texts that differ can be alike to the collation, and every sort needs one order.
            order::compare(&left.kind, &right.kind).then_with(|| left.kind.cmp(&right.kind))
        }
    });
    let mut seen = HashSet::new();
    for Relationship { kind, to } in &kept {
        let is_new = seen.insert(format!("{kind}:{to}"));
        must(is_new, "Reference relationships must be unique.")?;
    }
    let written = kept
        .iter()
        .map(|Relationship { kind, to }| json!({ "relationshipType": kind, "referenceId": to }));
    Ok(written.collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        authored::tests::{Life, lives},
        command::Record,
    };

    fn a_type() -> Value {
        json!({ "key": " Set ", "name": "Set", "attributeKeys": ["code", " Released ", "released"] })
    }

    fn a_record() -> Value {
        json!({
            "typeKey": "Set", "key": "Base Set", "name": "Base Set",
            "attributes": { " Code": 1.0, "code ": "BS", "b": { "deep": [150.0, -0.0] }, "a": null },
            "relationships": [
                { "relationshipType": "part-of", "referenceId": "ref_2 " },
                { "relationshipType": "Part-Of", "referenceId": "ref_1", "other": 1 },
                { "relationshipType": "follows", "referenceId": "ref_9" },
            ],
        })
    }

    #[test]
    fn both_go_through_their_statuses_in_order() {
        lives(ReferenceType::sent(&a_type()).unwrap());
        lives(ReferenceRecord::sent(&a_record()).unwrap());
    }

    #[test]
    fn a_type_is_written_with_each_key_once() {
        let mut life = Life(None);
        let about = ReferenceType::sent(&a_type()).unwrap();
        life.does(Command::Create("rft_1".into(), about)).unwrap();
        assert_eq!(
            life.told(),
            r#"{"id":"rft_1","key":"set","name":{"defaultLocale":"en","values":{"en":"Set"}},"description":{"defaultLocale":"en","values":{}},"status":"draft","attributeKeys":["code","released"]}"#
        );
    }

    #[test]
    fn a_record_is_written_in_order() {
        let mut life = Life(None);
        let about = ReferenceRecord::sent(&a_record()).unwrap();
        life.does(Command::Create("ref_1".into(), about)).unwrap();
        assert_eq!(
            life.told(),
            r#"{"id":"ref_1","typeKey":"set","key":"base set","name":{"defaultLocale":"en","values":{"en":"Base Set"}},"description":{"defaultLocale":"en","values":{}},"attributes":{"a":null,"b":{"deep":[150,0]},"code":"BS"},"relationships":[{"relationshipType":"follows","referenceId":"ref_9"},{"relationshipType":"part-of","referenceId":"ref_1"},{"relationshipType":"part-of","referenceId":"ref_2 "}],"status":"draft"}"#
        );
    }

    fn written<K: Kind>(mut about: Value, name: &str, value: Value) -> Result<Value, String> {
        about[name] = value;
        let about = K::sent(&about).map_err(|refused| refused.0)?;
        Life(None).does(Command::Create("x_1".into(), about))
    }

    #[test]
    fn what_a_type_is_sent_with_is_checked() {
        let told = |name, value| written::<ReferenceType>(a_type(), name, value);
        let keyless = Err("Reference keys are required.".to_owned());
        for none in [json!(null), json!(" ")] {
            assert_eq!(told("key", none), keyless);
        }
        assert_eq!(told("attributeKeys", json!(["a", " "])), keyless);
        assert_eq!(told("key", json!(1)), Err("key must be text.".into()));
        let keys = Err("attributeKeys must be texts.".to_owned());
        assert_eq!(told("attributeKeys", json!(["a", 1])), keys);
        let nameless = Err("Localized text maps require an English value.".to_owned());
        assert_eq!(told("name", json!(null)), nameless);
        for none in [json!(null), json!("code"), json!({ "0": "code" })] {
            let written = told("attributeKeys", none).unwrap();
            assert_eq!(written["attributeKeys"], json!([]));
        }
    }

    #[test]
    fn what_a_record_is_sent_with_is_checked() {
        let told = |name, value| written::<ReferenceRecord>(a_record(), name, value);
        let keyless = Err("Reference keys are required.".to_owned());
        assert_eq!(told("typeKey", json!(null)), keyless);
        assert_eq!(told("attributes", json!({ " ": 1 })), keyless);
        assert_eq!(
            told("typeKey", json!([])),
            Err("typeKey must be text.".into())
        );
        for none in [json!(null), json!([1]), json!("a")] {
            let written = told("attributes", none).unwrap();
            assert_eq!(written["attributes"], json!({}));
        }
        let half = "A relationship needs a relationshipType and a referenceId.";
        for none in [
            json!(null),
            json!("part-of"),
            json!({ "relationshipType": "a" }),
            json!({ "relationshipType": "a", "referenceId": 1 }),
        ] {
            assert_eq!(told("relationships", json!([none])), Err(half.into()));
        }
        let one = |kind: &str| json!({ "relationshipType": kind, "referenceId": "ref_1" });
        let twice = json!([one("a"), one("b"), one(" A")]);
        let refused = Err("Reference relationships must be unique.".to_owned());
        assert_eq!(told("relationships", twice), refused);
        assert_eq!(told("relationships", json!([one(" ")])), keyless);
        let written = told("relationships", json!({})).unwrap();
        assert_eq!(written["relationships"], json!([]));
    }

    #[test]
    fn a_release_date_that_is_written_exists() {
        const TOLD: &str = "The release-date attribute must be a date that exists, written as YYYY-MM-DD, for example 2024-01-26.";
        let about = |attributes: Value| {
            let mut about = a_record();
            about["attributes"] = attributes;
            ReferenceRecord::sent(&about).unwrap()
        };
        let create = |attributes| Command::Create("ref_1".into(), about(attributes));
        for value in [
            json!("2024-01-26"),
            json!(" 2024-01-26\u{feff}"),
            json!("2023/08/18"),
            json!("2024-02-29T00:00:00.000Z"),
            json!(""),
            json!(" "),
            json!(null),
            json!(20240126),
            json!(["2024-02-30"]),
        ] {
            let created = Life(None).does(create(json!({ " Release-Date ": value })));
            assert_eq!(created.unwrap()["attributes"]["release-date"], value);
        }
        let mut life = Life(None);
        for date in ["2024-02-30", "2023/02/29", "2024", "2024-01", "TBA", "0"] {
            let wrong = json!({ "release-date": date });
            // Told before anything else, even that it is not there or is there already.
            let mut nameless = about(wrong.clone());
            nameless.name = json!({ "values": {} });
            for command in [
                create(wrong.clone()),
                Command::Revise(about(wrong)),
                Command::Revise(nameless),
                // Each of two that mean the same is looked at, though the last one counts.
                create(json!({ "RELEASE-DATE": date, "release-date": "2024-01-26" })),
            ] {
                assert_eq!(life.does(command), Err(TOLD.into()), "{date}");
            }
            life = Life(None);
            life.does(create(json!({ "code": date, "release-dates": date })))
                .unwrap();
        }
        life.does(Command::Publish).unwrap();
        // What a record has by now is not looked at.
        let old = json!({ "referenceRecordId": "ref_1", "attributes": { "release-date": "TBA" } });
        let mut old = Life(Written::after(None, ReferenceRecord::EVENTS.created, &old));
        old.does(Command::Publish).unwrap();
        old.does(Command::Revise(about(json!({})))).unwrap();
        assert_eq!(
            record_created("ref_1", &json!({ "attributes": { "release-date": "TBA" } })),
            Err(Refused(TOLD.into()))
        );
    }

    #[test]
    fn a_new_address_is_claimed_and_one_a_set_has_is_not() {
        let about = |kind: &str, key: &str| {
            let mut about = a_record();
            about["typeKey"] = kind.into();
            about["key"] = key.into();
            ReferenceRecord::sent(&about).unwrap()
        };
        let mut life = Life(None);
        let create = |kind, key| Command::Create("ref_1".into(), about(kind, key));
        life.does(create("Set", "Base Set")).unwrap();
        let claims = |command| ReferenceRecord::claims(&command, life.0.as_ref());
        let revise = |kind, key| Command::Revise(about(kind, key));
        assert_eq!(claims(revise("expansion", "base-set")), None);
        assert_eq!(claims(revise("set", " Jungle")), Some("jungle".into()));
        assert_eq!(claims(revise("artist", "jungle")), None);
        // One that is created again hears who has its key before it hears that it is there.
        assert_eq!(claims(create("set", "Base Set")), Some("base set".into()));
        for command in [Command::Publish, Command::Deprecate, Command::Archive] {
            assert_eq!(claims(command), None);
        }
        let new = ReferenceRecord::claims(&revise("set", "base set"), None);
        assert_eq!(new, Some("base set".into()));
    }

    #[test]
    fn kinds_that_look_alike_stay_apart_when_relationships_are_sorted() {
        let one = |kind: &str, to: &str| json!({ "relationshipType": kind, "referenceId": to });
        let (short, long) = ("part-of", "part\u{ad}-of");
        let sent = json!([one(short, "b"), one(long, "x"), one(short, "a")]);
        let written = written::<ReferenceRecord>(a_record(), "relationships", sent).unwrap();
        let sorted = json!([one(short, "a"), one(short, "b"), one(long, "x")]);
        assert_eq!(written["relationships"], sorted);
    }
}
