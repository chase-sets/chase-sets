//! What a change to one Product Measure Profile does to the active Catalog Items:
//! `product-measures/read-model/profile-impact.ts`. An item counts once however many Products it has.

use crate::{Refused, Stop, must};
use chase_sets_api_mounts::{Failed, rows::unread};
use chase_sets_catalog_measure_resolution_runner::{Item, Product, products};
use chase_sets_event_store::{Param, Session, Type};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

/// Items that no profile can tell apart are read as one group.
const GROUPS: &str = "SELECT grouped.*,
  COALESCE(blueprint.dimension_rules, '[]'::jsonb) AS dimension_rules,
  COALESCE(blueprint.canonical_dimension_order, '[]'::jsonb) AS canonical_dimension_order,
  COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'dimensionId', option.dimension_id,
        'optionId', option.option_id,
        'appliesWhen', option.applies_when
      ) ORDER BY option.dimension_id, option.option_id
    )
    FROM catalog_dimension_options AS option
    WHERE option.applies_when <> '[]'::jsonb
      AND blueprint.dimension_rules @> jsonb_build_array(jsonb_build_object('dimensionId', option.dimension_id))
  ), '[]'::jsonb) AS option_applicability
FROM (
  SELECT item.blueprint_id, categories.category_ids, fields.field_values, count(*)::int AS items
  FROM catalog_items AS item
  CROSS JOIN LATERAL (
    SELECT COALESCE(jsonb_agg(category ORDER BY category), '[]'::jsonb) AS category_ids
    FROM jsonb_array_elements_text(item.category_ids) AS category
    WHERE category = ANY($2::text[])
  ) AS categories
  CROSS JOIN LATERAL (
    SELECT COALESCE(jsonb_agg(field ORDER BY field), '[]'::jsonb) AS field_values
    FROM jsonb_array_elements(item.field_values) AS stored
    CROSS JOIN LATERAL jsonb_build_object('fieldId', stored -> 'fieldId', 'value', stored -> 'value') AS field
    WHERE $3::text::jsonb @> jsonb_build_array(field)
  ) AS fields
  WHERE item.status = 'active' AND ($1::text[] IS NULL OR item.blueprint_id = ANY($1::text[]))
  GROUP BY item.blueprint_id, categories.category_ids, fields.field_values
) AS grouped
JOIN catalog_blueprints AS blueprint
  ON blueprint.blueprint_id = grouped.blueprint_id";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    dimension_id: String,
    option_id: String,
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldValue {
    field_id: String,
    value: String,
}

/// A stored profile, as far as it says what it matches.
#[derive(Debug, Deserialize)]
pub struct Row {
    pub profile_id: String,
    pub key: String,
    pub name: String,
    status: String,
    match_blueprint_id: Option<String>,
    match_category_ids: Vec<String>,
    match_selected_options: Vec<Choice>,
    match_field_values: Vec<FieldValue>,
    precedence: i64,
}

impl Row {
    fn named(&self) -> Map<String, Value> {
        let named = json!({ "profileId": self.profile_id, "key": self.key, "name": self.name });
        named.as_object().cloned().unwrap_or_default()
    }

    /// `profileMatches`
    fn matches(&self, group: &Group, product: &Product) -> bool {
        let blueprint = self.match_blueprint_id.as_ref();
        let blueprint = blueprint.filter(|id| !id.is_empty());
        matches!(self.status.as_str(), "active" | "active-by-field")
            && blueprint.is_none_or(|id| *id == group.item.blueprint)
            && (self.match_category_ids.iter()).all(|id| group.categories.contains(id))
            && (self.match_field_values.iter()).all(|field| group.fields.contains(field))
            && self.match_selected_options.iter().all(|option| {
                let mut selected = product.selected.iter();
                selected.any(|(dimension, chosen)| {
                    (dimension, chosen) == (&option.dimension_id, &option.option_id)
                })
            })
    }
}

/// Items that every profile matches alike.
struct Group {
    item: Item,
    categories: Vec<String>,
    fields: Vec<FieldValue>,
    items: i64,
}

