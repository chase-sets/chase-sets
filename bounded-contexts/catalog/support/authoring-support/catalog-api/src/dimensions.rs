//! Dimensions and their Options: what a product can be chosen by, like its size or its condition.
//! `features/dimensions`.

use crate::{
    Refused, Stop,
    command::{Commands, Event, Record, Status, conflict, read},
    first_records::{Begun, First},
    must, order, sent,
    table::{Row, Table},
    text,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, Params,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Stored};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashSet};

pub const ALL: &str = "/api/catalog/dimensions";
pub const PREVIEW: &str = "/api/catalog/dimensions/bulk-lifecycle/preview";
pub const CONFIRM: &str = "/api/catalog/dimensions/bulk-lifecycle/confirm";
pub const ONE: &str = "/api/catalog/dimensions/{id}";
pub const OPTIONS: &str = "/api/catalog/dimensions/{id}/options";
pub const ORDER: &str = "/api/catalog/dimensions/{id}/options/order";
pub const OPTION: &str = "/api/catalog/dimensions/{id}/options/{optionId}";
pub const DEPRECATE_OPTION: &str = "/api/catalog/dimensions/{id}/options/{optionId}/deprecate";
pub const REACTIVATE_OPTION: &str = "/api/catalog/dimensions/{id}/options/{optionId}/reactivate";
pub const ACTIVATE: &str = "/api/catalog/dimensions/{id}/activate";
pub const DEPRECATE: &str = "/api/catalog/dimensions/{id}/deprecate";
pub const ARCHIVE: &str = "/api/catalog/dimensions/{id}/archive";

pub static TABLE: Table = Table {
    name: "catalog_dimensions",
    detail: None,
    id: "dimension_id",
    plural: "Dimensions",
    begin: ("activate", "activated"),
    drafts_end: false,
    order: "key ASC",
    searched: &["key", "name"],
    equal: &[("value_kind", "valueKind")],
    flags: &[],
    more: |_, _| {},
};

pub const NOT_FOUND: &str = "Dimension not found.";

const CREATED: &str = "catalog.dimension.created";
const REVISED: &str = "catalog.dimension.revised";
const OPTION_ADDED: &str = "catalog.dimension.option-added";
const OPTION_REVISED: &str = "catalog.dimension.option-revised";
const OPTIONS_REORDERED: &str = "catalog.dimension.options-reordered";
const OPTION_DEPRECATED: &str = "catalog.dimension.option-deprecated";
const OPTION_REACTIVATED: &str = "catalog.dimension.option-reactivated";
const ACTIVATED: &str = "catalog.dimension.activated";
const DEPRECATED: &str = "catalog.dimension.deprecated";
const ARCHIVED: &str = "catalog.dimension.archived";

const NOT_AN_OPTION: &str = "Option does not exist on this dimension.";
const CHANGED: &str = "This option changed since it was read.";

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum ValueKind {
    #[default]
    Unordered,
    Ordered,
    Numeric,
}

/// How a want for one Option is satisfied: by that one, or also by every one ordered before it.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Matching {
    #[default]
    Exact,
    OrBetter,
}

/// One condition of an Option: another Dimension has one of these Options selected.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clause {
    pub dimension_id: String,
    pub option_ids: Vec<String>,
}

/// An Option of a Dimension, as an event has it and as an answer does.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Choice {
    #[serde(rename(deserialize = "optionId"))]
    id: String,
    code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<Value>,
    display_order: i64,
    /// Only one that is null is lacking: an event without the member says nothing about it.
    #[serde(
        default,
        deserialize_with = "even_null",
        skip_serializing_if = "Option::is_none"
    )]
    numeric_value: Option<Value>,
    status: Status,
    applies_when: Option<Vec<Clause>>,
}

fn even_null<'de, D: Deserializer<'de>>(from: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(from).map(Some)
}

impl Choice {
    fn lacks_a_number(&self) -> bool {
        self.numeric_value == Some(Value::Null)
    }

