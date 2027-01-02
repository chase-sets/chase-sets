//! A published item may gain products. It may not lose any or change their identities.
//! Read the two streams, not a projection that might not show their latest choices.
use serde_json::Value;
use std::collections::BTreeSet;

pub const INCOMPATIBLE: &str = "A published item can only move to an active blueprint that adds options without changing or removing any existing choices.";
pub const CLOSED: &str = "Only draft or published items can change blueprint.";

/// The proof is tied to both ids. A job's preview is not proof at command time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Extension {
    from: String,
    to: String,
}

impl Extension {
    pub fn proves(&self, from: Option<&str>, to: &str) -> bool {
        Some(self.from.as_str()) == from && self.to == to
    }
}

#[derive(Default)]
pub struct Blueprint {
    id: String,
    active: bool,
    components: BTreeSet<String>,
    fields: Vec<Value>,
    dimensions: Vec<Value>,
    order: Vec<Value>,
}

impl Blueprint {
    /// Only structural events matter. Their lists are normalized at authoring.
    pub fn read<'a>(events: impl Iterator<Item = (&'a str, &'a Value)>) -> Option<Self> {
        let mut now = Self::default();
        for (kind, data) in events {
            match kind {
                "catalog.blueprint.created" => now.id = data["blueprintId"].as_str()?.to_owned(),
                "catalog.blueprint.revised" => (),
                "catalog.blueprint.component-attached" => {
                    now.components
                        .insert(data["componentId"].as_str()?.to_owned());
                }
                "catalog.blueprint.component-detached" => {
                    now.components.remove(data["componentId"].as_str()?);
                }
                "catalog.blueprint.fields-set" => {
                    now.fields = data["fieldRules"].as_array()?.clone()
                }
                "catalog.blueprint.dimensions-set" => {
                    now.dimensions = data["dimensionRules"].as_array()?.clone();
                    now.order
                        .retain(|id| now.dimensions.iter().any(|d| d["dimensionId"] == *id));
                }
                "catalog.blueprint.product-resolution-rules-set" => {
                    now.order = data["canonicalDimensionOrder"].as_array()?.clone();
                }
                "catalog.blueprint.published" => now.active = true,
                "catalog.blueprint.deprecated" | "catalog.blueprint.archived" => now.active = false,
                _ => return None,
            }
        }
        now.active.then_some(now)
    }

    pub fn extension(&self, next: &Self, from: &str, to: &str) -> Option<Extension> {
        if from == to
            || self.id != from
            || next.id != to
            || self.components != next.components
            || self.fields != next.fields
            || self.order != next.order
            || self.dimensions.len() != next.dimensions.len()
        {
            return None;
        }
        let mut added = false;
        for (was, rule) in self.dimensions.iter().zip(&next.dimensions) {
            let before = was["allowedOptionIds"].as_array()?;
            let after = rule["allowedOptionIds"].as_array()?;
            // A rule naming no options already permits all of them.
            if was["dimensionId"].as_str()? != rule["dimensionId"].as_str()?
                || was["required"].as_bool().unwrap_or(false)
                    != rule["required"].as_bool().unwrap_or(false)
                || was["appliesWhen"].as_array().map_or(&[][..], Vec::as_slice)
                    != rule["appliesWhen"]
                        .as_array()
                        .map_or(&[][..], Vec::as_slice)
                || before.is_empty() != after.is_empty()
                || !before.iter().all(|option| after.contains(option))
            {
                return None;
            }
            added |= after.len() > before.len();
        }
        added.then(|| Extension {
            from: from.into(),
            to: to.into(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_extension_is_one_way_and_preserves_structure() {
        let read = |id: &str, options: Value| {
            let facts = [
                ("catalog.blueprint.created", json!({"blueprintId": id})),
                (
                    "catalog.blueprint.dimensions-set",
                    json!({"dimensionRules": [
                        {"dimensionId": "form", "allowedOptionIds": options, "required": true}
                    ]}),
                ),
                (
                    "catalog.blueprint.product-resolution-rules-set",
                    json!({"canonicalDimensionOrder": ["form"]}),
                ),
                ("catalog.blueprint.published", json!({})),
            ];
            let events = facts.iter().map(|(kind, value)| (*kind, value));
            assert!(Blueprint::read(events.clone().take(3)).is_none());
            assert!(
                Blueprint::read(
                    events
                        .clone()
                        .chain([("catalog.blueprint.archived", &Value::Null)])
                )
                .is_none()
            );
            Blueprint::read(events).unwrap()
        };
        let before = read("a", json!(["raw", "slab"]));
        let wider = || read("b", json!(["raw", "slab", "wrapped"]));
        let proof = before.extension(&wider(), "a", "b").unwrap();
        assert!(proof.proves(Some("a"), "b"));
        assert!(!proof.proves(Some("c"), "b"));
        assert!(wider().extension(&before, "b", "a").is_none());
        for change in 0..6 {
            let mut next = wider();
            match change {
                0 => next.fields.push(json!({"fieldId":"name"})),
                1 => {
                    next.components.insert("extra".into());
                }
                2 => next.order.clear(),
                3 => next.dimensions[0]["dimensionId"] = "other".into(),
                4 => next.dimensions[0]["required"] = false.into(),
                _ => next.dimensions[0]["appliesWhen"] = json!([{"dimensionId":"other"}]),
            }
            assert!(before.extension(&next, "a", "b").is_none());
        }
    }
}