impl Group {
    fn read(mut row: Map<String, Value>) -> Option<Self> {
        let mut take = |name: &str| row.remove(name);
        let (categories, fields) = (take("category_ids")?, take("field_values")?);
        // A value that is no text is none a profile can match.
        let told = fields.as_array()?.iter();
        let told = told.filter_map(|field| FieldValue::deserialize(field).ok());
        Some(Self {
            categories: Vec::deserialize(&categories).ok()?,
            fields: told.collect(),
            items: take("items")?.as_i64()?,
            item: Item {
                id: String::new(),
                blueprint: take("blueprint_id")?.as_str()?.to_owned(),
                categories,
                fields,
                rules: take("dimension_rules")?,
                order: take("canonical_dimension_order")?,
                applicability: take("option_applicability")?,
            },
        })
    }
}

/// Items whose Products another profile sizes from now on.
#[derive(Debug, PartialEq, Serialize)]
struct Move {
    from: Map<String, Value>,
    to: Map<String, Value>,
    items: i64,
}

/// `ProductMeasureProfileImpact`
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Impact {
    /// Items with a Product that the profile matches, whether or not another profile sizes it.
    matched_items: i64,
    items_gaining_measure: i64,
    items_losing_measure: i64,
    /// The other profiles that match the same Products.
    also_matched_by: Vec<Map<String, Value>>,
    moves: Vec<Move>,
}

fn text<'a>(named: &'a Map<String, Value>, name: &str) -> &'a str {
    named[name].as_str().unwrap_or_default()
}

impl Impact {
    /// A change may only move items between profiles that its caller names.
    pub fn is_accepted(&self, id: &str, accepted: &[String]) -> Result<(), Refused> {
        let is_unexpected = |one: &&Move| {
            let (from, to) = (text(&one.from, "profileId"), text(&one.to, "profileId"));
            let other = if from == id { to } else { from };
            !accepted.iter().any(|accepted| accepted == other)
        };
        let named = |one: &Map<String, Value>| {
            format!("\"{}\" ({})", text(one, "name"), text(one, "profileId"))
        };
        let unexpected = self.moves.iter().filter(is_unexpected);
        let unexpected = unexpected.map(|Move { from, to, items }| {
            format!("{items} from {} to {}", named(from), named(to))
        });
        let unexpected: Vec<String> = unexpected.collect();
        let told = format!(
            "This change would move items between Product Measure Profiles: {}. Change the precedence, or repeat the command with the other profiles in acceptedProfileIds.",
            unexpected.join("; ")
        );
        must(unexpected.is_empty(), &told)
    }
}

/// `before` and `after` are all profiles, in the order they match.
pub async fn impact(
    db: &mut Session,
    id: &str,
    before: &[Row],
    after: &[Row],
) -> Result<Impact, Stop> {
    let versions = [before, after].into_iter().flatten();
    let versions = versions.filter(|row| row.profile_id == id);
    // One that names no Blueprint can match items of any.
    let blueprints: Option<Vec<&str>> = versions
        .map(|row| row.match_blueprint_id.as_deref())
        .collect();
    let used = || [before, after].into_iter().flatten();
    let categories: BTreeSet<&str> = used()
        .flat_map(|row| row.match_category_ids.iter().map(String::as_str))
        .collect();
    let categories: Vec<&str> = categories.into_iter().collect();
    let fields: Vec<&FieldValue> = used().flat_map(|row| &row.match_field_values).collect();
    let fields = js::stringify(&json!(fields));
    let binds: [Param<'_>; 3] = [
        (&blueprints, Type::TEXT_ARRAY),
        (&categories, Type::TEXT_ARRAY),
        (&fields, Type::TEXT),
    ];
    let stored = db.query(GROUPS, &binds).await?;
    let mut groups = Vec::new();
    for row in &stored {
        let row = node_row(row).map_err(|_| unread())?;
        groups.push(Group::read(row).ok_or_else(unread)?);
    }
    Ok(counted(id, before, after, &groups)?)
}

