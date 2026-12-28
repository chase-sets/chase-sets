//! What Components and Blueprints have in common: how they are described, and their rules about
//! Fields and Dimensions.

use crate::{
    Refused,
    command::{Status, read},
    dimensions::{Clause, clauses},
    must, order, sent, text,
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// What a record of either kind says before its rules.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Described {
    id: String,
    key: String,
    name: Value,
    pub description: Value,
    pub status: Status,
}

/// What a first event and a later revision say about one.
#[derive(Deserialize)]
struct Told {
    key: String,
    name: Value,
    description: Value,
}

impl Described {
    /// A record by its first event, which has its id as `id`.
    pub fn first(payload: &Value, id: &str) -> Option<Self> {
        let Told {
            key,
            name,
            description,
        } = read(payload)?;
        Some(Self {
            id: payload.get(id)?.as_str()?.to_owned(),
            key,
            name,
            description,
            status: Status::Draft,
        })
    }

    pub fn revise(&mut self, payload: &Value) -> Option<()> {
        let told: Told = read(payload)?;
        (self.key, self.name, self.description) = (told.key, told.name, told.description);
        Some(())
    }
}

/// What a caller writes about one. A description that is not there is None.
#[derive(Clone, Debug)]
pub struct About {
    key: String,
    name: Value,
    pub description: Option<Value>,
}

impl About {
    pub fn sent(body: &Value) -> Result<Self, Refused> {
        let name = text::localized(body.get("name"))?;
        let description = body.get("description");
        let description = description.map(|given| text::localized(Some(given)));
        Ok(Self {
            description: description.transpose()?,
            key: sent::text(body, "key")?,
            name,
        })
    }

    /// What an event says. A description nobody wrote is an empty one.
    pub fn payload(self) -> Result<Value, Refused> {
        Ok(json!({
            "key": self.key,
            "name": text::with_english(self.name)?,
            "description": self.description.map_or_else(|| text::localized(None), Ok)?,
        }))
    }
}

/// Whether the items of a kind have a Field, and whether they have to. An event that does not say
/// the latter does not say it in an answer either.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldRule {
    pub field_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
}

/// Which Options of a Dimension there are to choose from, and when.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DimensionRule {
    pub dimension_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    required: Option<bool>,
    allowed_option_ids: Vec<String>,
    #[serde(default, deserialize_with = "or_none")]
    applies_when: Vec<Clause>,
}

fn or_none<'de, D: Deserializer<'de>>(from: D) -> Result<Vec<Clause>, D::Error> {
    Ok(Option::deserialize(from)?.unwrap_or_default())
}

fn required(sent: &Value, at: &str) -> Result<Option<bool>, Refused> {
    let required = sent.get("required").and_then(Value::as_bool);
    let told = || Refused(format!("{at}required must be true or false."));
    required.map(Some).ok_or_else(told)
}

impl FieldRule {
    /// `at` is where in a body the rule is.
    pub fn sent(sent: &Value, at: &str) -> Result<Self, Refused> {
        let field = sent.get("fieldId").and_then(Value::as_str);
        Ok(Self {
            field_id: sent::id(field, "fld", &format!("{at}fieldId"))?,
            required: required(sent, at)?,
        })
    }
}

impl DimensionRule {
    pub fn sent(sent: &Value, at: &str) -> Result<Self, Refused> {
        let dimension = sent.get("dimensionId").and_then(Value::as_str);
        let applies = sent::given(sent, "appliesWhen");
        let applies = applies.map(|given| clauses(given, &format!("{at}appliesWhen")));
        let options = sent.get("allowedOptionIds");
        Ok(Self {
            dimension_id: sent::id(dimension, "dim", &format!("{at}dimensionId"))?,
            allowed_option_ids: sent::ids(options, "chc", &format!("{at}allowedOptionIds"))?,
            required: required(sent, at)?,
            applies_when: applies.transpose()?.unwrap_or_default(),
        })
    }

