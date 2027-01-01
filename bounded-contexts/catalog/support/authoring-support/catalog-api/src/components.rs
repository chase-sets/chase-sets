//! Components: parts of a Blueprint that several of them share, with rules about Fields and
//! Dimensions. `features/components`.

use crate::{
    Refused, Stop,
    command::{Commands, Event, Record, Status, read},
    first_records::Begun,
    must, sent,
    structure::{
        About, Described, DimensionRule, FieldRule, dimension_rules, field_rules, nothing,
    },
    table::{Table, has},
};
use chase_sets_api_mounts::{Answer, Body, Params};
use http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};

pub const ALL: &str = "/api/catalog/components";
pub const PREVIEW: &str = "/api/catalog/components/bulk-lifecycle/preview";
pub const CONFIRM: &str = "/api/catalog/components/bulk-lifecycle/confirm";
pub const ONE: &str = "/api/catalog/components/{id}";
pub const FIELD_RULES: &str = "/api/catalog/components/{id}/field-rules";
pub const FIELD_RULE: &str = "/api/catalog/components/{id}/field-rules/{fieldId}";
pub const DIMENSION_RULES: &str = "/api/catalog/components/{id}/dimension-rules";
pub const DIMENSION_RULE: &str = "/api/catalog/components/{id}/dimension-rules/{dimensionId}";
pub const ACTIVATE: &str = "/api/catalog/components/{id}/activate";
pub const DEPRECATE: &str = "/api/catalog/components/{id}/deprecate";
pub const ARCHIVE: &str = "/api/catalog/components/{id}/archive";

pub static TABLE: Table = Table {
    name: "catalog_components",
    detail: Some("catalog_admin_component_detail_pages"),
    id: "component_id",
    plural: "Components",
    begin: ("activate", "activated"),
    drafts_end: false,
    order: "key ASC",
    searched: &["key", "name"],
    equal: &[],
    flags: &[],
    more: |filter, asked| {
        has(filter, asked("hasFieldRules"), "field_rules");
        has(filter, asked("hasDimensionRules"), "dimension_rules");
    },
};

pub const NOT_FOUND: &str = "Component not found.";

const CREATED: &str = "catalog.component.created";
const FIELD_RULE_ADDED: &str = "catalog.component.field-rule-added";
const FIELD_RULE_REMOVED: &str = "catalog.component.field-rule-removed";
const DIMENSION_RULE_ADDED: &str = "catalog.component.dimension-rule-added";
const DIMENSION_RULE_REMOVED: &str = "catalog.component.dimension-rule-removed";
/// All rules at once. Nothing writes it any more.
const RULES_CONFIGURED: &str = "catalog.component.rules-configured";
const REVISED: &str = "catalog.component.revised";
const ACTIVATED: &str = "catalog.component.activated";
const DEPRECATED: &str = "catalog.component.deprecated";
const ARCHIVED: &str = "catalog.component.archived";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Component {
    #[serde(flatten)]
    about: Described,
    field_rules: Vec<FieldRule>,
    dimension_rules: Vec<DimensionRule>,
}

impl Component {
    fn with_field_rules(&mut self, rules: Vec<FieldRule>) -> Option<()> {
        self.field_rules = field_rules("Component", rules).ok()?;
        Some(())
    }

    fn with_dimension_rules(&mut self, rules: Vec<DimensionRule>) -> Option<()> {
        self.dimension_rules = dimension_rules("Component", rules).ok()?;
        Some(())
    }

    fn has_field(&self, id: &str) -> bool {
        self.field_rules.iter().any(|rule| rule.field_id == id)
    }

    fn has_dimension(&self, id: &str) -> bool {
        let mut rules = self.dimension_rules.iter();
        rules.any(|rule| rule.dimension_id == id)
    }
}

impl Begun for Component {}

