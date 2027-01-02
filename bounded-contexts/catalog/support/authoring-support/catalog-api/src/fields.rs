//! Fields: what is known about a Catalog item beside its name, like its set or its number.
//! `features/fields`.

use crate::{
    Refused, Stop,
    command::{Commands, Event, Record, Status, read},
    first_records::Begun,
    must, sent,
    table::Table,
    text,
};
use chase_sets_api_mounts::{Answer, Body, Params};
use http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const ALL: &str = "/api/catalog/fields";
pub const PREVIEW: &str = "/api/catalog/fields/bulk-lifecycle/preview";
pub const CONFIRM: &str = "/api/catalog/fields/bulk-lifecycle/confirm";
pub const ONE: &str = "/api/catalog/fields/{id}";
pub const ACTIVATE: &str = "/api/catalog/fields/{id}/activate";
pub const DEPRECATE: &str = "/api/catalog/fields/{id}/deprecate";
pub const ARCHIVE: &str = "/api/catalog/fields/{id}/archive";

pub static TABLE: Table = Table {
    name: "catalog_fields",
    detail: None,
    id: "field_id",
    plural: "Fields",
    begin: ("activate", "activated"),
    drafts_end: false,
    order: "key ASC",
    searched: &["key", "name"],
    equal: &[("value_type", "valueType")],
    flags: &["filterable", "searchable", "sortable"],
    more: |_, _| {},
};

pub const NOT_FOUND: &str = "Field not found.";

const CREATED: &str = "catalog.field.created";
const CONFIGURED: &str = "catalog.field.configured";
const ACTIVATED: &str = "catalog.field.activated";
const DEPRECATED: &str = "catalog.field.deprecated";
const ARCHIVED: &str = "catalog.field.archived";

/// What lists of items may do with a Field. What an event does not say, an answer does not either.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Behavior {
    #[serde(skip_serializing_if = "Option::is_none")]
    filterable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    searchable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sortable: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Field {
    id: String,
    key: String,
    name: Value,
    description: Value,
    status: Status,
    value_type: String,
    behavior: Behavior,
}

/// What a first event and a later configuration say about a Field.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Configured {
    field_id: Option<String>,
    key: String,
    name: Value,
    description: Value,
    value_type: String,
    behavior: Behavior,
}

impl Begun for Field {}

impl Record for Field {
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        if matches!(kind, CREATED | CONFIGURED) {
            let told: Configured = read(payload)?;
            let (id, status) = match (kind, now) {
                (CREATED, None) => (told.field_id?, Status::Draft),
                (CONFIGURED, Some(now)) => (now.id, now.status),
                _ => return None,
            };
            return Some(Self {
                id,
                key: told.key,
                name: told.name,
                description: told.description,
                status,
                value_type: told.value_type,
                behavior: told.behavior,
            });
        }
        let status = match kind {
            ACTIVATED => Status::Active,
            DEPRECATED => Status::Deprecated,
            ARCHIVED => Status::Archived,
            _ => return None,
        };
        Some(Self { status, ..now? })
    }
}

/// What a caller writes about a Field.
#[derive(Clone, Debug)]
struct About {
    key: String,
    name: Value,
    description: Value,
    value_type: String,
    behavior: Behavior,
}

impl About {
    fn sent(body: &Value) -> Result<Self, Refused> {
        let name = text::localized(body.get("name"))?;
        let description = text::localized(body.get("description"))?;
        let key = sent::text(body, "key")?;
        let value_type = body.get("valueType").and_then(Value::as_str);
        let value_type = value_type.ok_or_else(|| Refused("valueType must be text.".into()))?;
        let may = |name: &str| {
            let given = body.get("behavior").and_then(|behavior| behavior.get(name));
            let may = given.and_then(Value::as_bool);
            let told = || Refused(format!("behavior.{name} must be true or false."));
            may.map(Some).ok_or_else(told)
        };
        Ok(Self {
            key,
            name,
            description,
            value_type: value_type.to_owned(),
            behavior: Behavior {
                filterable: may("filterable")?,
                searchable: may("searchable")?,
                sortable: may("sortable")?,
            },
        })
    }