    fn of(payload: &Value, clauses: &[Clause]) -> Option<Self> {
        let mut choice: Self = read(payload)?;
        choice.applies_when.get_or_insert_with(|| clauses.to_vec());
        Some(choice)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Dimension {
    id: String,
    key: String,
    name: Value,
    description: Value,
    value_kind: ValueKind,
    option_matching: Matching,
    status: Status,
    options: Vec<Choice>,
}

/// What a first event and a revision say about a Dimension.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Described {
    dimension_id: Option<String>,
    key: String,
    name: Value,
    description: Value,
    value_kind: Option<ValueKind>,
    option_matching: Option<Matching>,
}

impl Begun for Dimension {
    /// `reconcileDimensionOptionMatching`: one from before its events said how a want for an Option is satisfied
    /// is told once. A choice that its events record is somebody's.
    fn lacking(&self, first: &First, history: &[Stored]) -> Result<Option<Event>, Refused> {
        let matching = first.said("optionMatching");
        let is_told = |event: &Stored| {
            matches!(event.kind.as_str(), CREATED | REVISED)
                && event.payload.get("optionMatching").is_some()
        };
        if json!(self.option_matching) == *matching
            || history.iter().any(is_told)
            || self.value_kind == ValueKind::Unordered
        {
            return Ok(None);
        }
        let about = About::sent(&json!({
            "key": self.key,
            "name": self.name,
            "description": self.description,
            "valueKind": self.value_kind,
            "optionMatching": matching,
        }))?;
        Command::Revise(about).decide(Some(self)).map(Some)
    }
}

impl Record for Dimension {
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        if kind == CREATED {
            let told: Described = read(payload)?;
            return now.is_none().then_some(Self {
                id: told.dimension_id?,
                key: told.key,
                name: told.name,
                description: told.description,
                value_kind: told.value_kind.unwrap_or_default(),
                option_matching: told.option_matching.unwrap_or_default(),
                status: Status::Draft,
                options: Vec::new(),
            });
        }
        let mut now = now?;
        match kind {
            REVISED => {
                let told: Described = read(payload)?;
                now.key = told.key;
                now.name = told.name;
                now.description = told.description;
                now.value_kind = told.value_kind.unwrap_or_default();
                now.option_matching = match (told.option_matching, now.value_kind) {
                    (Some(matching), _) => matching,
                    (None, ValueKind::Unordered) => Matching::Exact,
                    (None, _) => now.option_matching,
                };
            }
            OPTION_ADDED => {
                now.options.push(Choice::of(payload, &[])?);
                now.options.sort_by_key(|choice| choice.display_order);
            }
            OPTION_REVISED => {
                let id = payload.get("optionId")?;
                for choice in now.options.iter_mut().filter(|choice| *id == choice.id) {
                    let clauses = choice.applies_when.take().unwrap_or_default();
                    *choice = Choice::of(payload, &clauses)?;
                }
                now.options.sort_by_key(|choice| choice.display_order);
            }
            OPTIONS_REORDERED => {
                let ids: Vec<String> = read(payload.get("optionIds")?)?;
                let ordered = ids.iter().zip(0..).map(|(id, at)| {
                    let choice = now.options.iter().find(|choice| choice.id == *id)?;
                    Some(Choice {
                        display_order: at,
                        ..choice.clone()
                    })
                });
                now.options = ordered.collect::<Option<_>>()?;
            }
            OPTION_DEPRECATED | OPTION_REACTIVATED => {
                let id = payload.get("optionId")?;
                let status = match kind {
                    OPTION_DEPRECATED => Status::Deprecated,
                    _ => Status::Active,
                };
                for choice in now.options.iter_mut().filter(|choice| *id == choice.id) {
                    choice.status = status;
                }
            }
            ACTIVATED => now.status = Status::Active,
            DEPRECATED => now.status = Status::Deprecated,
            ARCHIVED => now.status = Status::Archived,
            _ => return None,
        }
        Some(now)
    }
}

/// What a caller writes about a Dimension. A kind or a way of matching is looked at only once the
/// Dimension itself has been.
#[derive(Clone, Debug)]
struct About {
    key: String,
    name: Value,
    description: Value,
    value_kind: Option<Value>,
    option_matching: Option<Value>,
}

impl About {
    fn sent(body: &Value) -> Result<Self, Refused> {
        let name = text::localized(body.get("name"))?;
        let description = text::localized(body.get("description"))?;
        Ok(Self {
            key: sent::text(body, "key")?,
            name,
            description,
            value_kind: sent::given(body, "valueKind").cloned(),
            option_matching: sent::given(body, "optionMatching").cloned(),
        })
    }

    fn value_kind(&self, usual: ValueKind) -> Result<ValueKind, Refused> {
        let told = "Dimension value kind must be unordered, ordered, or numeric.";
        let kind = self.value_kind.as_ref().map_or(Some(usual), read);
        kind.ok_or_else(|| Refused(told.into()))
    }

    fn matching(&self, usual: Matching, kind: ValueKind) -> Result<Matching, Refused> {
        let told = "Dimension option matching must be exact or or-better.";
        let matching = self.option_matching.as_ref().map_or(Some(usual), read);
        let matching = matching.ok_or_else(|| Refused(told.into()))?;
        must(
            matching == Matching::Exact || kind != ValueKind::Unordered,
            "Or-better option matching requires an ordered or numeric dimension.",
        )?;
        Ok(matching)
    }
}

/// What a caller writes about an Option.
#[derive(Clone, Debug)]
struct Wanted {
    id: String,
    code: String,
    label: Value,
    numeric_value: Value,
    /// None leaves what the Option has.
    applies_when: Option<Vec<Clause>>,
    /// Only a revision looks at it.
    expected: Option<Expected>,
}

/// An Option as the caller read it before revising it.
#[derive(Clone, Debug)]
struct Expected {
    code: String,
    label: Value,
    numeric_value: Option<f64>,
    applies_when: Vec<Clause>,
}

impl Expected {
    /// `parseExpectedOption`
    fn sent(expected: &Value) -> Result<Self, Refused> {
        let applies_when = expected.get("appliesWhen");
        let applies_when = applies_when.map(|given| clauses(given, "expected.appliesWhen"));
        let applies_when = applies_when.transpose()?.unwrap_or_default();
        let code = expected.get("code").and_then(Value::as_str);
        let code = code.ok_or_else(|| Refused("expected.code must be text.".into()))?;
        let numeric_value = sent::given(expected, "numericValue");
        must(
            numeric_value.is_none_or(Value::is_number),
            "expected.numericValue must be a number.",
        )?;
        Ok(Self {
            code: js::trim(code).to_owned(),
            label: text::label(expected.get("label"))?,
            numeric_value: numeric_value.and_then(Value::as_f64),
            applies_when,
        })
    }

    /// `isAsExpected`. An older event may lack the number, or the label, which the read model then
    /// has from elsewhere.
    fn is(&self, choice: &Choice) -> Result<bool, Refused> {
        fn sorted(clauses: &[Clause]) -> Vec<(&str, BTreeSet<&str>)> {
            let clauses = clauses.iter().map(|clause| {
                let options = clause.option_ids.iter().map(String::as_str);
                (clause.dimension_id.as_str(), options.collect())
            });
            let mut clauses: Vec<_> = clauses.collect();
            clauses.sort_by_key(|(dimension, _)| *dimension);
            clauses
        }
        let has_its_label = match &choice.label {
            Some(label) => text::localized(Some(label))?["values"] == self.label["values"],
            None => true,
        };
        let applies_when = choice.applies_when.as_deref().unwrap_or_default();
        Ok(has_its_label
            && js::trim(&choice.code) == self.code
            && choice.numeric_value.as_ref().and_then(Value::as_f64) == self.numeric_value
            && sorted(applies_when) == sorted(&self.applies_when))
    }
}