    /// Whether it allows what `was` did, on the same terms, and perhaps more Options. A rule without
    /// Options allows all of them, so naming some would take others away. An older event does not
    /// say that a Dimension is optional.
    pub fn allows_all_that(&self, was: &Self) -> bool {
        let now = &self.allowed_option_ids;
        let is_open = was.allowed_option_ids.is_empty();
        self.dimension_id == was.dimension_id
            && self.required == Some(was.required.unwrap_or(false))
            && self.applies_when == was.applies_when
            && is_open == now.is_empty()
            && was.allowed_option_ids.iter().all(|id| now.contains(id))
    }

    /// Whether it names an Option.
    pub fn allows_any(&self) -> bool {
        !self.allowed_option_ids.is_empty()
    }

    /// Whether it names more Options than `was`. Both are normal ones.
    pub fn allows_more_than(&self, was: &Self) -> bool {
        self.allowed_option_ids.len() > was.allowed_option_ids.len()
    }

    /// `normalizeDimensionRule`
    pub fn normal(self) -> Result<Self, Refused> {
        let Self {
            dimension_id,
            required,
            allowed_option_ids,
            applies_when,
        } = self;
        for clause in &applies_when {
            must(
                clause.dimension_id != dimension_id,
                "Dimension rules cannot depend on their own dimension.",
            )?;
        }
        let applies_when = applies_when.into_iter().map(|clause| Clause {
            option_ids: order::sorted_unique(clause.option_ids),
            ..clause
        });
        Ok(Self {
            applies_when: sorted(
                applies_when.collect(),
                |clause: &Clause| &clause.dimension_id,
                "Dimension rule applicability must be unique per referenced dimension.",
            )?,
            allowed_option_ids: order::sorted_unique(allowed_option_ids),
            dimension_id,
            required,
        })
    }
}

/// `normalizeFieldRules`. `one` is what a caller is told the record is.
pub fn field_rules(one: &str, rules: Vec<FieldRule>) -> Result<Vec<FieldRule>, Refused> {
    let told = format!("{one} field rules must be unique per field.");
    sorted(rules, |rule| &rule.field_id, &told)
}

/// `normalizeDimensionRules`
pub fn dimension_rules(
    one: &str,
    rules: Vec<DimensionRule>,
) -> Result<Vec<DimensionRule>, Refused> {
    let rules = rules.into_iter().map(DimensionRule::normal);
    let told = format!("{one} dimension rules must be unique per dimension.");
    sorted(
        rules.collect::<Result<_, _>>()?,
        |rule| &rule.dimension_id,
        &told,
    )
}

fn sorted<T>(mut all: Vec<T>, id: impl Fn(&T) -> &str, told: &str) -> Result<Vec<T>, Refused> {
    let mut seen = HashSet::new();
    must(all.iter().all(|one| seen.insert(id(one))), told)?;
    drop(seen);
    all.sort_by(|left, right| order::compare(id(left), id(right)));
    Ok(all)
}

/// The rules a body has as `name`, each read by `one`, which is told where it is.
pub fn sent_rules<T>(
    body: &Value,
    name: &str,
    one: impl Fn(&Value, &str) -> Result<T, Refused>,
) -> Result<Vec<T>, Refused> {
    let rules = body.get(name).and_then(Value::as_array);
    let rules = rules.ok_or_else(|| Refused(format!("{name} must be a list of rules.")))?;
    let rules = rules.iter().enumerate();
    rules
        .map(|(at, rule)| one(rule, &format!("{name}[{at}].")))
        .collect()
}