impl Record for Component {
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        let Some(mut now) = now else {
            let about = Described::first(payload, "componentId");
            return about.filter(|_| kind == CREATED).map(|about| Self {
                about,
                field_rules: Vec::new(),
                dimension_rules: Vec::new(),
            });
        };
        let id = |name: &str| payload.get(name)?.as_str();
        match kind {
            FIELD_RULE_ADDED => {
                let mut rules = std::mem::take(&mut now.field_rules);
                rules.push(read(payload)?);
                now.with_field_rules(rules)?;
            }
            FIELD_RULE_REMOVED => {
                let id = id("fieldId")?;
                now.field_rules.retain(|rule| rule.field_id != id);
            }
            DIMENSION_RULE_ADDED => {
                let mut rules = std::mem::take(&mut now.dimension_rules);
                rules.push(read(payload)?);
                now.with_dimension_rules(rules)?;
            }
            DIMENSION_RULE_REMOVED => {
                let id = id("dimensionId")?;
                now.dimension_rules.retain(|rule| rule.dimension_id != id);
            }
            RULES_CONFIGURED => {
                now.about.revise(payload)?;
                now.with_field_rules(read(payload.get("fieldRules")?)?)?;
                now.with_dimension_rules(read(payload.get("dimensionRules")?)?)?;
            }
            REVISED => now.about.revise(payload)?,
            ACTIVATED => now.about.status = Status::Active,
            DEPRECATED => now.about.status = Status::Deprecated,
            ARCHIVED => now.about.status = Status::Archived,
            _ => return None,
        }
        Some(now)
    }
}

#[derive(Clone, Debug)]
enum Command {
    Create(String, About),
    Revise(About),
    AddFieldRule(FieldRule),
    RemoveFieldRule(String),
    AddDimensionRule(DimensionRule),
    RemoveDimensionRule(String),
    Activate,
    Deprecate,
    Archive,
}

impl Command {
    /// `decideComponent`
    fn decide(self, now: Option<&Component>) -> Result<Event, Refused> {
        if let Self::Create(id, about) = self {
            must(now.is_none(), "Component has already been created.")?;
            let mut payload = about.payload()?;
            payload["componentId"] = id.into();
            return Ok((CREATED, payload));
        }
        let now = now.ok_or_else(|| Refused("Component must be created first.".into()))?;
        let is = |status| now.about.status == status;
        let changes = || {
            let is_open = !is(Status::Archived);
            must(is_open, "Archived components cannot be changed.")
        };
        Ok(match self {
            Self::Create(..) => unreachable!("a Component is created above"),
            Self::Revise(mut about) => {
                changes()?;
                about
                    .description
                    .get_or_insert_with(|| now.about.description.clone());
                (REVISED, about.payload()?)
            }
            Self::AddFieldRule(rule) => {
                changes()?;
                must(
                    !now.has_field(&rule.field_id),
                    "Component already contains that field rule.",
                )?;
                (FIELD_RULE_ADDED, json!(rule))
            }
            Self::RemoveFieldRule(id) => {
                changes()?;
                must(
                    now.has_field(&id),
                    "Component does not contain that field rule.",
                )?;
                (FIELD_RULE_REMOVED, json!({ "fieldId": id }))
            }
            Self::AddDimensionRule(rule) => {
                changes()?;
                must(
                    !now.has_dimension(&rule.dimension_id),
                    "Component already contains that dimension rule.",
                )?;
                (DIMENSION_RULE_ADDED, json!(rule.normal()?))
            }
            Self::RemoveDimensionRule(id) => {
                changes()?;
                must(
                    now.has_dimension(&id),
                    "Component does not contain that dimension rule.",
                )?;
                (DIMENSION_RULE_REMOVED, json!({ "dimensionId": id }))
            }
            Self::Activate => {
                must(is(Status::Draft), "Only draft components can be activated.")?;
                (ACTIVATED, nothing())
            }
            Self::Deprecate => {
                must(
                    is(Status::Active),
                    "Only active components can be deprecated.",
                )?;
                (DEPRECATED, nothing())
            }
            Self::Archive => {
                must(
                    is(Status::Deprecated),
                    "Only deprecated components can be archived.",
                )?;
                (ARCHIVED, nothing())
            }
        })
    }
}

/// A rule about a Dimension. One that does not name its Options does not limit them.
fn dimension_rule(mut body: Value) -> Result<DimensionRule, Refused> {
    if let Some(body) = body.as_object_mut() {
        body.entry("allowedOptionIds").or_insert_with(|| json!([]));
    }
    DimensionRule::sent(&body, "")
}

