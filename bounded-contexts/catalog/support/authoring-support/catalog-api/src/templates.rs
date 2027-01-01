//! Display templates: how the title and the subtitle of an item are put together from what is known
//! about it. `features/display-templates`.

use crate::{
    Refused, Stop,
    authored::{Command, Events, Kind, Written, events, paths},
    command::{Commands, Event, Status},
    first_records::{Begun, First},
    must, order, sent,
    table::{Row, Table},
    text,
};
use chase_sets_api_mounts::{
    Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Stored};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

paths!("/api/catalog/display-templates");
pub const NOT_FOUND: &str = "Display Template not found.";

pub static TABLE: Table = Table {
    name: "catalog_display_templates",
    detail: None,
    id: "display_template_id",
    plural: "Display Templates",
    begin: ("publish", "published"),
    drafts_end: false,
    order: "target_kind ASC, priority DESC, name ASC",
    searched: &["name", "key", "title_template", "subtitle_template"],
    equal: &[("target_kind", "targetKind")],
    flags: &[],
    more: |_, _| {},
};

/// What a template can be for. Each but the first names one.
const TARGETS: [&str; 5] = [
    "global",
    "blueprint",
    "category",
    "reference-record",
    "catalog-item",
];

#[derive(Clone, Debug)]
struct Target {
    kind: String,
    id: Option<String>,
}

impl Target {
    fn sent(body: &Value) -> Result<Self, Refused> {
        let given = body.get("target").filter(|given| given.is_object());
        let given = given.ok_or_else(|| Refused("Display Template target is required.".into()))?;
        let kind = sent::given(given, "kind").map_or(Some("global".into()), coerce::string);
        Ok(Self {
            // What cannot be written as text is no kind either.
            kind: kind.unwrap_or_default(),
            id: given.get("id").and_then(Value::as_str).map(str::to_owned),
        })
    }

    fn payload(&self) -> Result<Value, Refused> {
        let is_one = TARGETS.contains(&self.kind.as_str());
        must(is_one, "Display Template target kind is invalid.")?;
        if self.kind == "global" {
            return Ok(json!({ "kind": "global" }));
        }
        let id = js::trim(self.id.as_deref().unwrap_or_default());
        must(
            !id.is_empty(),
            "Scoped Display Templates require a target ID.",
        )?;
        Ok(json!({ "kind": self.kind, "id": id }))
    }
}

#[derive(Clone, Debug)]
pub struct Template {
    key: String,
    name: Value,
    description: Value,
    target: Target,
    priority: i32,
    title: String,
    subtitle: Option<String>,
}

impl Kind for Template {
    const ALL: &'static str = ALL;
    const EVENTS: Events = events!("catalog.display-template");
    const ID: (&'static str, &'static str) = ("dtp", "displayTemplateId");
    const ONE: &'static str = "Display Template";
    const MANY: &'static str = "Display Templates";
    const MEMBERS: &'static [&'static str] = &[
        "id",
        "key",
        "name",
        "description",
        "target",
        "priority",
        "titleTemplate",
        "subtitleTemplate",
        "requiredFieldKeys",
        "status",
    ];

    fn sent(body: &Value) -> Result<Self, Refused> {
        let subtitle = body.get("subtitleTemplate").and_then(Value::as_str);
        Ok(Self {
            name: text::localized(body.get("name"))?,
            description: text::localized(body.get("description"))?,
            target: Target::sent(body)?,
            key: sent::text_or_none(body, "key")?,
            priority: priority(body)?,
            title: sent::text_or_none(body, "titleTemplate")?,
            subtitle: subtitle.map(str::to_owned),
        })
    }

    /// `normalizeConfiguration`
    fn payload(self, _: Option<&Written<Self>>) -> Result<Value, Refused> {
        let title = js::trim(&self.title);
        must(
            !title.is_empty(),
            "Display Templates require a title template.",
        )?;
        let subtitle = self.subtitle.as_deref().map(js::trim);
        let subtitle = subtitle.filter(|subtitle| !subtitle.is_empty());
        Ok(json!({
            "key": key(&self.key)?,
            "name": text::with_english(self.name)?,
            "description": self.description,
            "target": self.target.payload()?,
            "priority": self.priority,
            "titleTemplate": title,
            "subtitleTemplate": subtitle,
            "requiredFieldKeys": required(title, subtitle.unwrap_or_default())?,
        }))
    }

    /// A template that is in use, or is to be, uses only what there is.
    async fn check(
        commands: &Commands<'_>,
        _id: &str,
        now: Option<&Written<Self>>,
        command: &Command<Self>,
    ) -> Result<(), Stop> {
        let stored = |member| now.map_or("", |now| now.text(member));
        let is_used = now.is_some_and(|now| now.status == Status::Active);
        let (title, subtitle) = match command {
            Command::Publish => (stored("titleTemplate"), stored("subtitleTemplate")),
            Command::Revise(about) if is_used => (
                about.title.as_str(),
                about.subtitle.as_deref().unwrap_or_default(),
            ),
            _ => return Ok(()),
        };
        let used = Used::by(title, subtitle)?;
        let found = Found::of(commands.db, &used).await?;
        Ok(used.is_there(&found)?)
    }
}