impl Wanted {
    fn sent(id: String, body: &Value) -> Result<Self, Refused> {
        let label = text::label(body.get("label"))?;
        let applies_when = body.get("appliesWhen");
        let applies_when = applies_when.map(|given| clauses(given, "appliesWhen"));
        let applies_when = applies_when.transpose()?;
        let code = sent::text(body, "code")?;
        let numeric_value = match body.get("numericValue") {
            None | Some(Value::Null) => Value::Null,
            Some(number @ Value::Number(_)) => sent::as_written(number),
            Some(_) => return Err(Refused("numericValue must be a number.".into())),
        };
        let expected = body.get("expected").map(Expected::sent).transpose()?;
        Ok(Self {
            id,
            code,
            label,
            numeric_value,
            applies_when,
            expected,
        })
    }

    fn payload(
        self,
        dimension: &Dimension,
        display_order: i64,
        status: Status,
        clauses: &[Clause],
    ) -> Result<Value, Refused> {
        let label = text::with_english(self.label)?;
        let clauses = self.applies_when.as_deref().unwrap_or(clauses);
        Ok(json!({
            "optionId": self.id,
            "code": self.code,
            "label": label,
            "displayOrder": display_order,
            "numericValue": self.numeric_value,
            "status": status,
            "appliesWhen": applicability(&dimension.id, clauses)?,
        }))
    }
}

/// `parseOptionApplicabilityBoundary`. `list` is what a body calls them.
pub fn clauses(sent: &Value, list: &str) -> Result<Vec<Clause>, Refused> {
    let told = || Refused(format!("{list} must be a list of applicability clauses."));
    let clauses = sent.as_array().ok_or_else(told)?;
    let clauses = clauses.iter().enumerate().map(|(at, clause)| {
        let name = |member| format!("{list}[{at}].{member}");
        let dimension = clause.get("dimensionId").and_then(Value::as_str);
        Ok(Clause {
            dimension_id: sent::id(dimension, "dim", &name("dimensionId"))?,
            option_ids: sent::ids(clause.get("optionIds"), "chc", &name("optionIds"))?,
        })
    });
    clauses.collect()
}

/// `normalizeOptionApplicability`
fn applicability(own: &str, clauses: &[Clause]) -> Result<Vec<Clause>, Refused> {
    for clause in clauses {
        must(
            clause.dimension_id != own,
            "Option applicability cannot depend on the option's own dimension.",
        )?;
        must(
            !clause.option_ids.is_empty(),
            "Option applicability clauses must name at least one option.",
        )?;
    }
    let mut seen = HashSet::new();
    must(
        clauses
            .iter()
            .all(|clause| seen.insert(&clause.dimension_id)),
        "Option applicability must be unique per referenced dimension.",
    )?;
    let clauses = clauses.iter().map(|clause| Clause {
        dimension_id: clause.dimension_id.clone(),
        option_ids: order::sorted_unique(clause.option_ids.clone()),
    });
    let mut clauses: Vec<Clause> = clauses.collect();
    clauses.sort_by(|left, right| order::compare(&left.dimension_id, &right.dimension_id));
    Ok(clauses)
}

#[derive(Clone, Debug)]
enum Command {
    Create(String, About),
    Revise(About),
    AddOption(Wanted),
    ReviseOption(Wanted),
    ReorderOptions(Vec<String>),
    DeprecateOption(String),
    ReactivateOption(String),
    Activate,
    Deprecate,
    Archive,
}

impl Command {
    /// `assertOptionIsAsExpected`
    fn is_expected(&self, now: Option<&Dimension>) -> Result<bool, Refused> {
        let Self::ReviseOption(wanted) = self else {
            return Ok(true);
        };
        let mut options = now.iter().flat_map(|dimension| &dimension.options);
        let choice = options.find(|choice| choice.id == wanted.id);
        match (&wanted.expected, choice) {
            (Some(expected), Some(choice)) => expected.is(choice),
            _ => Ok(true),
        }
    }