fn counted(id: &str, before: &[Row], after: &[Row], groups: &[Group]) -> Result<Impact, Failed> {
    let mut told = Impact::default();
    // How many items each profile shares with the changed one, and those that move, by their places.
    let mut shared = vec![0; after.len()];
    let mut moves: Vec<((usize, usize), i64)> = Vec::new();
    let changed = after.iter().position(|row| row.profile_id == id);
    for group in groups {
        let (mut is_matched, mut is_gaining, mut is_losing) = (false, false, false);
        let mut sharing = BTreeSet::new();
        let mut moving = Vec::new();
        for product in products(&group.item).map_err(|_| unread())? {
            let matches = |row: &Row| row.matches(group, &product);
            let from = before.iter().position(matches);
            let to = after.iter().position(matches);
            if let Some(changed) = changed.filter(|at| matches(&after[*at])) {
                is_matched = true;
                let others = (0..after.len()).filter(|at| *at != changed && matches(&after[*at]));
                sharing.extend(others);
            }
            match (from, to) {
                (Some(from), Some(to)) => {
                    let is_moved = before[from].profile_id != after[to].profile_id;
                    if is_moved && !moving.contains(&(from, to)) {
                        moving.push((from, to));
                    }
                }
                (None, Some(_)) => is_gaining = true,
                (Some(_), None) => is_losing = true,
                (None, None) => {}
            }
        }
        for (count, holds) in [
            (&mut told.matched_items, is_matched),
            (&mut told.items_gaining_measure, is_gaining),
            (&mut told.items_losing_measure, is_losing),
        ] {
            *count += if holds { group.items } else { 0 };
        }
        for at in sharing {
            shared[at] += group.items;
        }
        for places in moving {
            match moves.iter_mut().find(|(known, _)| *known == places) {
                Some((_, items)) => *items += group.items,
                None => moves.push((places, group.items)),
            }
        }
    }
    let shared = after.iter().zip(shared).filter(|(_, items)| *items > 0);
    told.also_matched_by = shared
        .map(|(row, items)| {
            let mut named = row.named();
            named.insert("precedence".into(), row.precedence.into());
            named.insert("items".into(), items.into());
            named
        })
        .collect();
    let moves = moves.into_iter().map(|((from, to), items)| Move {
        from: before[from].named(),
        to: after[to].named(),
        items,
    });
    told.moves = moves.collect();
    Ok(told)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(id: &str, precedence: i64, options: Value, fields: Value) -> Row {
        let row = json!({
            "profile_id": id, "key": id, "name": id, "status": "active", "match_blueprint_id": "bpr_1",
            "match_category_ids": [], "match_selected_options": options, "match_field_values": fields,
            "precedence": precedence,
        });
        serde_json::from_value(row).unwrap()
    }

    fn group(fields: Value, items: i64) -> Group {
        let row = json!({
            "blueprint_id": "bpr_1", "category_ids": [], "field_values": fields, "items": items,
            "dimension_rules": [{ "dimensionId": "dim_1", "required": true, "allowedOptionIds": ["chc_1", "chc_2"] }],
            "canonical_dimension_order": ["dim_1"], "option_applicability": [],
        });
        Group::read(row.as_object().unwrap().clone()).unwrap()
    }

    #[test]
    fn an_item_counts_once_and_moves_with_the_products_another_profile_sizes() {
        let option = json!([{ "dimensionId": "dim_1", "optionId": "chc_1" }]);
        let (all, one) = (
            || profile("all", 100, json!([]), json!([])),
            || profile("one", 50, option.clone(), json!([])),
        );
        let groups = [
            group(json!([]), 3),
            group(json!([{ "fieldId": "fld_1", "value": 7 }]), 2),
        ];
        let told = counted("one", &[all()], &[one(), all()], &groups).unwrap();
        assert_eq!(
            (
                told.matched_items,
                told.items_gaining_measure,
                told.items_losing_measure
            ),
            (5, 0, 0)
        );
        assert_eq!(told.also_matched_by[0]["items"], 5);
        assert_eq!((told.moves.len(), told.moves[0].items), (1, 5));
        assert!(told.is_accepted("one", &["all".into()]).is_ok());
        let refused = told.is_accepted("one", &["one".into()]).unwrap_err().0;
        assert!(refused.contains("Profiles: 5 from \"all\" (all) to \"one\" (one). Change"));
        // The Products no other profile sizes lose their size.
        let told = counted("one", &[one()], &[], &groups).unwrap();
        assert_eq!((told.matched_items, told.items_losing_measure), (0, 5));
    }

    #[test]
    fn a_field_value_matches_only_as_the_text_it_is() {
        let fields = |value: Value| json!([{ "fieldId": "fld_1", "value": value }]);
        let wool = || profile("wool", 100, json!([]), fields("wool".into()));
        let groups = [
            group(fields("wool".into()), 1),
            group(fields("cotton".into()), 2),
            group(fields(json!(["wool"])), 4),
        ];
        let told = counted("wool", &[], &[wool()], &groups).unwrap();
        assert_eq!((told.matched_items, told.items_gaining_measure), (1, 1));
        assert_eq!(told.moves, vec![]);
    }
}