impl Begun for Written<Template> {
    /// Any other than the code's becomes the code's again: `seedDefinitionMatches`.
    fn lacking(&self, first: &First, _: &[Stored]) -> Result<Option<Event>, Refused> {
        let decides = [
            "target",
            "priority",
            "titleTemplate",
            "subtitleTemplate",
            "requiredFieldKeys",
        ];
        let is_same = |member: &&str| self.said(member) == Some(first.said(member));
        if decides.iter().all(is_same) {
            return Ok(None);
        }
        let about = json!({
            "key": first.key,
            "name": first.said("name"),
            "description": first.said("description"),
            "target": first.said("target"),
            "priority": first.said("priority"),
            "titleTemplate": first.said("titleTemplate"),
            "subtitleTemplate": first.said("subtitleTemplate"),
        });
        let revise = Command::Revise(Template::sent(&about)?);
        revise.decide(Some(self)).map(Some)
    }
}

/// `Number(body.priority ?? 0)` without its fraction. The read model keeps 32 bits of it.
fn priority(body: &Value) -> Result<i32, Refused> {
    let number = sent::given(body, "priority").map_or(Some(0.0), coerce::number);
    let number = number.ok_or_else(|| Refused("priority must be a number.".into()))?;
    let whole = if number.is_finite() {
        number.trunc()
    } else {
        0.0
    };
    let is_kept = (f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&whole);
    must(is_kept, "priority is out of range.")?;
    Ok(whole as i32)
}

/// `normalizeKey`
fn key(written: &str) -> Result<String, Refused> {
    text::key(written, "Display Template keys are required.")
}

/// `displayTemplateTokens`: what is between two braces and has none in it.
fn tokens(template: &str) -> Vec<&str> {
    let (mut tokens, mut start) = (Vec::new(), None);
    for (at, letter) in template.char_indices() {
        match letter {
            '{' => start = Some(at + 1),
            '}' => tokens.extend(start.take().map(|start| js::trim(&template[start..at]))),
            _ => {}
        }
    }
    tokens.retain(|token| !token.is_empty());
    tokens
}

/// `removeOptionalSegments`: what is left without each pair of brackets and what is in it.
fn lasting(template: &str) -> String {
    let (mut left, mut open) = (String::with_capacity(template.len()), Vec::new());
    for letter in template.chars() {
        if letter == ']'
            && let Some(start) = open.pop()
        {
            left.truncate(start);
            continue;
        }
        if letter == '[' {
            open.push(left.len());
        }
        left.push(letter);
    }
    left
}

/// `deriveRequiredFieldKeys`: what a template cannot do without.
fn required(title: &str, subtitle: &str) -> Result<Vec<String>, Refused> {
    let mut keys = Vec::new();
    for template in [title, subtitle].map(lasting) {
        for token in tokens(&template) {
            let mut parts = token.split('.');
            if let (Some("field" | "reference"), Some(name)) = (parts.next(), parts.next())
                && !name.is_empty()
            {
                keys.push(key(name)?);
            }
        }
    }
    Ok(order::sorted_unique(keys))
}

fn refused<T>(told: String) -> Result<T, Refused> {
    Err(Refused(told))
}

fn invalid<T>(token: &str) -> Result<T, Refused> {
    refused(format!("Display Template token {{{token}}} is invalid."))
}

/// What a template takes from elsewhere. `validatePublishedDisplayTemplate`.
#[derive(Debug, Default)]
struct Used<'a> {
    tokens: Vec<&'a str>,
    fields: Vec<&'a str>,
    types: Vec<&'a str>,
    relationships: Vec<&'a str>,
}

