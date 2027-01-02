//! A published item may gain products. It may not lose any or change their identities.
//! Read the two streams, not a projection that might not show their latest choices.
use serde_json::Value;
use std::collections::BTreeSet;

pub const INCOMPATIBLE: &str = "A published item can only move to an active blueprint that adds options without changing or removing any existing choices.";
pub const CLOSED: &str = "Only draft or published items can change blueprint.";
pub const SAME: &str = "Catalog Item already uses that blueprint.";
pub const SIZES: &str =
    "The new blueprint needs size profiles for every product the current blueprint covers.";

/// See keepsMeasureCoverage. A profile with fewer requirements covers the old one.
pub const MISSING_SIZE: &str = "SELECT 1 AS missing
     FROM catalog_product_measure_profiles AS source
     WHERE source.status IN ('active', 'active-by-field') AND source.match_blueprint_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM catalog_product_measure_profiles AS destination
         WHERE destination.status IN ('active', 'active-by-field')
           AND (destination.match_blueprint_id = $2 OR destination.match_blueprint_id IS NULL)
           AND source.match_category_ids @> destination.match_category_ids
           AND source.match_field_values @> destination.match_field_values
           AND source.match_selected_options @> destination.match_selected_options
       ) LIMIT 1";

/// The proof is tied to both ids. A job's preview is not proof at command time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Extension {
    from: String,
    to: String,
    sizes: bool,
}

impl Extension {
    pub fn with_sizes(mut self, covered: bool) -> Self {
        self.sizes = covered;
        self
    }

    pub fn refusal(proof: Option<&Self>, from: Option<&str>, to: &str) -> Option<&'static str> {
        if from == Some(to) {
            return Some(SAME);
        }
        match proof {
            Some(p) if Some(p.from.as_str()) == from && p.to == to => (!p.sizes).then_some(SIZES),
            _ => Some(INCOMPATIBLE),
        }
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
        (!now.id.is_empty()).then_some(now)
    }

    /// Imports may follow the same line through independently edited or deprecated Blueprints.
    pub fn same_import_line(&self, next: &Self, from: &str, to: &str) -> bool {
        fn fields(bp: &Blueprint) -> BTreeSet<&str> {
            bp.fields
                .iter()
                .filter_map(|f| f["fieldId"].as_str())
                .collect()
        }
        self.id == from
            && next.id == to
            && self.components == next.components
            && fields(self) == fields(next)
            && self.order == next.order
            && self
                .dimensions
                .iter()
                .map(|r| &r["dimensionId"])
                .eq(next.dimensions.iter().map(|r| &r["dimensionId"]))
    }

    pub fn extension(&self, next: &Self, from: &str, to: &str) -> Option<Extension> {
        if !self.active
            || !next.active
            || from == to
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
            sizes: false,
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
            assert!(!Blueprint::read(events.clone().take(3)).unwrap().active);
            assert!(
                !Blueprint::read(
                    events
                        .clone()
                        .chain([("catalog.blueprint.archived", &Value::Null)])
                )
                .unwrap()
                .active
            );
            Blueprint::read(events).unwrap()
        };
        let before = read("a", json!(["raw", "slab"]));
        let mut another = read("b", json!(["raw", "slab"]));
        another.components.insert("other".into());
        assert!(!before.same_import_line(&another, "a", "b"));
        let wider = || read("b", json!(["raw", "slab", "wrapped"]));
        let proof = before.extension(&wider(), "a", "b").unwrap();
        assert_eq!(
            Extension::refusal(Some(&proof), Some("a"), "b"),
            Some(SIZES)
        );
        let proof = proof.with_sizes(true);
        assert_eq!(Extension::refusal(Some(&proof), Some("a"), "b"), None);
        assert_eq!(
            Extension::refusal(Some(&proof), Some("c"), "b"),
            Some(INCOMPATIBLE)
        );
        assert_eq!(Extension::refusal(None, Some("b"), "b"), Some(SAME));
        let mut old = read("a", json!(["raw", "slab", "company"]));
        let mut moved = wider();
        old.fields.push(json!({"fieldId":"name","required":true}));
        moved
            .fields
            .push(json!({"fieldId":"name","required":false}));
        assert!(old.same_import_line(&moved, "a", "b"));
        old.active = false;
        assert!(old.same_import_line(&moved, "a", "b"));
        moved.fields.clear();
        assert!(!old.same_import_line(&moved, "a", "b"));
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