/// An event that says nothing but its kind.
pub fn nothing() -> Value {
    Value::Object(Map::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_are_sorted_and_name_each_thing_once() {
        let rule = |id: &str| FieldRule {
            field_id: id.into(),
            required: Some(true),
        };
        let sorted = field_rules("Component", ["fld_b", "fld_B", "fld_a"].map(rule).to_vec());
        let sorted: Vec<_> = sorted
            .unwrap()
            .into_iter()
            .map(|rule| rule.field_id)
            .collect();
        assert_eq!(sorted, ["fld_a", "fld_b", "fld_B"]);
        let twice = field_rules("Blueprint", ["fld_a", "fld_b", "fld_a"].map(rule).to_vec());
        let told = "Blueprint field rules must be unique per field.";
        assert_eq!(twice.unwrap_err().0, told);
    }

    fn a_rule(applies: Value) -> Result<Vec<DimensionRule>, Refused> {
        let rule = json!({
            "dimensionId": " dim_a ", "required": false, "allowedOptionIds": ["chc_2", " chc_1", "chc_2"],
            "appliesWhen": applies, "more": 1,
        });
        let sent = json!({ "dimensionRules": [rule] });
        let rules = sent_rules(&sent, "dimensionRules", DimensionRule::sent)?;
        dimension_rules("Component", rules)
    }

    #[test]
    fn a_dimension_rule_is_written_in_one_way() {
        let applies = json!([
            { "dimensionId": "dim_c", "optionIds": [] },
            { "dimensionId": "dim_b", "optionIds": ["chc_9", "chc_8", "chc_9"] },
        ]);
        let rules = serde_json::to_string(&a_rule(applies).unwrap()).unwrap();
        assert_eq!(
            rules,
            r#"[{"dimensionId":"dim_a","required":false,"allowedOptionIds":["chc_1","chc_2"],"appliesWhen":[{"dimensionId":"dim_b","optionIds":["chc_8","chc_9"]},{"dimensionId":"dim_c","optionIds":[]}]}]"#
        );
        assert!(a_rule(json!(null)).unwrap()[0].applies_when.is_empty());
    }

    #[test]
    fn a_condition_names_another_dimension_and_each_once() {
        let on = |id: &str| json!({ "dimensionId": id, "optionIds": ["chc_1"] });
        let told = |applies: Value| a_rule(applies).unwrap_err().0;
        assert_eq!(
            told(json!([on("dim_b"), on("dim_b"), on("dim_a")])),
            "Dimension rules cannot depend on their own dimension."
        );
        assert_eq!(
            told(json!([on("dim_b"), on(" dim_b")])),
            "Dimension rule applicability must be unique per referenced dimension."
        );
        assert_eq!(
            told(json!({})),
            "dimensionRules[0].appliesWhen must be a list of applicability clauses."
        );
        assert_eq!(
            told(json!([on("dim_b"), on("fld_1")])),
            "dimensionRules[0].appliesWhen[1].dimensionId must start with dim_."
        );
        let one = a_rule(json!([])).unwrap();
        let twice = [one.clone(), one].concat();
        let told = "Component dimension rules must be unique per dimension.";
        assert_eq!(dimension_rules("Component", twice).unwrap_err().0, told);
    }

    #[test]
    fn what_a_rule_lacks_is_told_with_its_place() {
        let field = |rules: Value| {
            let sent = json!({ "fieldRules": rules });
            sent_rules(&sent, "fieldRules", FieldRule::sent)
                .unwrap_err()
                .0
        };
        for none in [json!(null), json!({}), json!("fld_1")] {
            assert_eq!(field(none), "fieldRules must be a list of rules.");
        }
        let one = json!({ "fieldId": "fld_1", "required": true });
        assert_eq!(
            field(json!([one, null])),
            "fieldRules[1].fieldId must start with fld_."
        );
        for none in [json!(null), json!("true"), json!(1)] {
            assert_eq!(
                field(json!([{ "fieldId": "fld_1", "required": none }])),
                "fieldRules[0].required must be true or false."
            );
        }
        let half = json!({ "dimensionId": "dim_1", "required": true });
        assert_eq!(
            DimensionRule::sent(&half, "").unwrap_err().0,
            "allowedOptionIds must start with chc_."
        );
    }

    #[test]
    fn an_older_rule_lacks_what_nobody_had_said() {
        let old = json!({ "dimensionId": "dim_1", "allowedOptionIds": [], "appliesWhen": null });
        let rule: DimensionRule = read(&old).unwrap();
        assert_eq!(
            serde_json::to_string(&rule).unwrap(),
            r#"{"dimensionId":"dim_1","allowedOptionIds":[],"appliesWhen":[]}"#
        );
        for (required, is_the_same) in [(Some(false), true), (Some(true), false), (None, false)] {
            let now = DimensionRule {
                required,
                ..rule.clone()
            };
            assert_eq!(now.allows_all_that(&rule), is_the_same);
        }
        let rule: FieldRule = read(&json!({ "fieldId": "fld_1" })).unwrap();
        assert_eq!(
            serde_json::to_string(&rule).unwrap(),
            r#"{"fieldId":"fld_1"}"#
        );
    }
}