/// What there is of it.
#[derive(Debug)]
struct Found {
    fields: Vec<Row>,
    types: Vec<Row>,
    relationships: Vec<Row>,
}

impl<'a> Used<'a> {
    fn by(title: &'a str, subtitle: &'a str) -> Result<Self, Refused> {
        must(
            !js::trim(&lasting(title)).is_empty(),
            "Display Template title renders empty when optional segments are dropped.",
        )?;
        let mut used = Self {
            tokens: [tokens(title), tokens(subtitle)].concat(),
            ..Self::default()
        };
        for &token in &used.tokens {
            let parts: Vec<&str> = token.split('.').collect();
            match parts[..] {
                ["field", name] if !name.is_empty() => used.fields.push(name),
                ["item", "title" | "subtitle"] => {}
                ["reference", name, ..] if !name.is_empty() => {
                    used.types.push(name);
                    if let ["relationship", kind, ..] = parts[2..]
                        && !kind.is_empty()
                    {
                        used.relationships.push(kind);
                    }
                }
                _ => return invalid(token),
            }
        }
        Ok(used)
    }

    fn is_there(&self, found: &Found) -> Result<(), Refused> {
        for name in &self.fields {
            if named(&found.fields, "key", name).is_none() {
                return refused(format!(
                    "Display Template token {{field.{name}}} references an unknown or inactive field."
                ));
            }
        }
        for token in &self.tokens {
            let parts: Vec<&str> = token.split('.').collect();
            let ["reference", name, ..] = parts[..] else {
                continue;
            };
            let Some(of) = named(&found.types, "key", name) else {
                return refused(format!(
                    "Display Template token {{{token}}} references an unknown or inactive reference type."
                ));
            };
            match parts[2..] {
                [] | ["name" | "key"] | ["relationship", _, ..] => {}
                ["attributes", _, ..] => {
                    let attribute = parts[3..].join(".");
                    let keys = of.get("attribute_keys").and_then(Value::as_array);
                    let mut keys = keys.into_iter().flatten();
                    if !keys.any(|key| key.as_str() == Some(&attribute)) {
                        return refused(format!(
                            "Display Template token {{{token}}} references undeclared attribute '{attribute}'."
                        ));
                    }
                }
                _ => return invalid(token),
            }
        }
        for kind in &self.relationships {
            if named(&found.relationships, "relationship_type", kind).is_none() {
                return refused(format!(
                    "Display Template token relationship '{kind}' is unknown or inactive."
                ));
            }
        }
        Ok(())
    }
}

fn named<'a>(rows: &'a [Row], column: &str, name: &str) -> Option<&'a Row> {
    let mut rows = rows.iter();
    rows.find(|row| row.get(column).and_then(Value::as_str) == Some(name))
}

const FIELDS: &str =
    "SELECT key FROM catalog_fields WHERE status = 'active' AND key = ANY($1::text[])";
const TYPES: &str = "SELECT key, attribute_keys FROM catalog_reference_types
  WHERE status = 'active' AND key = ANY($1::text[])";
const RELATIONSHIPS: &str = "SELECT DISTINCT relationship->>'relationshipType' AS relationship_type
  FROM catalog_reference_records
  CROSS JOIN LATERAL jsonb_array_elements(relationships) AS relationship
  WHERE status = 'active' AND relationship->>'relationshipType' = ANY($1::text[])";

impl Found {
    async fn of(db: &Pool, used: &Used<'_>) -> Result<Self, Failed> {
        Ok(Self {
            fields: active(db, FIELDS, &used.fields).await?,
            types: active(db, TYPES, &used.types).await?,
            relationships: active(db, RELATIONSHIPS, &used.relationships).await?,
        })
    }
}