    fn payload(self) -> Result<Value, Refused> {
        Ok(json!({
            "key": self.key,
            "name": text::with_english(self.name)?,
            "description": self.description,
            "valueType": self.value_type,
            "behavior": self.behavior,
        }))
    }
}

#[derive(Clone, Debug)]
enum Command {
    Create(String, About),
    Configure(About),
    Activate,
    Deprecate,
    Archive,
}

impl Command {
    /// `decideField`
    fn decide(self, now: Option<&Field>) -> Result<Event, Refused> {
        if let Self::Create(id, about) = self {
            must(now.is_none(), "Field has already been created.")?;
            let mut payload = about.payload()?;
            payload["fieldId"] = id.into();
            return Ok((CREATED, payload));
        }
        let now = now.ok_or_else(|| Refused("Field must be created first.".into()))?;
        let is = |status| now.status == status;
        Ok(match self {
            Self::Create(..) => unreachable!("a Field is created above"),
            Self::Configure(about) => {
                must(
                    !is(Status::Archived),
                    "Archived fields cannot be reconfigured.",
                )?;
                (CONFIGURED, about.payload()?)
            }
            Self::Activate => {
                must(is(Status::Draft), "Only draft fields can be activated.")?;
                (ACTIVATED, json!({}))
            }
            Self::Deprecate => {
                must(is(Status::Active), "Only active fields can be deprecated.")?;
                (DEPRECATED, json!({}))
            }
            Self::Archive => {
                must(
                    is(Status::Deprecated),
                    "Only deprecated fields can be archived.",
                )?;
                (ARCHIVED, json!({}))
            }
        })
    }
}