    /// `decideDimension`
    fn decide(self, now: Option<&Dimension>) -> Result<Event, Refused> {
        if let Self::Create(id, about) = self {
            must(now.is_none(), "Dimension has already been created.")?;
            let kind = about.value_kind(ValueKind::default())?;
            let matching = about.matching(Matching::default(), kind)?;
            let payload = json!({
                "dimensionId": id,
                "key": about.key,
                "name": text::with_english(about.name)?,
                "description": about.description,
                "valueKind": kind,
                "optionMatching": matching,
            });
            return Ok((CREATED, payload));
        }
        let now = now.ok_or_else(|| Refused("Dimension must be created first.".into()))?;
        let is_kept = now.status != Status::Archived;
        let option = |id: &str| {
            let mut options = now.options.iter();
            let option = options.find(|choice| choice.id == id);
            option.ok_or_else(|| Refused(NOT_AN_OPTION.into()))
        };
        let has_its_number = |is_lacking: bool| {
            must(
                now.value_kind != ValueKind::Numeric || !is_lacking,
                "Numeric dimensions require numeric values for options.",
            )
        };
        Ok(match self {
            Self::Create(..) => unreachable!("a Dimension is created above"),
            Self::Revise(about) => {
                must(is_kept, "Archived dimensions cannot be revised.")?;
                let kind = about.value_kind(now.value_kind)?;
                let lacks =
                    |choice: &Choice| choice.status == Status::Active && choice.lacks_a_number();
                must(
                    kind != ValueKind::Numeric || !now.options.iter().any(lacks),
                    "Numeric dimensions require numeric values for active options.",
                )?;
                let matching = about.matching(now.option_matching, kind)?;
                let payload = json!({
                    "key": about.key,
                    "name": text::with_english(about.name)?,
                    "description": about.description,
                    "valueKind": kind,
                    "optionMatching": matching,
                });
                (REVISED, payload)
            }
            Self::AddOption(wanted) => {
                must(is_kept, "Archived dimensions cannot add options.")?;
                let is_new = |same: fn(&Choice, &Wanted) -> bool| {
                    !now.options.iter().any(|choice| same(choice, &wanted))
                };
                must(
                    is_new(|choice, wanted| choice.id == wanted.id),
                    "Option already exists on this dimension.",
                )?;
                must(
                    is_new(|choice, wanted| choice.code == wanted.code),
                    "Option codes must be unique within a dimension.",
                )?;
                has_its_number(wanted.numeric_value.is_null())?;
                let last = now.options.len() as i64;
                (
                    OPTION_ADDED,
                    wanted.payload(now, last, Status::Active, &[])?,
                )
            }
            Self::ReviseOption(wanted) => {
                must(is_kept, "Archived dimensions cannot revise options.")?;
                let choice = option(&wanted.id)?;
                let mut others = now.options.iter().filter(|other| other.id != wanted.id);
                must(
                    others.all(|other| other.code != wanted.code),
                    "Option codes must remain unique within a dimension.",
                )?;
                has_its_number(wanted.numeric_value.is_null())?;
                let clauses = choice.applies_when.as_deref().unwrap_or_default();
                let payload = wanted.payload(now, choice.display_order, choice.status, clauses)?;
                (OPTION_REVISED, payload)
            }
            Self::ReorderOptions(ids) => {
                must(is_kept, "Archived dimensions cannot reorder options.")?;
                let mut wanted: Vec<&str> = ids.iter().map(String::as_str).collect();
                let mut current: Vec<&str> = now
                    .options
                    .iter()
                    .map(|choice| choice.id.as_str())
                    .collect();
                wanted.sort_unstable();
                current.sort_unstable();
                must(
                    wanted == current,
                    "Reordered options must include exactly the current set of options.",
                )?;
                (OPTIONS_REORDERED, json!({ "optionIds": ids }))
            }
            Self::DeprecateOption(id) => {
                option(&id)?;
                (OPTION_DEPRECATED, json!({ "optionId": id }))
            }
            Self::ReactivateOption(id) => {
                has_its_number(option(&id)?.lacks_a_number())?;
                (OPTION_REACTIVATED, json!({ "optionId": id }))
            }
            Self::Activate => {
                let is_ready = now.status == Status::Draft;
                must(is_ready, "Only draft dimensions can be activated.")?;
                (ACTIVATED, json!({}))
            }
            Self::Deprecate => {
                let is_ready = now.status == Status::Active;
                must(is_ready, "Only active dimensions can be deprecated.")?;
                (DEPRECATED, json!({}))
            }
            Self::Archive => {
                let is_ready = now.status == Status::Deprecated;
                must(is_ready, "Only deprecated dimensions can be archived.")?;
                (ARCHIVED, json!({}))
            }
        })
    }
}

/// Which Dimension a request changes, and how. None for a rule that is not about one.
async fn asked(
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<(String, Command)>, Stop> {
    let id_of = |given: Option<&str>| sent::id(given, "dim", "dimensionId");
    if rule == ("POST", ALL) {
        let body = sent::json(body).await?;
        let id = id_of(body.get("dimensionId").and_then(Value::as_str))?;
        let create = Command::Create(id.clone(), About::sent(&body)?);
        return Ok(Some((id, create)));
    }
    let id = id_of(Some(params.get("id")))?;
    let option_of = |given: Option<&str>| sent::id(given, "chc", "optionId");
    let named = || option_of(Some(params.get("optionId")));
    let command = match rule {
        ("PUT", ONE) => Command::Revise(About::sent(&sent::json(body).await?)?),
        ("POST", OPTIONS) => {
            let body = sent::json(body).await?;
            let option = option_of(body.get("optionId").and_then(Value::as_str))?;
            Command::AddOption(Wanted::sent(option, &body)?)
        }
        ("PUT", ORDER) => {
            let body = sent::json(body).await?;
            Command::ReorderOptions(sent::ids(body.get("optionIds"), "chc", "optionIds")?)
        }
        ("PUT", OPTION) => {
            let body = sent::json(body).await?;
            Command::ReviseOption(Wanted::sent(named()?, &body)?)
        }
        ("POST", DEPRECATE_OPTION) => Command::DeprecateOption(named()?),
        ("POST", REACTIVATE_OPTION) => Command::ReactivateOption(named()?),
        ("POST", ACTIVATE) => Command::Activate,
        ("POST", DEPRECATE) => Command::Deprecate,
        ("POST", ARCHIVE) => Command::Archive,
        _ => return Ok(None),
    };
    Ok(Some((id, command)))
}

/// Carries out the command behind a rule. None for a rule that is not about a Dimension.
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
        Command::Create(..) | Command::AddOption(_) => StatusCode::CREATED,
        _ => StatusCode::OK,
    };
    let stream = format!("catalog.dimension-{id}");
    let seen = commands.look::<Dimension>(&stream).await?;
    if !command.is_expected(seen.now.as_ref())? {
        return Err(Stop::Told(conflict(CHANGED)));
    }
    let event = command.decide(seen.now.as_ref())?;
    let told = commands.change(&stream, &id, seen, [event]).await?;
    Ok(Some(Answer::new(status, told)))
}