async fn active(db: &Pool, sql: &str, names: &[&str]) -> Result<Vec<Row>, Failed> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    rows::all(db, sql, &[Bind::Texts(names)]).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        authored::tests::{Life, lives},
        command::Record,
    };

    fn about() -> Value {
        json!({
            "key": " Card ", "name": "Card", "target": { "kind": "blueprint", "id": " bpt_1 " },
            "priority": 2.9, "titleTemplate": " {item.title} {field. Number }[ {field.hp}] ",
            "subtitleTemplate": "{reference.Set.name} {field.number}",
        })
    }

    fn sent(name: &str, value: Value) -> Result<Template, Refused> {
        let mut about = about();
        about[name] = value;
        Template::sent(&about)
    }

    fn written(name: &str, value: Value) -> Result<Value, String> {
        let about = sent(name, value).map_err(|refused| refused.0)?;
        Life(None).does(Command::Create("dtp_1".into(), about))
    }

    #[test]
    fn a_template_goes_through_its_statuses_in_order() {
        lives(Template::sent(&about()).unwrap());
    }

    #[test]
    fn a_template_is_written_with_what_it_cannot_do_without() {
        let mut life = Life(None);
        let about = Template::sent(&about()).unwrap();
        life.does(Command::Create("dtp_1".into(), about)).unwrap();
        assert_eq!(
            life.told(),
            r#"{"id":"dtp_1","key":"card","name":{"defaultLocale":"en","values":{"en":"Card"}},"description":{"defaultLocale":"en","values":{}},"target":{"kind":"blueprint","id":"bpt_1"},"priority":2,"titleTemplate":"{item.title} {field. Number }[ {field.hp}]","subtitleTemplate":"{reference.Set.name} {field.number}","requiredFieldKeys":["number","set"],"status":"draft"}"#
        );
    }

    #[test]
    fn what_an_older_event_does_not_say_is_left_out() {
        let event = json!({ "displayTemplateId": "dtp_1", "key": "a", "status": "x" });
        let old = Written::<Template>::after(None, "catalog.display-template.created", &event);
        let told = serde_json::to_string(&old).unwrap();
        assert_eq!(told, r#"{"id":"dtp_1","key":"a","status":"draft"}"#);
    }

    #[test]
    fn what_a_template_is_sent_with_is_checked() {
        let told = |name, value| written(name, value).unwrap_err();
        for none in [json!(null), json!("global"), json!([])] {
            assert_eq!(told("target", none), "Display Template target is required.");
        }
        for none in ["Global", "", "item"] {
            let refused = told("target", json!({ "kind": none }));
            assert_eq!(refused, "Display Template target kind is invalid.");
        }
        for id in [json!(null), json!(" "), json!(7)] {
            let refused = told("target", json!({ "kind": "category", "id": id }));
            assert_eq!(refused, "Scoped Display Templates require a target ID.");
        }
        for none in [json!(null), json!(" \n")] {
            let refused = told("titleTemplate", none);
            assert_eq!(refused, "Display Templates require a title template.");
        }
        let keyless = "Display Template keys are required.";
        assert_eq!(told("key", json!(" ")), keyless);
        assert_eq!(told("titleTemplate", json!("a {field. .b}")), keyless);
        let refused = told("titleTemplate", json!(1));
        assert_eq!(refused, "titleTemplate must be text.");
        for global in [
            json!({}),
            json!({ "kind": null, "id": "x" }),
            json!({ "kind": ["global"] }),
        ] {
            let written = written("target", global).unwrap();
            assert_eq!(written["target"], json!({ "kind": "global" }));
        }
        for none in [json!(null), json!(" "), json!(7)] {
            let written = written("subtitleTemplate", none).unwrap();
            assert_eq!(written["subtitleTemplate"], Value::Null);
        }
    }

    #[test]
    fn a_priority_is_a_whole_number_of_32_bits() {
        for (given, kept) in [
            (json!(null), 0),
            (json!("7.9"), 7),
            (json!(-0.5), 0),
            (json!("first"), 0),
            (json!("Infinity"), 0),
            (json!(true), 1),
            (json!(-2_147_483_648.9), i32::MIN),
        ] {
            let sent = sent("priority", given.clone()).unwrap();
            assert_eq!(sent.priority, kept, "{given}");
        }
        let told = |given| sent("priority", given).unwrap_err().0;
        assert_eq!(told(json!(2_147_483_648_i64)), "priority is out of range.");
        for none in [json!({ "toString": 1 }), json!([{ "toString": 1 }])] {
            assert_eq!(told(none), "priority must be a number.");
        }
    }

    #[test]
    fn a_token_is_between_braces_and_a_pair_of_brackets_takes_what_is_in_it_along() {
        assert_eq!(tokens("{a}{}{ }{b{ c }d} {e"), ["a", "c"]);
        for (template, left) in [
            ("a[b[c]d]e", "ae"),
            ("a]b[c", "a]b[c"),
            ("[[a]", "["),
            ("a[b]]", "a]"),
            ("[a[]", "[a"),
            ("\u{e9}[\u{e9}]\u{e9}", "\u{e9}\u{e9}"),
        ] {
            assert_eq!(lasting(template), left);
        }
    }

    /// What is told of a title when there is one Field, one type and one relationship.
    fn told(title: &str) -> Result<(), String> {
        let rows = |rows: Value| serde_json::from_value(rows).unwrap();
        let found = Found {
            fields: rows(json!([{ "key": "hp" }])),
            types: rows(json!([{ "key": "set", "attribute_keys": ["code", "a.b", 1] }])),
            relationships: rows(json!([{ "relationship_type": "part-of" }])),
        };
        let used = Used::by(title, "").and_then(|used| used.is_there(&found));
        used.map_err(|refused| refused.0)
    }

    #[test]
    fn a_template_in_use_uses_what_there_is() {
        for title in [
            "a",
            "{field.hp}{item.title}{item.subtitle}",
            "{reference.set}{reference.set.key}{reference.set.name}",
            "{reference.set.attributes.code}{reference.set.attributes.a.b}",
            "{reference.set.relationship.part-of}{reference.set.relationship.part-of.name}",
            "{reference.set.relationship.}",
        ] {
            assert_eq!(told(title), Ok(()), "{title}");
        }
    }

    /// The seed command publishes them without asking the read models, which can be behind.
    #[test]
    fn the_first_templates_use_only_what_is_made_with_them() {
        let first: Vec<Value> = serde_json::from_str(include_str!("first/records.json")).unwrap();
        let said = |one: &str| -> Vec<Value> {
            let of = first.iter().filter(|record| record["one"] == one);
            of.map(|record| record["events"][0][1].clone()).collect()
        };
        let found = Found {
            fields: said("Field")
                .iter()
                .map(|field| Row::from_iter([("key".into(), field["key"].clone())]))
                .collect(),
            types: said("Reference Type")
                .iter()
                .map(|of| {
                    let keys = ("attribute_keys".into(), of["attributeKeys"].clone());
                    Row::from_iter([("key".into(), of["key"].clone()), keys])
                })
                .collect(),
            relationships: Vec::new(),
        };
        let mut count = 0;
        for template in said("Display Template") {
            let text = |member: &str| template[member].as_str().unwrap();
            let used = Used::by(text("titleTemplate"), text("subtitleTemplate")).unwrap();
            used.is_there(&found).map_err(|told| told.0).unwrap();
            count += 1;
        }
        assert!(count > 5);
    }

    #[test]
    fn a_template_in_use_uses_nothing_else() {
        for title in ["", "[a]", " [{field.hp}] "] {
            let empty = "Display Template title renders empty when optional segments are dropped.";
            assert_eq!(told(title), Err(empty.into()));
        }
        for token in [
            "field",
            "field.",
            "field.a.b",
            "Field.hp",
            "item.name",
            "item.title.a",
            "reference",
            "reference.",
            "reference.set.",
            "reference.set.code",
            "reference.set.name.a",
            "reference.set.attributes",
            "reference.set.relationship",
        ] {
            let refused = format!("Display Template token {{{token}}} is invalid.");
            assert_eq!(told(&format!("{{{token}}}")), Err(refused));
        }
        for (token, why) in [
            ("field.HP", "references an unknown or inactive field."),
            (
                "reference.Set.no",
                "references an unknown or inactive reference type.",
            ),
            (
                "reference.set.attributes.a",
                "references undeclared attribute 'a'.",
            ),
        ] {
            let refused = format!("Display Template token {{{token}}} {why}");
            assert_eq!(told(&format!("{{{token}}}")), Err(refused));
        }
        let kind = "Display Template token relationship 'none' is unknown or inactive.";
        let refused = told("{reference.set.relationship.none}");
        assert_eq!(refused, Err(kind.into()));
        // What is no token is told before what there is not.
        let refused = told("{field.none}{x}");
        assert_eq!(
            refused,
            Err("Display Template token {x} is invalid.".into())
        );
        // So is what is only in an optional part, or in the subtitle.
        assert!(told("a[{field.none}]").is_err());
        assert!(Used::by("a", "{x}").is_err());
    }
}