/// Which Component a request changes, and how. None for a rule that is not about one.
async fn asked(
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<(String, Command)>, Stop> {
    let id_of = |given: Option<&str>| sent::id(given, "cmp", "componentId");
    if rule == ("POST", ALL) {
        let body = sent::json(body).await?;
        let id = id_of(body.get("componentId").and_then(Value::as_str))?;
        let create = Command::Create(id.clone(), About::sent(&body)?);
        return Ok(Some((id, create)));
    }
    let id = id_of(Some(params.get("id")))?;
    let command = match rule {
        ("PUT", ONE) => Command::Revise(About::sent(&sent::json(body).await?)?),
        ("POST", FIELD_RULES) => {
            Command::AddFieldRule(FieldRule::sent(&sent::json(body).await?, "")?)
        }
        ("DELETE", FIELD_RULE) => {
            let field = Some(params.get("fieldId"));
            Command::RemoveFieldRule(sent::id(field, "fld", "fieldId")?)
        }
        ("POST", DIMENSION_RULES) => {
            Command::AddDimensionRule(dimension_rule(sent::json(body).await?)?)
        }
        ("DELETE", DIMENSION_RULE) => {
            let dimension = Some(params.get("dimensionId"));
            Command::RemoveDimensionRule(sent::id(dimension, "dim", "dimensionId")?)
        }
        ("POST", ACTIVATE) => Command::Activate,
        ("POST", DEPRECATE) => Command::Deprecate,
        ("POST", ARCHIVE) => Command::Archive,
        _ => return Ok(None),
    };
    Ok(Some((id, command)))
}

/// Carries out the command behind a rule. None for a rule that is not about a Component.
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
        Command::Create(..) | Command::AddFieldRule(_) | Command::AddDimensionRule(_) => {
            StatusCode::CREATED
        }
        _ => StatusCode::OK,
    };
    let stream = format!("catalog.component-{id}");
    let decide = |now: Option<&Component>| command.decide(now);
    let told = commands.carry_out(&stream, &id, decide).await?;
    Ok(Some(Answer::new(status, told)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn does(now: &mut Option<Component>, command: Command) -> Result<Value, String> {
        let (kind, payload) = command.decide(now.as_ref()).map_err(|refused| refused.0)?;
        *now = Component::after(now.take(), kind, &payload);
        assert!(now.is_some(), "{kind}");
        Ok(payload)
    }

    fn about(more: Value) -> About {
        let mut about = json!({ "key": " Print ", "name": "Print" });
        let more = more.as_object().unwrap().clone();
        about.as_object_mut().unwrap().extend(more);
        About::sent(&about).unwrap()
    }

    fn created() -> Option<Component> {
        let mut now = None;
        let create = Command::Create("cmp_1".into(), about(json!({ "description": "All" })));
        does(&mut now, create).unwrap();
        now
    }

    fn field(id: &str) -> Command {
        Command::AddFieldRule(FieldRule {
            field_id: id.into(),
            required: Some(true),
        })
    }

    fn dimension(body: Value) -> Command {
        Command::AddDimensionRule(dimension_rule(body).unwrap())
    }

    #[test]
    fn a_component_is_created_once_and_first() {
        let mut now = None;
        let first = "Component must be created first.";
        assert_eq!(does(&mut now, Command::Activate).unwrap_err(), first);
        assert_eq!(does(&mut now, field("fld_1")).unwrap_err(), first);
        now = created();
        assert_eq!(
            serde_json::to_string(&now).unwrap(),
            r#"{"id":"cmp_1","key":"Print","name":{"defaultLocale":"en","values":{"en":"Print"}},"description":{"defaultLocale":"en","values":{"en":"All"}},"status":"draft","fieldRules":[],"dimensionRules":[]}"#
        );
        let again = Command::Create("cmp_1".into(), about(json!({})));
        let refused = does(&mut now, again).unwrap_err();
        assert_eq!(refused, "Component has already been created.");
    }

    #[test]
    fn rules_come_and_go_until_it_is_archived() {
        let mut now = created();
        for id in ["fld_b", "fld_a"] {
            let added = does(&mut now, field(id)).unwrap();
            assert_eq!(added, json!({ "fieldId": id, "required": true }));
        }
        let refused = does(&mut now, field("fld_a")).unwrap_err();
        assert_eq!(refused, "Component already contains that field rule.");
        let rule = json!({ "dimensionId": "dim_1", "required": false });
        let added = does(&mut now, dimension(rule.clone())).unwrap();
        assert_eq!(
            added,
            json!({ "dimensionId": "dim_1", "required": false, "allowedOptionIds": [], "appliesWhen": [] })
        );
        let refused = does(&mut now, dimension(rule.clone())).unwrap_err();
        assert_eq!(refused, "Component already contains that dimension rule.");
        let told = serde_json::to_value(&now).unwrap();
        assert_eq!(told["fieldRules"][0]["fieldId"], "fld_a");
        assert_eq!(told["dimensionRules"], json!([added]));
        for gone in [
            Command::RemoveFieldRule("fld_b".into()),
            Command::RemoveDimensionRule("dim_1".into()),
        ] {
            does(&mut now, gone.clone()).unwrap();
            let refused = does(&mut now, gone).unwrap_err();
            assert!(refused.starts_with("Component does not contain that"));
        }
        for step in [Command::Activate, Command::Deprecate, Command::Archive] {
            assert_eq!(does(&mut now, step).unwrap(), json!({}));
        }
        for late in [
            Command::Revise(about(json!({}))),
            field("fld_a"),
            Command::RemoveFieldRule("fld_none".into()),
            dimension(rule),
            Command::RemoveDimensionRule("dim_none".into()),
        ] {
            let refused = does(&mut now, late).unwrap_err();
            assert_eq!(refused, "Archived components cannot be changed.");
        }
    }

    #[test]
    fn a_component_goes_through_its_statuses_in_order() {
        let mut now = created();
        let steps = [
            (Command::Activate, "Only draft components can be activated."),
            (
                Command::Deprecate,
                "Only active components can be deprecated.",
            ),
            (
                Command::Archive,
                "Only deprecated components can be archived.",
            ),
        ];
        for (at, (step, _)) in steps.iter().enumerate() {
            for (other, (early, told)) in steps.iter().enumerate() {
                if other != at {
                    assert_eq!(does(&mut now, early.clone()).unwrap_err(), *told);
                }
            }
            does(&mut now, step.clone()).unwrap();
        }
    }

    #[test]
    fn a_revision_keeps_a_description_nobody_writes() {
        let mut now = created();
        let kept = does(&mut now, Command::Revise(about(json!({})))).unwrap();
        assert_eq!(kept["description"]["values"], json!({ "en": "All" }));
        assert!(kept.get("componentId").is_none());
        let none = Command::Revise(about(json!({ "description": null })));
        let emptied = does(&mut now, none).unwrap();
        assert_eq!(emptied["description"]["values"], json!({}));
    }

    #[test]
    fn one_event_can_set_every_rule() {
        let rules = json!({
            "key": "print", "name": {}, "description": {},
            "fieldRules": [{ "fieldId": "fld_b", "required": true }, { "fieldId": "fld_a", "required": false }],
            "dimensionRules": [{ "dimensionId": "dim_1", "required": true, "allowedOptionIds": ["chc_2", "chc_1"] }],
        });
        let now = Component::after(created(), RULES_CONFIGURED, &rules).unwrap();
        let told = serde_json::to_value(&now).unwrap();
        assert_eq!(told["key"], "print");
        assert_eq!(told["fieldRules"][0]["fieldId"], "fld_a");
        let options = &told["dimensionRules"][0]["allowedOptionIds"];
        assert_eq!(options, &json!(["chc_1", "chc_2"]));
    }

    #[test]
    fn an_event_that_cannot_follow_is_not_read() {
        let twice = json!({ "fieldId": "fld_1", "required": true });
        let once = Component::after(created(), FIELD_RULE_ADDED, &twice);
        assert!(once.is_some());
        assert_eq!(Component::after(once, FIELD_RULE_ADDED, &twice), None);
        for kind in [CREATED, "catalog.component.renamed"] {
            assert_eq!(Component::after(created(), kind, &json!({})), None);
        }
        let first = json!({ "componentId": "cmp_1", "key": "a", "name": {}, "description": {} });
        assert!(Component::after(None, CREATED, &first).is_some());
        assert_eq!(Component::after(None, REVISED, &first), None);
    }
}