/// One Dimension with its Options, as the read model has them.
pub async fn detail(db: &Pool, id: &str) -> Result<Option<Row>, Failed> {
    let Some(mut row) = TABLE.row(db, id).await? else {
        return Ok(None);
    };
    let options = "SELECT option_id, dimension_id, code, label_i18n, label, display_order,
            numeric_value::float8 AS numeric_value, status, applies_when
        FROM catalog_dimension_options
        WHERE dimension_id = $1
        ORDER BY display_order ASC";
    let options = rows::all(db, options, &[Bind::Text(id)]).await?;
    row.insert("options".into(), options.into());
    Ok(Some(row))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The commands of a Dimension's whole life, each decided on what the ones before left.
    struct Life(Option<Dimension>);

    impl Life {
        fn new() -> Self {
            Self(None)
        }

        fn numeric() -> Self {
            let mut life = Self::new();
            let about = json!({ "key": "size", "name": "Size", "valueKind": "numeric" });
            life.does(create(about)).unwrap();
            life
        }

        /// Its event's payload, as it is stored.
        fn does(&mut self, command: Command) -> Result<Value, String> {
            let (kind, payload) = command
                .decide(self.0.as_ref())
                .map_err(|refused| refused.0)?;
            self.told(kind, payload.clone());
            Ok(payload)
        }

        fn told(&mut self, kind: &str, payload: Value) {
            let next = Dimension::after(self.0.take(), kind, &payload);
            self.0 = Some(next.unwrap_or_else(|| panic!("{kind} cannot follow")));
        }

        fn now(&self) -> Value {
            serde_json::to_value(self.0.as_ref().unwrap()).unwrap()
        }

        fn options(&self) -> Vec<(&str, i64)> {
            let options = self.0.as_ref().unwrap().options.iter();
            options
                .map(|choice| (choice.id.as_str(), choice.display_order))
                .collect()
        }
    }

    fn create(about: Value) -> Command {
        Command::Create("dim_1".into(), About::sent(&about).unwrap())
    }

    fn revise(about: Value) -> Command {
        Command::Revise(About::sent(&about).unwrap())
    }

    fn wanted(id: &str, mut about: Value) -> Wanted {
        for (name, usual) in [("code", id), ("label", "Label")] {
            if about.get(name).is_none() {
                about[name] = usual.into();
            }
        }
        Wanted::sent(id.into(), &about).unwrap()
    }

    fn add(id: &str, about: Value) -> Command {
        Command::AddOption(wanted(id, about))
    }

    fn change(id: &str, about: Value) -> Command {
        Command::ReviseOption(wanted(id, about))
    }

    #[test]
    fn a_dimension_is_created_once_and_first() {
        let mut life = Life::new();
        for command in [
            Command::Activate,
            Command::DeprecateOption("chc_1".into()),
            revise(json!({ "key": "a", "name": "A" })),
        ] {
            let refused = life.does(command).unwrap_err();
            assert_eq!(refused, "Dimension must be created first.");
        }
        let about = json!({ "key": " size ", "name": " Size " });
        let created = life.does(create(about.clone())).unwrap();
        let english = |text: Value| json!({ "defaultLocale": "en", "values": text });
        assert_eq!(
            created,
            json!({
                "dimensionId": "dim_1",
                "key": "size",
                "name": english(json!({ "en": "Size" })),
                "description": english(json!({})),
                "valueKind": "unordered",
                "optionMatching": "exact",
            })
        );
        let answered = r#"{"id":"dim_1","key":"size","name":{"defaultLocale":"en","values":{"en":"Size"}},"description":{"defaultLocale":"en","values":{}},"valueKind":"unordered","optionMatching":"exact","status":"draft","options":[]}"#;
        assert_eq!(life.now().to_string(), answered);
        let again = life.does(create(about)).unwrap_err();
        assert_eq!(again, "Dimension has already been created.");
    }

    #[test]
    fn a_kind_and_a_way_of_matching_are_looked_at_in_turn() {
        let told = |mut about: Value| {
            about["key"] = "size".into();
            Life::new().does(create(about)).unwrap_err()
        };
        let kind = "Dimension value kind must be unordered, ordered, or numeric.";
        let matching = "Dimension option matching must be exact or or-better.";
        let unordered = "Or-better option matching requires an ordered or numeric dimension.";
        for none in [json!("Ordered"), json!(""), json!(1), json!({}), json!([])] {
            assert_eq!(
                told(json!({ "valueKind": none, "optionMatching": 1 })),
                kind
            );
            assert_eq!(told(json!({ "optionMatching": none })), matching);
        }
        assert_eq!(told(json!({ "optionMatching": "or-better" })), unordered);
        let nameless = json!({ "valueKind": "ordered", "optionMatching": "or-better" });
        assert_eq!(
            told(nameless),
            "Localized text maps require an English value."
        );
    }

    #[test]
    fn a_revision_keeps_the_kind_and_the_matching_nobody_names() {
        let mut life = Life::new();
        let about = json!({ "key": "a", "name": "A", "valueKind": "ordered", "optionMatching": "or-better" });
        life.does(create(about)).unwrap();
        let revised = life.does(revise(
            json!({ "key": "b", "name": "B", "valueKind": null }),
        ));
        let revised = revised.unwrap();
        assert_eq!(revised["valueKind"], "ordered");
        assert_eq!(revised["optionMatching"], "or-better");
        assert!(revised.get("dimensionId").is_none());
        let refused = life.does(revise(
            json!({ "key": "b", "name": "B", "valueKind": "unordered" }),
        ));
        assert_eq!(
            refused.unwrap_err(),
            "Or-better option matching requires an ordered or numeric dimension."
        );
        assert_eq!(life.now()["key"], "b");
    }

    /// Events from before Dimensions had a kind or a way of matching.
    #[test]
    fn an_event_that_does_not_say_the_matching_keeps_it_unless_nothing_is_ordered() {
        let mut life = Life::new();
        let text = json!({ "defaultLocale": "en", "values": { "en": "A" } });
        let older =
            json!({ "dimensionId": "dim_1", "key": "a", "name": text, "description": text });
        life.told(CREATED, older);
        assert_eq!(life.now()["valueKind"], "unordered");
        let mut said = |more: Value| {
            let mut event = json!({ "key": "a", "name": text, "description": text });
            for (name, value) in more.as_object().unwrap() {
                event[name] = value.clone();
            }
            life.told(REVISED, event);
            life.now()["optionMatching"].clone()
        };
        assert_eq!(
            said(json!({ "valueKind": "ordered", "optionMatching": "or-better" })),
            "or-better"
        );
        assert_eq!(said(json!({ "valueKind": "numeric" })), "or-better");
        assert_eq!(said(json!({})), "exact");
        assert_eq!(said(json!({ "valueKind": "ordered" })), "exact");
    }

    #[test]
    fn an_option_is_added_last_with_an_id_and_a_code_of_its_own() {
        let mut life = Life::numeric();
        let added = life.does(add("chc_a", json!({ "code": " s ", "numericValue": 5.0 })));
        let added = added.unwrap();
        assert_eq!(added["code"], "s");
        assert_eq!(added["numericValue"].to_string(), "5");
        assert_eq!(
            (&added["displayOrder"], &added["status"]),
            (&json!(0), &json!("active"))
        );
        assert_eq!(added["appliesWhen"], json!([]));
        let answered = r#"[{"id":"chc_a","code":"s","label":{"defaultLocale":"en","values":{"en":"Label"}},"displayOrder":0,"numericValue":5,"status":"active","appliesWhen":[]}]"#;
        assert_eq!(life.now()["options"].to_string(), answered);
        for (command, told) in [
            (
                add("chc_a", json!({ "code": "s" })),
                "Option already exists on this dimension.",
            ),
            (
                add("chc_b", json!({ "code": "s" })),
                "Option codes must be unique within a dimension.",
            ),
            (
                add("chc_b", json!({ "label": "" })),
                "Numeric dimensions require numeric values for options.",
            ),
            (
                add("chc_b", json!({ "label": "", "numericValue": 0 })),
                "Localized text maps require an English value.",
            ),
        ] {
            assert_eq!(life.does(command).unwrap_err(), told);
        }
        life.does(add("chc_b", json!({ "numericValue": -0.5 })))
            .unwrap();
        assert_eq!(life.options(), [("chc_a", 0), ("chc_b", 1)]);
    }

    #[test]
    fn a_revised_option_keeps_its_place_its_status_and_the_conditions_nobody_names() {
        let mut life = Life::new();
        life.does(create(json!({ "key": "a", "name": "A" })))
            .unwrap();
        let clause = json!([{ "dimensionId": "dim_2", "optionIds": ["chc_9", "chc_8", "chc_9"] }]);
        life.does(add("chc_a", json!({ "appliesWhen": clause })))
            .unwrap();
        life.does(add("chc_b", json!({}))).unwrap();
        life.does(Command::DeprecateOption("chc_a".into())).unwrap();
        let revised = life
            .does(change("chc_a", json!({ "code": "new" })))
            .unwrap();
        let sorted = json!([{ "dimensionId": "dim_2", "optionIds": ["chc_8", "chc_9"] }]);
        assert_eq!(revised["appliesWhen"], sorted);
        assert_eq!(
            (&revised["displayOrder"], &revised["status"]),
            (&json!(0), &json!("deprecated"))
        );
        assert_eq!(revised["numericValue"], Value::Null);
        life.does(change("chc_a", json!({ "appliesWhen": [] })))
            .unwrap();
        assert_eq!(life.now()["options"][0]["appliesWhen"], json!([]));
        for (command, told) in [
            (change("chc_c", json!({})), NOT_AN_OPTION),
            (
                change("chc_a", json!({ "code": "chc_b" })),
                "Option codes must remain unique within a dimension.",
            ),
        ] {
            assert_eq!(life.does(command).unwrap_err(), told);
        }
    }

    /// Events from before Options had conditions or numbers.
    #[test]
    fn an_older_option_keeps_its_conditions_and_does_not_lack_a_number() {
        let mut life = Life::numeric();
        let older =
            json!({ "optionId": "chc_a", "code": "a", "displayOrder": 0, "status": "active" });
        life.told(OPTION_ADDED, older.clone());
        let answered =
            r#"[{"id":"chc_a","code":"a","displayOrder":0,"status":"active","appliesWhen":[]}]"#;
        assert_eq!(life.now()["options"].to_string(), answered);
        let mut newer = older.clone();
        newer["appliesWhen"] = json!([{ "dimensionId": "dim_2", "optionIds": ["chc_9"] }]);
        life.told(OPTION_REVISED, newer.clone());
        life.told(OPTION_REVISED, older);
        assert_eq!(
            life.now()["options"][0]["appliesWhen"],
            newer["appliesWhen"]
        );
        life.does(revise(json!({ "key": "a", "name": "A" })))
            .unwrap();
        life.does(Command::ReactivateOption("chc_a".into()))
            .unwrap();
    }

    #[test]
    fn options_are_reordered_all_at_once() {
        let mut life = Life::new();
        life.does(create(json!({ "key": "a", "name": "A" })))
            .unwrap();
        for id in ["chc_a", "chc_b", "chc_c"] {
            life.does(add(id, json!({}))).unwrap();
        }
        let ids =
            |ids: &[&str]| Command::ReorderOptions(ids.iter().map(|id| id.to_string()).collect());
        for wrong in [
            &["chc_a", "chc_b"][..],
            &["chc_a", "chc_b", "chc_b"],
            &["chc_a", "chc_b", "chc_d"],
        ] {
            assert_eq!(
                life.does(ids(wrong)).unwrap_err(),
                "Reordered options must include exactly the current set of options."
            );
        }
        let ordered = life.does(ids(&["chc_c", "chc_a", "chc_b"])).unwrap();
        assert_eq!(ordered, json!({ "optionIds": ["chc_c", "chc_a", "chc_b"] }));
        assert_eq!(life.options(), [("chc_c", 0), ("chc_a", 1), ("chc_b", 2)]);
        // Of two in one place, the one that was there comes first.
        let same =
            json!({ "optionId": "chc_d", "code": "d", "displayOrder": 1, "status": "active" });
        life.told(OPTION_ADDED, same);
        assert_eq!(
            life.options(),
            [("chc_c", 0), ("chc_a", 1), ("chc_d", 1), ("chc_b", 2)]
        );
    }

    #[test]
    fn a_dimension_becomes_numeric_when_every_active_option_has_a_number() {
        let mut life = Life::new();
        life.does(create(json!({ "key": "a", "name": "A" })))
            .unwrap();
        life.does(add("chc_a", json!({}))).unwrap();
        let numeric = || revise(json!({ "key": "a", "name": "A", "valueKind": "numeric" }));
        assert_eq!(
            life.does(numeric()).unwrap_err(),
            "Numeric dimensions require numeric values for active options."
        );
        life.does(Command::DeprecateOption("chc_a".into())).unwrap();
        life.does(numeric()).unwrap();
        let reactivate = |id: &str| Command::ReactivateOption(id.into());
        assert_eq!(
            life.does(reactivate("chc_a")).unwrap_err(),
            "Numeric dimensions require numeric values for options."
        );
        assert_eq!(life.does(reactivate("chc_b")).unwrap_err(), NOT_AN_OPTION);
        life.does(change("chc_a", json!({ "numericValue": 1 })))
            .unwrap();
        life.does(reactivate("chc_a")).unwrap();
        assert_eq!(life.now()["options"][0]["status"], "active");
    }

    #[test]
    fn a_dimension_goes_through_its_statuses_in_order() {
        let mut life = Life::new();
        life.does(create(json!({ "key": "a", "name": "A" })))
            .unwrap();
        life.does(add("chc_a", json!({}))).unwrap();
        let drafts = "Only draft dimensions can be activated.";
        let actives = "Only active dimensions can be deprecated.";
        let deprecated = "Only deprecated dimensions can be archived.";
        assert_eq!(life.does(Command::Deprecate).unwrap_err(), actives);
        assert_eq!(life.does(Command::Archive).unwrap_err(), deprecated);
        assert_eq!(life.does(Command::Activate).unwrap(), json!({}));
        assert_eq!(life.does(Command::Activate).unwrap_err(), drafts);
        assert_eq!(life.does(Command::Archive).unwrap_err(), deprecated);
        life.does(Command::Deprecate).unwrap();
        life.does(Command::Archive).unwrap();
        assert_eq!(life.now()["status"], "archived");
        for (command, told) in [
            (
                revise(json!({ "key": "a", "name": "A" })),
                "Archived dimensions cannot be revised.",
            ),
            (
                add("chc_b", json!({})),
                "Archived dimensions cannot add options.",
            ),
            (
                change("chc_a", json!({})),
                "Archived dimensions cannot revise options.",
            ),
            (
                Command::ReorderOptions(vec![]),
                "Archived dimensions cannot reorder options.",
            ),
        ] {
            assert_eq!(life.does(command).unwrap_err(), told);
        }
        // Its Options still change their status.
        life.does(Command::DeprecateOption("chc_a".into())).unwrap();
        life.does(Command::ReactivateOption("chc_a".into()))
            .unwrap();
    }

    #[test]
    fn a_condition_names_options_of_another_dimension_once() {
        let clause = |dimension: &str, options: &[&str]| Clause {
            dimension_id: dimension.into(),
            option_ids: options.iter().map(|id| id.to_string()).collect(),
        };
        let told = |clauses: &[Clause]| applicability("dim_1", clauses).unwrap_err().0;
        let own = "Option applicability cannot depend on the option's own dimension.";
        let none = "Option applicability clauses must name at least one option.";
        let twice = "Option applicability must be unique per referenced dimension.";
        assert_eq!(told(&[clause("dim_1", &[])]), own);
        assert_eq!(
            told(&[clause("dim_2", &[]), clause("dim_1", &["chc_1"])]),
            none
        );
        assert_eq!(
            told(&[clause("dim_2", &["chc_1"]), clause("dim_2", &["chc_2"])]),
            twice
        );
        let sorted = applicability(
            "dim_1",
            &[
                clause("dim_B", &["chc_1"]),
                clause("dim_a", &["chc_b", "chc_A", "chc_b"]),
            ],
        );
        assert_eq!(
            sorted.unwrap(),
            [
                clause("dim_a", &["chc_A", "chc_b"]),
                clause("dim_B", &["chc_1"])
            ]
        );
    }

    #[test]
    fn what_an_option_is_sent_with_is_checked_in_order() {
        let told = |about: Value| Wanted::sent("chc_1".into(), &about).unwrap_err().0;
        let list = "appliesWhen must be a list of applicability clauses.";
        assert_eq!(told(json!({ "appliesWhen": null })), list);
        assert_eq!(told(json!({ "appliesWhen": {} })), list);
        assert_eq!(
            told(json!({ "appliesWhen": [{ "dimensionId": " dim_1", "optionIds": [] }, 7] })),
            "appliesWhen[1].dimensionId must start with dim_."
        );
        assert_eq!(
            told(
                json!({ "appliesWhen": [{ "dimensionId": "dim_1", "optionIds": ["chc_1", null] }] })
            ),
            "appliesWhen[0].optionIds[1] must start with chc_."
        );
        assert_eq!(told(json!({ "numericValue": "1" })), "code must be text.");
        for none in [json!("1"), json!(true), json!([1])] {
            let about = json!({ "code": "a", "numericValue": none });
            assert_eq!(told(about), "numericValue must be a number.");
        }
        let number = |text: &str| {
            let about = format!(r#"{{ "code": "a", "numericValue": {text} }}"#);
            let about = serde_json::from_str(&about).unwrap();
            Wanted::sent("chc_1".into(), &about)
                .unwrap()
                .numeric_value
                .to_string()
        };
        for (given, kept) in [
            ("9.0", "9"),
            ("9.5", "9.5"),
            ("-0", "0"),
            ("12345678901234567890", "12345678901234567000"),
        ] {
            assert_eq!(number(given), kept);
        }
    }

    #[test]
    fn a_revision_of_an_option_may_say_what_it_expects() {
        let mut life = Life::new();
        life.does(create(json!({ "key": "a", "name": "A" })))
            .unwrap();
        let clause = |dimension: &str, options: &[&str]| json!({ "dimensionId": dimension, "optionIds": options });
        let clauses = json!([
            clause("dim_3", &["chc_1"]),
            clause("dim_2", &["chc_9", "chc_8"])
        ]);
        let label = json!({ "values": { "en": "Ten", "ja": "J" } });
        let about =
            json!({ "code": "10", "label": label, "numericValue": 10, "appliesWhen": clauses });
        life.does(add("chc_a", about.clone())).unwrap();
        life.does(add("chc_b", json!({ "code": "b" }))).unwrap();
        let is = |id: &str, expected: &Value| {
            let revise = change(id, json!({ "expected": expected }));
            revise.is_expected(life.0.as_ref()).unwrap()
        };
        assert!(is("chc_a", &about));
        let but = |name: &str, value: Value| {
            let mut about = about.clone();
            about[name] = value;
            is("chc_a", &about)
        };
        let reordered = json!([
            clause("dim_2", &["chc_8", "chc_9", "chc_8"]),
            clause("dim_3", &["chc_1"])
        ]);
        assert!(but("appliesWhen", reordered));
        assert!(but("code", " 10 ".into()));
        assert!(but("numericValue", json!(10.0)));
        let list = json!([{ "locale": "ja", "value": "J" }, { "locale": "en", "value": " Ten" }]);
        assert!(but("label", list));
        for (name, other) in [
            ("code", json!("9")),
            ("label", json!("Ten")),
            ("numericValue", json!(null)),
            ("numericValue", json!(9.5)),
            ("appliesWhen", json!([])),
            ("appliesWhen", json!([clause("dim_3", &["chc_1"])])),
        ] {
            assert!(!but(name, other), "{name}");
        }
        assert!(is("chc_b", &json!({ "code": "b", "label": "Label" })));
        assert!(!is(
            "chc_b",
            &json!({ "code": "b", "label": "Label", "numericValue": 0 })
        ));
        // One that is not there is refused as it always was, and so is one nobody expects anything of.
        assert!(is("chc_none", &about));
        assert!(
            change("chc_a", json!({}))
                .is_expected(life.0.as_ref())
                .unwrap()
        );
        assert!(
            change("chc_a", json!({ "expected": about }))
                .is_expected(None)
                .unwrap()
        );
    }

    #[test]
    fn what_an_older_option_never_said_is_as_expected() {
        let mut life = Life::new();
        life.does(create(json!({ "key": "a", "name": "A" })))
            .unwrap();
        let older =
            json!({ "optionId": "chc_a", "code": "a", "displayOrder": 0, "status": "active" });
        life.told(OPTION_ADDED, older);
        let is = |expected: Value| {
            let revise = change("chc_a", json!({ "expected": expected }));
            revise.is_expected(life.0.as_ref()).unwrap()
        };
        assert!(is(
            json!({ "code": "a", "label": "Any", "numericValue": null })
        ));
        assert!(!is(json!({ "code": "b", "label": "Any" })));
    }

    #[test]
    fn what_an_option_is_expected_to_be_is_checked_in_order() {
        let told = |expected: Value| {
            let about = json!({ "code": "a", "label": "A", "expected": expected });
            Wanted::sent("chc_1".into(), &about).unwrap_err().0
        };
        let list = "expected.appliesWhen must be a list of applicability clauses.";
        assert_eq!(told(json!({ "appliesWhen": null })), list);
        for none in [
            json!(null),
            json!("a"),
            json!([]),
            json!({ "code": 1, "numericValue": "1" }),
        ] {
            assert_eq!(told(none), "expected.code must be text.");
        }
        assert_eq!(
            told(json!({ "code": "a", "numericValue": "1", "label": { "values": { "e": "a" } } })),
            "expected.numericValue must be a number."
        );
        assert_eq!(
            told(json!({ "code": "a", "label": { "values": { "e": "a" } } })),
            "Locale codes must be valid BCP 47 language tags."
        );
    }

    #[test]
    fn an_event_that_cannot_follow_is_not_read() {
        let life = Life::numeric();
        let ids = json!({ "optionIds": ["chc_none"] });
        for (kind, payload) in [
            (CREATED, json!({})),
            (OPTIONS_REORDERED, ids),
            (OPTION_ADDED, json!({ "optionId": "chc_1" })),
            ("catalog.dimension.renamed", json!({})),
        ] {
            assert_eq!(
                Dimension::after(life.0.clone(), kind, &payload),
                None,
                "{kind}"
            );
            assert_eq!(Dimension::after(None, kind, &payload), None, "{kind}");
        }
    }
}
