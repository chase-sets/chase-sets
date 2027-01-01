//! Blueprints: what an item of a kind has, and which of its Dimensions tell its products apart.
//! `features/blueprints`.

use crate::{
    Refused, Stop,
    command::{Commands, Event, Record, Status, read},
    first_records::Begun,
    must, order, sent,
    structure::{
        About, Described, DimensionRule, FieldRule, dimension_rules, field_rules, nothing,
        sent_rules,
    },
    table::{Table, has},
    uses,
};
use chase_sets_api_mounts::{Answer, Body, Params};
use http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub const ALL: &str = "/api/catalog/blueprints";
pub const PREVIEW: &str = "/api/catalog/blueprints/bulk-lifecycle/preview";
pub const CONFIRM: &str = "/api/catalog/blueprints/bulk-lifecycle/confirm";
pub const ONE: &str = "/api/catalog/blueprints/{id}";
pub const COMPONENT: &str = "/api/catalog/blueprints/{id}/components/{componentId}";
pub const FIELDS: &str = "/api/catalog/blueprints/{id}/fields";
pub const DIMENSIONS: &str = "/api/catalog/blueprints/{id}/dimensions";
pub const ORDER: &str = "/api/catalog/blueprints/{id}/product-resolution-rules";
pub const PUBLISH: &str = "/api/catalog/blueprints/{id}/publish";
pub const DEPRECATE: &str = "/api/catalog/blueprints/{id}/deprecate";
pub const ARCHIVE: &str = "/api/catalog/blueprints/{id}/archive";

pub static TABLE: Table = Table {
    name: "catalog_blueprints",
    detail: Some("catalog_admin_blueprint_detail_pages"),
    id: "blueprint_id",
    plural: "Blueprints",
    begin: ("publish", "published"),
    drafts_end: true,
    order: "key ASC",
    searched: &["key", "name"],
    equal: &[],
    flags: &[],
    more: |filter, asked| {
        has(filter, asked("hasComponents"), "component_ids");
        has(filter, asked("hasFieldRules"), "field_rules");
        has(filter, asked("hasDimensionRules"), "dimension_rules");
    },
};

pub const NOT_FOUND: &str = "Blueprint not found.";

/// The member a body has the order of a Blueprint's Dimensions in.
const ORDERED: &str = "canonicalDimensionOrder";

const CREATED: &str = "catalog.blueprint.created";
const REVISED: &str = "catalog.blueprint.revised";
const COMPONENT_ATTACHED: &str = "catalog.blueprint.component-attached";
const COMPONENT_DETACHED: &str = "catalog.blueprint.component-detached";
const FIELDS_SET: &str = "catalog.blueprint.fields-set";
const DIMENSIONS_SET: &str = "catalog.blueprint.dimensions-set";
const ORDER_SET: &str = "catalog.blueprint.product-resolution-rules-set";
const PUBLISHED: &str = "catalog.blueprint.published";
const DEPRECATED: &str = "catalog.blueprint.deprecated";
const ARCHIVED: &str = "catalog.blueprint.archived";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Blueprint {
    #[serde(flatten)]
    about: Described,
    component_ids: Vec<String>,
    field_rules: Vec<FieldRule>,
    dimension_rules: Vec<DimensionRule>,
    canonical_dimension_order: Vec<String>,
}

impl Blueprint {
    /// Whether `order` has each of its Dimensions once and nothing else: `hasSameMembers`.
    fn is_ordered_by(&self, order: &[String]) -> bool {
        let rules = self.dimension_rules.iter();
        let mut left: HashSet<_> = rules.map(|rule| &rule.dimension_id).collect();
        order.iter().all(|id| left.remove(id)) && left.is_empty()
    }

    /// `onlyMakesFieldsOptional`: items that satisfy the rules it has satisfy these too.
    fn is_only_eased_by(&self, rules: &[FieldRule]) -> bool {
        let now = self.field_rules.iter();
        let now: HashMap<_, _> = now.map(|rule| (&rule.field_id, rule.required)).collect();
        let named: HashSet<_> = rules.iter().map(|rule| &rule.field_id).collect();
        let is_held = |rule: &FieldRule| {
            let was = now.get(&rule.field_id);
            was.is_some_and(|was| rule.required != Some(true) || *was == Some(true))
        };
        rules.len() == now.len()
            && named.len() == rules.len()
            && rules.iter().all(is_held)
            && rules
                .iter()
                .any(|rule| rule.required != now[&rule.field_id])
    }