/// Which Field a request changes, and how. None for a rule that is not about one.
async fn asked(
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<(String, Command)>, Stop> {
    let id_of = |given: Option<&str>| sent::id(given, "fld", "fieldId");
    if rule == ("POST", ALL) {
        let body = sent::json(body).await?;
        let id = id_of(body.get("fieldId").and_then(Value::as_str))?;
        let create = Command::Create(id.clone(), About::sent(&body)?);
        return Ok(Some((id, create)));
    }
    let id = id_of(Some(params.get("id")))?;
    let command = match rule {
        ("PUT", ONE) => Command::Configure(About::sent(&sent::json(body).await?)?),
        ("POST", ACTIVATE) => Command::Activate,
        ("POST", DEPRECATE) => Command::Deprecate,
        ("POST", ARCHIVE) => Command::Archive,
        _ => return Ok(None),
    };
    Ok(Some((id, command)))
}

/// Carries out the command behind a rule. None for a rule that is not about a Field.
pub async fn command(
    commands: &Commands<'_>,
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<Answer>, Stop> {
    let Some((id, command)) = asked(rule, params, body).await? else {
        return Ok(None);
    };
    let status = match command {
        Command::Create(..) => StatusCode::CREATED,
        _ => StatusCode::OK,
    };
    let stream = format!("catalog.field-{id}");
    let decide = |now: Option<&Field>| command.decide(now);
    let told = commands.carry_out(&stream, &id, decide).await?;
    Ok(Some(Answer::new(status, told)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn about() -> Value {
        json!({
            "key": " set ",
            "name": "Set",
            "valueType": "string",
            "behavior": { "filterable": true, "searchable": false, "sortable": true, "other": 1 },
        })
    }

    fn does(now: &mut Option<Field>, command: Command) -> Result<Value, String> {
        let (kind, payload) = command.decide(now.as_ref()).map_err(|refused| refused.0)?;
        *now = Field::after(now.take(), kind, &payload);
        assert!(now.is_some(), "{kind}");
        Ok(payload)
    }

    fn create() -> Command {
        Command::Create("fld_1".into(), About::sent(&about()).unwrap())
    }

    #[test]
    fn a_field_is_created_once_and_first() {
        let mut now = None;
        let refused = does(&mut now, Command::Activate).unwrap_err();
        assert_eq!(refused, "Field must be created first.");
        let created = does(&mut now, create()).unwrap();
        let text = |values: Value| json!({ "defaultLocale": "en", "values": values });
        assert_eq!(
            created,
            json!({
                "fieldId": "fld_1",
                "key": "set",
                "name": text(json!({ "en": "Set" })),
                "description": text(json!({})),
                "valueType": "string",
                "behavior": { "filterable": true, "searchable": false, "sortable": true },
            })
        );
        let answered = r#"{"id":"fld_1","key":"set","name":{"defaultLocale":"en","values":{"en":"Set"}},"description":{"defaultLocale":"en","values":{}},"status":"draft","valueType":"string","behavior":{"filterable":true,"searchable":false,"sortable":true}}"#;
        assert_eq!(serde_json::to_string(&now).unwrap(), answered);
        let again = does(&mut now, create()).unwrap_err();
        assert_eq!(again, "Field has already been created.");
    }

    #[test]
    fn a_field_goes_through_its_statuses_in_order_and_keeps_them_when_it_is_configured() {
        let mut now = None;
        does(&mut now, create()).unwrap();
        let actives = "Only active fields can be deprecated.";
        let deprecated = "Only deprecated fields can be archived.";
        assert_eq!(does(&mut now, Command::Deprecate).unwrap_err(), actives);
        assert_eq!(does(&mut now, Command::Archive).unwrap_err(), deprecated);
        assert_eq!(does(&mut now, Command::Activate).unwrap(), json!({}));
        let refused = does(&mut now, Command::Activate).unwrap_err();
        assert_eq!(refused, "Only draft fields can be activated.");
        let mut other = about();
        other["valueType"] = " Any ".into();
        let other = Command::Configure(About::sent(&other).unwrap());
        let configured = does(&mut now, other.clone()).unwrap();
        assert_eq!(configured["valueType"], " Any ");
        assert!(configured.get("fieldId").is_none());
        assert_eq!(now.as_ref().unwrap().status, Status::Active);
        does(&mut now, Command::Deprecate).unwrap();
        does(&mut now, Command::Archive).unwrap();
        let refused = does(&mut now, other).unwrap_err();
        assert_eq!(refused, "Archived fields cannot be reconfigured.");
    }

    #[test]
    fn what_a_field_is_sent_with_is_checked_in_order() {
        let told = |name: &str, value: Value| {
            let mut about = about();
            about[name] = value;
            About::sent(&about).unwrap_err().0
        };
        assert_eq!(told("key", json!(null)), "key must be text.");
        assert_eq!(told("valueType", json!(1)), "valueType must be text.");
        let first = "behavior.filterable must be true or false.";
        for none in [json!(null), json!(true), json!({ "filterable": "true" })] {
            assert_eq!(told("behavior", none), first);
        }
        let some = json!({ "filterable": true, "searchable": true, "sortable": null });
        assert_eq!(
            told("behavior", some),
            "behavior.sortable must be true or false."
        );
        let nameless = || {
            let mut about = about();
            about["name"] = " ".into();
            Command::Create("fld_1".into(), About::sent(&about).unwrap())
        };
        let refused = does(&mut None, nameless()).unwrap_err();
        assert_eq!(refused, "Localized text maps require an English value.");
    }

    #[test]
    fn an_event_that_cannot_follow_is_not_read() {
        let mut now = None;
        does(&mut now, create()).unwrap();
        assert_eq!(Field::after(now.clone(), CREATED, &json!({})), None);
        assert_eq!(Field::after(now, "catalog.field.renamed", &json!({})), None);
        for kind in [CONFIGURED, ACTIVATED] {
            assert_eq!(Field::after(None, kind, &json!({})), None);
        }
    }

    #[test]
    fn a_behavior_an_older_event_does_not_have_is_left_out() {
        let event = json!({
            "fieldId": "fld_1", "key": "a", "name": {}, "description": {}, "valueType": "string",
            "behavior": { "sortable": true },
        });
        let field = Field::after(None, CREATED, &event).unwrap();
        assert_eq!(
            serde_json::to_value(field).unwrap()["behavior"],
            json!({ "sortable": true })
        );
    }
}
