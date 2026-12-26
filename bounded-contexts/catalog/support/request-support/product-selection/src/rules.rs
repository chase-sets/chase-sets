//! `resolveProduct` and the parsers of what it reads.

use crate::{Product, Selected};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Holds when the Dimension has one of these Options.
#[derive(Debug, Eq, PartialEq)]
struct Clause {
    dimension: String,
    options: Vec<String>,
}

#[derive(Debug, Eq, PartialEq)]
struct Rule {
    dimension: String,
    required: bool,
    /// Empty allows any.
    allowed: Vec<String>,
    applies_when: Vec<Clause>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Blueprint {
    rules: Vec<Rule>,
    order: Vec<String>,
}

/// An Option that can be chosen only when every clause holds for the rest of the choice.
#[derive(Debug, Eq, PartialEq)]
pub struct Applicability {
    dimension: String,
    option: String,
    applies_when: Vec<Clause>,
}

type Choice<'a> = HashMap<&'a str, &'a str>;

fn texts(value: &Value) -> Option<Vec<String>> {
    value
        .as_array()?
        .iter()
        .map(|text| text.as_str().map(str::to_owned))
        .collect()
}

fn id(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

fn clauses(value: &Value) -> Option<Vec<Clause>> {
    value
        .as_array()?
        .iter()
        .map(|clause| {
            Some(Clause {
                dimension: clause.get("dimensionId")?.as_str()?.to_owned(),
                options: texts(clause.get("optionIds")?)?,
            })
        })
        .collect()
}

fn all_hold(clauses: &[Clause], choice: &Choice<'_>) -> bool {
    clauses.iter().all(|clause| {
        choice
            .get(clause.dimension.as_str())
            .is_some_and(|chosen| clause.options.iter().any(|option| option == chosen))
    })
}

impl Applicability {
    pub fn parse(dimension: &str, option: &str, applies_when: &Value) -> Option<Self> {
        (!dimension.is_empty() && !option.is_empty()).then_some(())?;
        Some(Self {
            dimension: dimension.to_owned(),
            option: option.to_owned(),
            applies_when: clauses(applies_when)?,
        })
    }
}

impl Blueprint {
    pub fn parse(rules: &Value, order: &Value) -> Option<Self> {
        let rule = |rule: &Value| {
            Some(Rule {
                dimension: id(rule.get("dimensionId")?)?,
                required: rule.get("required")?.as_bool()?,
                allowed: texts(rule.get("allowedOptionIds")?)?,
                applies_when: rule.get("appliesWhen").map_or(Some(Vec::new()), clauses)?,
            })
        };
        Some(Self {
            rules: rules.as_array()?.iter().map(rule).collect::<Option<_>>()?,
            order: order.as_array()?.iter().map(id).collect::<Option<_>>()?,
        })
    }

    /// Each Dimension once in the rules and once in the order.
    fn is_ordered(&self) -> bool {
        let ruled: HashSet<&str> = self
            .rules
            .iter()
            .map(|rule| rule.dimension.as_str())
            .collect();
        let ordered: HashSet<&str> = self.order.iter().map(String::as_str).collect();
        ruled.len() == self.rules.len() && ordered.len() == self.order.len() && ruled == ordered
    }

    /// None when no Product of this Blueprint has these options.
    pub fn product(
        &self,
        item: &str,
        options: &[Selected],
        applicability: &[Applicability],
    ) -> Option<Product> {
        let choice: Choice<'_> = options
            .iter()
            .map(|option| (option.dimension_id.as_str(), option.option_id.as_str()))
            .collect();
        let fits = |rule: &Rule| match choice.get(rule.dimension.as_str()) {
            Some(chosen) => {
                all_hold(&rule.applies_when, &choice)
                    && (rule.allowed.is_empty() || rule.allowed.iter().any(|one| one == chosen))
            }
            None => !rule.required || !all_hold(&rule.applies_when, &choice),
        };
        let applies = |one: &Applicability| {
            choice.get(one.dimension.as_str()) != Some(&one.option.as_str())
                || all_hold(&one.applies_when, &choice)
        };
        let known = |dimension: &&str| self.rules.iter().any(|rule| rule.dimension == **dimension);
        let is_product = self.is_ordered()
            && choice.len() == options.len()
            && self.rules.iter().all(fits)
            && choice.keys().all(known)
            && applicability.iter().all(applies);
        is_product.then(|| {
            // An omitted Dimension keeps its place in the id, and is not a choice.
            let part = |dimension: &String| {
                let chosen = choice.get(dimension.as_str()).unwrap_or(&"-");
                format!("{dimension}:{chosen}")
            };
            let key: Vec<_> = self.order.iter().map(part).collect();
            Product {
                id: format!("{item}::{}", key.join("|")),
                options: self
                    .order
                    .iter()
                    .filter_map(|dimension| {
                        Some(Selected {
                            dimension_id: dimension.clone(),
                            option_id: (*choice.get(dimension.as_str())?).to_owned(),
                        })
                    })
                    .collect(),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chosen(options: &[(&str, &str)]) -> Vec<Selected> {
        options
            .iter()
            .map(|(dimension, option)| Selected {
                dimension_id: (*dimension).to_owned(),
                option_id: (*option).to_owned(),
            })
            .collect()
    }

    /// A raw card has a condition, a graded one a company and a grade, and either may be signed.
    fn card() -> Blueprint {
        let when = |form: &str| json!([{ "dimensionId": "form", "optionIds": [form] }]);
        Blueprint::parse(
            &json!([
                { "dimensionId": "form", "required": true, "allowedOptionIds": ["raw", "graded"] },
                { "dimensionId": "condition", "required": true, "allowedOptionIds": ["nm", "lp"], "appliesWhen": when("raw") },
                { "dimensionId": "company", "required": true, "allowedOptionIds": [], "appliesWhen": when("graded") },
                { "dimensionId": "signed", "required": false, "allowedOptionIds": ["yes"], "more": 1 },
            ]),
            &json!(["condition", "form", "company", "signed"]),
        )
        .unwrap()
    }

    #[test]
    fn a_choice_names_a_product_in_the_blueprints_order() {
        let product = card()
            .product(
                "itm_1",
                &chosen(&[("form", "raw"), ("condition", "nm")]),
                &[],
            )
            .unwrap();
        assert_eq!(
            product.id,
            "itm_1::condition:nm|form:raw|company:-|signed:-"
        );
        assert_eq!(
            product.options,
            chosen(&[("condition", "nm"), ("form", "raw")])
        );
        let product = card()
            .product(
                "itm_1",
                &chosen(&[("signed", "yes"), ("company", "any"), ("form", "graded")]),
                &[],
            )
            .unwrap();
        assert_eq!(
            product.id,
            "itm_1::condition:-|form:graded|company:any|signed:yes"
        );
    }

    #[test]
    fn a_choice_the_blueprint_does_not_allow_names_none() {
        for options in [
            &[][..],
            &[("form", "raw")],
            &[("form", "raw"), ("condition", "mp")],
            &[("form", "raw"), ("condition", "nm"), ("company", "psa")],
            &[("form", "raw"), ("condition", "nm"), ("other", "x")],
            &[("form", "raw"), ("condition", "nm"), ("condition", "nm")],
            &[("form", "raw"), ("condition", "nm"), ("signed", "no")],
            &[("condition", "nm")],
        ] {
            assert_eq!(
                card().product("itm_1", &chosen(options), &[]),
                None,
                "{options:?}"
            );
        }
    }

    #[test]
    fn an_option_with_clauses_needs_them_only_when_it_is_chosen() {
        let clauses = json!([{ "dimensionId": "form", "optionIds": ["graded"] }]);
        let signed = [Applicability::parse("signed", "yes", &clauses).unwrap()];
        let raw = [("form", "raw"), ("condition", "nm")];
        assert!(card().product("itm_1", &chosen(&raw), &signed).is_some());
        let signed_raw = chosen(&[raw[0], raw[1], ("signed", "yes")]);
        assert_eq!(card().product("itm_1", &signed_raw, &signed), None);
        let graded = chosen(&[("form", "graded"), ("company", "psa"), ("signed", "yes")]);
        assert!(card().product("itm_1", &graded, &signed).is_some());
    }

    #[test]
    fn the_order_must_name_each_dimension_once() {
        let rule = json!({ "dimensionId": "finish", "required": false, "allowedOptionIds": [] });
        let resolves = |rules: Value, order: Value| {
            Blueprint::parse(&rules, &order)
                .unwrap()
                .product("itm_1", &[], &[])
                .is_some()
        };
        assert!(resolves(json!([]), json!([])));
        assert!(resolves(json!([rule]), json!(["finish"])));
        assert!(!resolves(json!([rule]), json!([])));
        assert!(!resolves(json!([rule]), json!(["other"])));
        assert!(!resolves(json!([rule, rule]), json!(["finish", "finish"])));
        assert!(!resolves(json!([rule]), json!(["finish", "finish"])));
    }

    #[test]
    fn rules_of_another_shape_are_not_read() {
        let rule = |change: Value| {
            let mut rule =
                json!({ "dimensionId": "finish", "required": true, "allowedOptionIds": ["foil"] });
            for (key, value) in change.as_object().unwrap() {
                rule[key] = value.clone();
            }
            json!([rule])
        };
        let good = rule(json!({}));
        assert!(Blueprint::parse(&good, &json!(["finish"])).is_some());
        for (rules, order) in [
            (
                json!([{ "dimensionId": "finish", "required": true }]),
                json!(["finish"]),
            ),
            (good.clone(), json!([3])),
            (good.clone(), json!([""])),
            (good.clone(), Value::Null),
            (json!({}), json!([])),
            (json!([null]), json!(["finish"])),
            (rule(json!({ "dimensionId": "" })), json!([""])),
            (rule(json!({ "dimensionId": 3 })), json!(["finish"])),
            (rule(json!({ "required": "false" })), json!(["finish"])),
            (
                rule(json!({ "allowedOptionIds": "foil" })),
                json!(["finish"]),
            ),
            (rule(json!({ "allowedOptionIds": [3] })), json!(["finish"])),
            (rule(json!({ "appliesWhen": null })), json!(["finish"])),
            (rule(json!({ "appliesWhen": [null] })), json!(["finish"])),
            (
                rule(json!({ "appliesWhen": [{ "dimensionId": "kind" }] })),
                json!(["finish"]),
            ),
        ] {
            assert_eq!(Blueprint::parse(&rules, &order), None, "{rules} {order}");
        }
        let clause = |clause: Value| Applicability::parse("grade", "ten", &json!([clause]));
        assert!(clause(json!({ "dimensionId": "", "optionIds": [] })).is_some());
        assert!(clause(json!({ "dimensionId": 3, "optionIds": [] })).is_none());
        assert!(clause(json!({ "dimensionId": "company", "optionIds": [3] })).is_none());
        assert!(Applicability::parse("grade", "ten", &json!({})).is_none());
        assert!(Applicability::parse("", "ten", &json!([])).is_none());
    }
}