    /// `onlyAddsAllowedOptions`: every product there is keeps its identity under `rules`, which are
    /// normal ones.
    fn is_only_widened_by(&self, rules: &[DimensionRule]) -> bool {
        let was = &self.dimension_rules;
        let mut both = rules.iter().zip(was);
        rules.len() == was.len()
            && both.clone().all(|(rule, was)| rule.allows_all_that(was))
            && both.any(|(rule, was)| rule.allows_more_than(was))
    }
}

impl Begun for Blueprint {
    fn eased(&self, rules: &Value) -> Option<Event> {
        // Refused unless it only makes Fields optional.
        Command::SetFields(read(rules)?).decide(Some(self)).ok()
    }
}

impl Record for Blueprint {
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        let Some(mut now) = now else {
            let about = Described::first(payload, "blueprintId");
            return about.filter(|_| kind == CREATED).map(|about| Self {
                about,
                component_ids: Vec::new(),
                field_rules: Vec::new(),
                dimension_rules: Vec::new(),
                canonical_dimension_order: Vec::new(),
            });
        };
        match kind {
            REVISED => now.about.revise(payload)?,
            COMPONENT_ATTACHED => {
                let mut ids = std::mem::take(&mut now.component_ids);
                ids.push(read(payload.get("componentId")?)?);
                now.component_ids = order::sorted_unique(ids);
            }
            COMPONENT_DETACHED => {
                let id = payload.get("componentId")?.as_str()?;
                now.component_ids.retain(|component| component != id);
            }
            FIELDS_SET => {
                let rules = read(payload.get("fieldRules")?)?;
                now.field_rules = field_rules("Blueprint", rules).ok()?;
            }
            DIMENSIONS_SET => {
                let rules = read(payload.get("dimensionRules")?)?;
                let rules = dimension_rules("Blueprint", rules).ok()?;
                now.canonical_dimension_order
                    .retain(|id| rules.iter().any(|rule| rule.dimension_id == *id));
                now.dimension_rules = rules;
            }
            ORDER_SET => {
                now.canonical_dimension_order = read(payload.get("canonicalDimensionOrder")?)?;
            }
            PUBLISHED => now.about.status = Status::Active,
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
    Attach(String),
    Detach(String),
    SetFields(Vec<FieldRule>),
    SetDimensions(Vec<DimensionRule>),
    SetOrder(Vec<String>),
    Publish,
    Deprecate,
    Archive,
}

impl Command {
    /// `decideBlueprint`
    fn decide(self, now: Option<&Blueprint>) -> Result<Event, Refused> {
        if let Self::Create(id, about) = self {
            must(now.is_none(), "Blueprint has already been created.")?;
            let mut payload = about.payload()?;
            payload["blueprintId"] = id.into();
            return Ok((CREATED, payload));
        }
        let now = now.ok_or_else(|| Refused("Blueprint must be created first.".into()))?;
        let is = |status| now.about.status == status;
        let changes = || {
            must(
                is(Status::Draft),
                "Only draft blueprints can change identity-bearing structure.",
            )
        };
        let has = |id: &String| now.component_ids.contains(id);
        Ok(match self {
            Self::Create(..) => unreachable!("a Blueprint is created above"),
            Self::Revise(about) => {
                must(
                    !is(Status::Archived),
                    "Archived blueprints cannot be revised.",
                )?;
                (REVISED, about.payload()?)
            }
            Self::Attach(id) => {
                changes()?;
                must(!has(&id), "Blueprint already references that component.")?;
                (COMPONENT_ATTACHED, json!({ "componentId": id }))
            }
            Self::Detach(id) => {
                changes()?;
                must(has(&id), "Blueprint does not reference that component.")?;
                (COMPONENT_DETACHED, json!({ "componentId": id }))
            }
            Self::SetFields(rules) => {
                if !(is(Status::Active) && now.is_only_eased_by(&rules)) {
                    changes()?;
                }
                let rules = field_rules("Blueprint", rules)?;
                (FIELDS_SET, json!({ "fieldRules": rules }))
            }
            Self::SetDimensions(rules) => {
                if !is(Status::Active) {
                    changes()?;
                }
                let rules = dimension_rules("Blueprint", rules)?;
                must(
                    is(Status::Draft) || now.is_only_widened_by(&rules),
                    "An active blueprint can only allow more options of its dimensions.",
                )?;
                (DIMENSIONS_SET, json!({ "dimensionRules": rules }))
            }
            Self::SetOrder(order) => {
                changes()?;
                must(
                    now.is_ordered_by(&order),
                    "Blueprint product resolution rules must include exactly the current dimensions.",
                )?;
                (ORDER_SET, json!({ "canonicalDimensionOrder": order }))
            }
            Self::Publish => {
                must(is(Status::Draft), "Only draft blueprints can be published.")?;
                must(
                    now.is_ordered_by(&now.canonical_dimension_order),
                    "Published blueprints require a canonical order for every dimension.",
                )?;
                must(
                    now.dimension_rules.iter().all(DimensionRule::allows_any),
                    "Published blueprints require at least one allowed option for every dimension.",
                )?;
                (PUBLISHED, nothing())
            }
            Self::Deprecate => {
                must(
                    is(Status::Active),
                    "Only active blueprints can be deprecated.",
                )?;
                (DEPRECATED, nothing())
            }
            Self::Archive => {
                must(
                    is(Status::Draft) || is(Status::Deprecated),
                    "Only draft or deprecated blueprints can be archived.",
                )?;
                (ARCHIVED, nothing())
            }
        })
    }
}

/// Which Blueprint a request changes, and how. None for a rule that is not about one.
async fn asked(
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<(String, Command)>, Stop> {
    let id_of = |given: Option<&str>| sent::id(given, "bpr", "blueprintId");
    if rule == ("POST", ALL) {
        let body = sent::json(body).await?;
        let id = id_of(body.get("blueprintId").and_then(Value::as_str))?;
        let create = Command::Create(id.clone(), About::sent(&body)?);
        return Ok(Some((id, create)));
    }
    let id = id_of(Some(params.get("id")))?;
    let component = || sent::id(Some(params.get("componentId")), "cmp", "componentId");
    let command = match rule {
        ("PUT", ONE) => Command::Revise(About::sent(&sent::json(body).await?)?),
        ("POST", COMPONENT) => Command::Attach(component()?),
        ("DELETE", COMPONENT) => Command::Detach(component()?),
        ("PUT", FIELDS) => {
            let body = sent::json(body).await?;
            Command::SetFields(sent_rules(&body, "fieldRules", FieldRule::sent)?)
        }
        ("PUT", DIMENSIONS) => {
            let body = sent::json(body).await?;
            let rules = sent_rules(&body, "dimensionRules", DimensionRule::sent)?;
            Command::SetDimensions(rules)
        }
        ("PUT", ORDER) => {
            let body = sent::json(body).await?;
            Command::SetOrder(sent::ids(body.get(ORDERED), "dim", ORDERED)?)
        }
        ("POST", PUBLISH) => Command::Publish,
        ("POST", DEPRECATE) => Command::Deprecate,
        ("POST", ARCHIVE) => Command::Archive,
        _ => return Ok(None),
    };
    Ok(Some((id, command)))
}

/// Carries out the command behind a rule. None for a rule that is not about a Blueprint.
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
        Command::Create(..) | Command::Attach(_) => StatusCode::CREATED,
        _ => StatusCode::OK,
    };
    let stream = format!("catalog.blueprint-{id}");
    let seen = commands.look::<Blueprint>(&stream).await?;
    let is_draft = |now: &Blueprint| now.about.status == Status::Draft;
    if matches!(command, Command::Archive) && seen.now.as_ref().is_some_and(is_draft) {
        uses::none(commands.db, uses::BLUEPRINT, &id).await?;
    }
    let event = command.decide(seen.now.as_ref())?;
    let told = commands.change(&stream, &id, seen, [event]).await?;
    Ok(Some(Answer::new(status, told)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLOSED: &str = "Only draft blueprints can change identity-bearing structure.";

    fn does(now: &mut Option<Blueprint>, command: Command) -> Result<Value, String> {
        let (kind, payload) = command.decide(now.as_ref()).map_err(|refused| refused.0)?;
        *now = Blueprint::after(now.take(), kind, &payload);
        assert!(now.is_some(), "{kind}");
        Ok(payload)
    }

    fn about(description: Value) -> About {
        let sent = json!({ "key": " Card ", "name": "Card", "description": description });
        About::sent(&sent).unwrap()
    }

    fn created() -> Option<Blueprint> {
        let mut now = None;
        let create = Command::Create("bpr_1".into(), about(json!("All")));
        does(&mut now, create).unwrap();
        now
    }

    fn fields(rules: &[(&str, bool)]) -> Command {
        let rules = rules.iter().map(|(id, required)| FieldRule {
            field_id: (*id).into(),
            required: Some(*required),
        });
        Command::SetFields(rules.collect())
    }

    fn dimensions(ids: &[&str]) -> Command {
        let rules = ids.iter().map(|id| {
            let rule =
                json!({ "dimensionId": id, "required": true, "allowedOptionIds": ["chc_1"] });
            DimensionRule::sent(&rule, "").unwrap()
        });
        Command::SetDimensions(rules.collect())
    }

    fn ordered(ids: &[&str]) -> Command {
        let sent = json!({ "canonicalDimensionOrder": ids });
        Command::SetOrder(sent::ids(sent.get(ORDERED), "dim", ORDERED).unwrap())
    }

    #[test]
    fn a_blueprint_is_created_once_and_first() {
        let mut now = None;
        let first = "Blueprint must be created first.";
        for early in [
            Command::Publish,
            fields(&[]),
            Command::Attach("cmp_1".into()),
        ] {
            assert_eq!(does(&mut now, early).unwrap_err(), first);
        }
        now = created();
        assert_eq!(
            serde_json::to_string(&now).unwrap(),
            r#"{"id":"bpr_1","key":"Card","name":{"defaultLocale":"en","values":{"en":"Card"}},"description":{"defaultLocale":"en","values":{"en":"All"}},"status":"draft","componentIds":[],"fieldRules":[],"dimensionRules":[],"canonicalDimensionOrder":[]}"#
        );
        let again = Command::Create("bpr_1".into(), about(json!(null)));
        let refused = does(&mut now, again).unwrap_err();
        assert_eq!(refused, "Blueprint has already been created.");
        let emptied = does(&mut now, Command::Revise(about(json!(null)))).unwrap();
        assert_eq!(emptied["description"]["values"], json!({}));
    }

    #[test]
    fn components_are_attached_once_and_detached() {
        let mut now = created();
        for id in ["cmp_b", "cmp_a"] {
            does(&mut now, Command::Attach(id.into())).unwrap();
        }
        let told = serde_json::to_value(&now).unwrap();
        assert_eq!(told["componentIds"], json!(["cmp_a", "cmp_b"]));
        let refused = does(&mut now, Command::Attach("cmp_a".into())).unwrap_err();
        assert_eq!(refused, "Blueprint already references that component.");
        does(&mut now, Command::Detach("cmp_a".into())).unwrap();
        let refused = does(&mut now, Command::Detach("cmp_a".into())).unwrap_err();
        assert_eq!(refused, "Blueprint does not reference that component.");
    }

    #[test]
    fn an_order_has_every_dimension_once_and_loses_those_that_go() {
        let mut now = created();
        does(&mut now, dimensions(&["dim_b", "dim_a"])).unwrap();
        let refused = does(&mut now, Command::Publish).unwrap_err();
        let told = "Published blueprints require a canonical order for every dimension.";
        assert_eq!(refused, told);
        let told =
            "Blueprint product resolution rules must include exactly the current dimensions.";
        for other in [
            &[][..],
            &["dim_a"],
            &["dim_a", "dim_a"],
            &["dim_a", "dim_c"],
            &["dim_a", "dim_b", "dim_a"],
        ] {
            assert_eq!(does(&mut now, ordered(other)).unwrap_err(), told);
        }
        does(&mut now, ordered(&[" dim_b", "dim_a"])).unwrap();
        let order = &now.as_ref().unwrap().canonical_dimension_order;
        assert_eq!(order, &["dim_b", "dim_a"]);
        does(&mut now, dimensions(&["dim_c", "dim_a"])).unwrap();
        let left = &now.as_ref().unwrap().canonical_dimension_order;
        assert_eq!(left, &["dim_a"]);
        assert!(does(&mut now, Command::Publish).is_err());
        does(&mut now, ordered(&["dim_c", "dim_a"])).unwrap();
        does(&mut now, Command::Publish).unwrap();
        for (other, at) in [
            (json!(null), ""),
            (json!("dim_a"), ""),
            (json!([1]), "[0]"),
            (json!(["dim_a", "opt_a"]), "[1]"),
        ] {
            let refused = sent::ids(Some(&other), "dim", ORDERED).unwrap_err().0;
            assert_eq!(refused, format!("{ORDERED}{at} must start with dim_."));
        }
    }

    #[test]
    fn one_in_use_only_takes_a_field_that_becomes_optional() {
        let mut now = created();
        let rules = [("fld_b", true), ("fld_a", true), ("fld_c", false)];
        does(&mut now, fields(&rules)).unwrap();
        does(&mut now, Command::Publish).unwrap();
        for other in [
            &[("fld_a", true), ("fld_b", true), ("fld_c", false)][..],
            &[("fld_a", false), ("fld_b", true), ("fld_c", true)],
            &[("fld_a", false), ("fld_b", true)],
            &[("fld_a", false), ("fld_b", true), ("fld_a", false)],
            &[("fld_a", false), ("fld_b", true), ("fld_d", false)],
        ] {
            assert_eq!(does(&mut now, fields(other)).unwrap_err(), CLOSED);
        }
        let eased = [("fld_c", false), ("fld_b", false), ("fld_a", true)];
        let set = does(&mut now, fields(&eased)).unwrap();
        assert_eq!(set["fieldRules"][0]["fieldId"], "fld_a");
        for other in [ordered(&[]), Command::Attach("cmp_1".into())] {
            assert_eq!(does(&mut now, other).unwrap_err(), CLOSED);
        }
        does(&mut now, Command::Deprecate).unwrap();
        let eased = [("fld_a", false), ("fld_b", false), ("fld_c", false)];
        assert_eq!(does(&mut now, fields(&eased)).unwrap_err(), CLOSED);
    }

    #[test]
    fn one_in_use_only_takes_more_options() {
        let rule = |id: &str, required: bool, options: &[&str], on: &[&str]| {
            let applies = on
                .iter()
                .map(|id| json!({ "dimensionId": id, "optionIds": ["chc_1"] }));
            json!({
                "dimensionId": id, "required": required, "allowedOptionIds": options,
                "appliesWhen": applies.collect::<Vec<_>>(),
            })
        };
        let set = |rules: &[Value]| {
            let sent = json!({ "dimensionRules": rules });
            Command::SetDimensions(
                sent_rules(&sent, "dimensionRules", DimensionRule::sent).unwrap(),
            )
        };
        let form = rule("dim_a", true, &["chc_1"], &[]);
        let grade = |options: &[&str]| rule("dim_b", true, options, &["dim_a"]);
        let finish = rule("dim_c", false, &[], &[]);
        let mut now = created();
        let first = [form.clone(), grade(&["chc_8"]), finish.clone()];
        does(&mut now, set(&first)).unwrap();
        does(&mut now, ordered(&["dim_c", "dim_a", "dim_b"])).unwrap();
        let refused = does(&mut now, Command::Publish).unwrap_err();
        let told = "Published blueprints require at least one allowed option for every dimension.";
        assert_eq!(refused, told);
        // One published before that was asked keeps its open rule.
        let mut now = Blueprint::after(now, PUBLISHED, &json!({}));
        let more = grade(&["chc_9", "chc_8"]);
        for other in [
            &first[..],
            &[form.clone(), grade(&["chc_9"]), finish.clone()],
            &[form.clone(), grade(&[]), finish.clone()],
            &[
                form.clone(),
                grade(&["chc_8"]),
                rule("dim_c", false, &["chc_9"], &[]),
            ],
            &[
                rule("dim_a", true, &["chc_1", "chc_2"], &[]),
                grade(&["chc_9"]),
                finish.clone(),
            ],
            &[form.clone(), more.clone()],
            &[
                form.clone(),
                more.clone(),
                finish.clone(),
                rule("dim_d", true, &["chc_1"], &[]),
            ],
            &[
                rule("dim_d", true, &["chc_1"], &[]),
                more.clone(),
                finish.clone(),
            ],
            &[
                form.clone(),
                rule("dim_b", false, &["chc_8", "chc_9"], &["dim_a"]),
                finish.clone(),
            ],
            &[
                form.clone(),
                rule("dim_b", true, &["chc_8", "chc_9"], &[]),
                finish.clone(),
            ],
        ] {
            let refused = does(&mut now, set(other)).unwrap_err();
            let told = "An active blueprint can only allow more options of its dimensions.";
            assert_eq!(refused, told, "{other:?}");
        }
        let next = [finish, more, form];
        let told = does(&mut now, set(&next)).unwrap();
        let options = &told["dimensionRules"][1]["allowedOptionIds"];
        assert_eq!(options, &json!(["chc_8", "chc_9"]));
        let held = &now.as_ref().unwrap().canonical_dimension_order;
        assert_eq!(held, &["dim_c", "dim_a", "dim_b"]);
        does(&mut now, Command::Deprecate).unwrap();
        let mut further = next.clone();
        further[1] = grade(&["chc_7", "chc_8", "chc_9"]);
        assert_eq!(does(&mut now, set(&further)).unwrap_err(), CLOSED);
    }

    #[test]
    fn saying_that_an_older_rule_is_optional_is_no_change_to_a_blueprint_in_use() {
        let old = json!({ "dimensionRules": [{ "dimensionId": "dim_a", "allowedOptionIds": ["chc_1"] }] });
        let now = Blueprint::after(created(), DIMENSIONS_SET, &old);
        let mut now = Blueprint::after(now, PUBLISHED, &json!({}));
        let set = |options: &[&str]| {
            let rule =
                json!({ "dimensionId": "dim_a", "required": false, "allowedOptionIds": options });
            Command::SetDimensions(vec![DimensionRule::sent(&rule, "").unwrap()])
        };
        let told = "An active blueprint can only allow more options of its dimensions.";
        assert_eq!(does(&mut now, set(&["chc_1"])).unwrap_err(), told);
        does(&mut now, set(&["chc_1", "chc_2"])).unwrap();
    }

    #[test]
    fn a_blueprint_goes_through_its_statuses_in_order() {
        let mut now = created();
        does(&mut created(), Command::Archive).unwrap();
        let steps = [
            (Command::Publish, "Only draft blueprints can be published."),
            (
                Command::Deprecate,
                "Only active blueprints can be deprecated.",
            ),
            (
                Command::Archive,
                "Only draft or deprecated blueprints can be archived.",
            ),
        ];
        for (at, (step, _)) in steps.iter().enumerate() {
            for (other, (early, told)) in steps.iter().enumerate() {
                // A draft can be archived too, which ends it.
                if other != at && (at, other) != (0, 2) {
                    assert_eq!(does(&mut now, early.clone()).unwrap_err(), *told);
                }
            }
            does(&mut now, step.clone()).unwrap();
        }
        let late = Command::Revise(about(json!("")));
        let refused = does(&mut now, late).unwrap_err();
        assert_eq!(refused, "Archived blueprints cannot be revised.");
    }

    #[test]
    fn an_event_that_cannot_follow_is_not_read() {
        for kind in [CREATED, FIELDS_SET, ORDER_SET, "catalog.blueprint.renamed"] {
            assert_eq!(Blueprint::after(created(), kind, &json!({})), None);
        }
        let first = json!({ "blueprintId": "bpr_1", "key": "a", "name": {}, "description": {} });
        assert!(Blueprint::after(None, CREATED, &first).is_some());
        assert_eq!(Blueprint::after(None, REVISED, &first), None);
    }
}
