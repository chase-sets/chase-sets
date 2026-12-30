//! The product that a person chose on an item's page, by the options the Catalog has for it:
//! `createDiscoveryProductDescriptor` and `summarizeSelections` of `item-detail/domain/product-resolution.ts`.

use crate::refusal::Stop;
use chase_sets_api_mounts::rows::{self, Bind};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde::Deserialize;
use std::{cmp::Ordering, collections::HashMap};

const NO_ITEM: &str = "Product Alert requires a Catalog Item.";
const NO_PRODUCT: &str = "Product Alert requires a Product.";
const INACTIVE: &str = "Product Alert requires an active Catalog Item.";
const ANOTHER: &str =
    "Product Alert product is not one of the Catalog Item's products for the selected options.";
const NO_OPTIONS: &str = "Selection is not allowed for this catalog item.";

const ITEM: &str = "SELECT status, product_schema FROM discovery_item_detail_pages \
    WHERE catalog_item_id = $1";

/// One option of one dimension.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Chosen {
    pub dimension: String,
    pub option: String,
}

/// Those that name both halves, in the order of English text: `normalizeSelectedOptions`.
pub fn in_order(
    chosen: impl IntoIterator<Item = Chosen>,
    compare: impl Fn(&str, &str) -> Ordering,
) -> Vec<Chosen> {
    let trimmed = chosen.into_iter().map(|one| Chosen {
        dimension: js::trim(&one.dimension).to_owned(),
        option: js::trim(&one.option).to_owned(),
    });
    let mut chosen: Vec<Chosen> = trimmed
        .filter(|one| !one.dimension.is_empty() && !one.option.is_empty())
        .collect();
    chosen.sort_by(|left, right| {
        if left.dimension == right.dimension {
            compare(&left.option, &right.option)
        } else {
            compare(&left.dimension, &right.dimension)
        }
    });
    chosen
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Schema {
    canonical_dimension_order: Vec<Place>,
    dimensions: Vec<Dimension>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Place {
    dimension_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Dimension {
    dimension_id: String,
    dimension_name: String,
    #[serde(default)]
    required: bool,
    applies_when: Vec<Clause>,
    allowed_options: Vec<Choice>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Clause {
    dimension_id: String,
    option_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Choice {
    option_id: String,
    code: String,
    label: String,
    /// Only an option that depends on those of other dimensions has it.
    applies_when: Option<Vec<Clause>>,
}

/// The option chosen for each dimension.
type Selections = HashMap<String, String>;

fn apply(clauses: &[Clause], selections: &Selections) -> bool {
    clauses.iter().all(|clause| {
        let chosen = selections.get(&clause.dimension_id);
        chosen.is_some_and(|option| clause.option_ids.contains(option))
    })
}

impl Choice {
    fn applies(&self, selections: &Selections) -> bool {
        apply(self.applies_when.as_deref().unwrap_or_default(), selections)
    }
}

impl Dimension {
    /// Whether an option that stands under this id applies beside the others.
    fn offers(&self, option: &str, selections: &Selections) -> bool {
        let mut options = self.allowed_options.iter();
        options.any(|choice| choice.option_id == option && choice.applies(selections))
    }

    fn knows(&self, option: &str) -> bool {
        let mut options = self.allowed_options.iter();
        options.any(|choice| choice.option_id == option)
    }
}

impl Schema {
    fn ordered(&self) -> impl Iterator<Item = &Dimension> {
        self.canonical_dimension_order.iter().filter_map(|place| {
            let mut dimensions = self.dimensions.iter();
            dimensions.find(|one| one.dimension_id == place.dimension_id)
        })
    }

    fn active<'a>(&'a self, selections: &'a Selections) -> impl Iterator<Item = &'a Dimension> {
        self.ordered()
            .filter(|dimension| apply(&dimension.applies_when, selections))
    }

    /// `normalizeProductSearchOptionsForSchema`
    fn kept(&self, selections: &Selections) -> Selections {
        let mut kept = selections.clone();
        for dimension in self.ordered() {
            let stays = apply(&dimension.applies_when, &kept)
                && kept
                    .get(&dimension.dimension_id)
                    .is_some_and(|option| dimension.offers(option, &kept));
            if !stays {
                kept.remove(&dimension.dimension_id);
            }
        }
        kept
    }

    /// The first active dimension whose chosen option does not apply beside the other choices.
    fn misplaced<'a>(&'a self, selections: &'a Selections) -> Option<&'a Dimension> {
        self.active(selections).find(|dimension| {
            let chosen = selections.get(&dimension.dimension_id);
            chosen.is_some_and(|option| {
                dimension.knows(option) && !dimension.offers(option, selections)
            })
        })
    }

    /// What is written beside each option that was chosen: `summarizeSelections`.
    fn labels<'a>(&'a self, selections: &'a Selections) -> Vec<&'a str> {
        let labels = self.active(selections).filter_map(|dimension| {
            let option = selections.get(&dimension.dimension_id)?;
            let mut options = dimension.allowed_options.iter();
            let choice = options.find(|choice| choice.option_id == *option)?;
            Some(if choice.label.is_empty() {
                choice.code.as_str()
            } else {
                choice.label.as_str()
            })
        });
        labels.collect()
    }
}

/// A product of the Catalog, as an alert names it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Product {
    pub item: String,
    pub id: String,
    pub options: Vec<Chosen>,
    /// The words of its options, never those of a request.
    pub summary: Option<String>,
}

/// `createDiscoveryProductDescriptor`, held to what was asked for: `resolveCatalogProduct`.
fn describe(
    schema: Option<&Schema>,
    item: &str,
    id: &str,
    chosen: &[Chosen],
) -> Result<Product, String> {
    let schema = schema.filter(|schema| !schema.dimensions.is_empty());
    let Some(schema) = schema else {
        if !chosen.is_empty() {
            return Err(NO_OPTIONS.into());
        }
        let product = Product {
            item: item.to_owned(),
            id: id.to_owned(),
            options: Vec::new(),
            summary: None,
        };
        return if id == format!("{item}::") {
            Ok(product)
        } else {
            Err(ANOTHER.into())
        };
    };
    let selections: Selections = chosen
        .iter()
        .map(|one| (one.dimension.clone(), one.option.clone()))
        .collect();
    let kept = schema.kept(&selections);
    let misplaced = schema.misplaced(&selections);
    if let Some(dimension) = misplaced.or_else(|| schema.misplaced(&kept)) {
        let name = &dimension.dimension_name;
        return Err(format!(
            "Selection must use an option for {name} that applies to the other options."
        ));
    }
    let is_missing =
        |one: &&Dimension| one.required && !kept.contains_key(one.dimension_id.as_str());
    if let Some(dimension) = schema.active(&kept).find(is_missing) {
        let name = &dimension.dimension_name;
        return Err(format!("Selection must include {name}."));
    }
    let options: Vec<Chosen> = schema
        .ordered()
        .filter_map(|dimension| {
            Some(Chosen {
                dimension: dimension.dimension_id.clone(),
                option: kept.get(&dimension.dimension_id)?.clone(),
            })
        })
        .collect();
    let places = schema.canonical_dimension_order.iter().map(|place| {
        let option = kept.get(&place.dimension_id).map_or("-", String::as_str);
        format!("{}:{option}", place.dimension_id)
    });
    let named = format!("{item}::{}", places.collect::<Vec<_>>().join("|"));
    if named != id || options.len() != chosen.len() {
        return Err(ANOTHER.into());
    }
    let of_product: Selections = options
        .iter()
        .map(|one| (one.dimension.clone(), one.option.clone()))
        .collect();
    let labels = schema.labels(&of_product);
    let summary = (!labels.is_empty()).then(|| labels.join(" / "));
    Ok(Product {
        item: item.to_owned(),
        id: named,
        options,
        summary,
    })
}

/// The product that a request names, if its item is active and has it for these options. They are given in
/// the order of [`in_order`], and the product's are too.
pub async fn resolve(
    db: &Pool,
    item: &str,
    id: &str,
    chosen: &[Chosen],
    compare: impl Fn(&str, &str) -> Ordering,
) -> Result<Product, Stop> {
    let needed = |text: &str, why: &str| match js::trim(text) {
        // No column holds a text with a NUL.
        text if text.is_empty() || text.contains('\0') => Err(Stop::said(why)),
        text => Ok(text.to_owned()),
    };
    let item = needed(item, NO_ITEM)?;
    let id = needed(id, NO_PRODUCT)?;
    let row = rows::all(db, ITEM, &[Bind::Text(&item)]).await?;
    let row = row.into_iter().next();
    let Some(mut row) = row.filter(|row| row["status"] == "active") else {
        return Err(Stop::said(INACTIVE));
    };
    let schema: Option<Schema> = rows::read(row["product_schema"].take())?;
    let mut product = describe(schema.as_ref(), &item, &id, chosen).map_err(Stop::Said)?;
    product.options = in_order(product.options, compare);
    Ok(product)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn chosen(pairs: &[(&str, &str)]) -> Vec<Chosen> {
        let one = |&(dimension, option): &(&str, &str)| Chosen {
            dimension: dimension.into(),
            option: option.into(),
        };
        pairs.iter().map(one).collect()
    }

    fn option(id: &str, more: Value) -> Value {
        let mut option = json!({ "optionId": id, "code": id, "label": id.to_uppercase() });
        for (name, value) in more.as_object().into_iter().flatten() {
            option[name] = value.clone();
        }
        option
    }

    /// A form, then a condition for what is raw, or a company and its grade for what is graded.
    fn card() -> Schema {
        let when = |dimension: &str, option: &str| json!([{ "dimensionId": dimension, "optionIds": [option] }]);
        let dimension = |id: &str, required: bool, when: Value, options: Vec<Value>| {
            json!({
                "dimensionId": id,
                "dimensionName": id.to_uppercase(),
                "required": required,
                "appliesWhen": when,
                "allowedOptions": options,
            })
        };
        let none = Value::Null;
        let schema = json!({
            "canonicalDimensionOrder": [
                { "dimensionId": "form" },
                { "dimensionId": "gone" },
                { "dimensionId": "condition" },
                { "dimensionId": "company" },
                { "dimensionId": "grade" },
            ],
            "dimensions": [
                dimension("grade", true, when("form", "graded"), vec![
                    option("ten", json!({ "appliesWhen": when("company", "psa") })),
                    option("nine", json!({ "label": "" })),
                ]),
                dimension("condition", false, when("form", "raw"), vec![option("mint", none.clone())]),
                dimension("company", true, when("form", "graded"), vec![
                    option("psa", none.clone()),
                    option("cgc", none.clone()),
                ]),
                dimension("form", true, json!([]), vec![
                    option("raw", none.clone()),
                    option("graded", none),
                ]),
            ],
        });
        serde_json::from_value(schema).unwrap()
    }

    fn told(id: &str, pairs: &[(&str, &str)]) -> Result<Option<String>, String> {
        let product = describe(Some(&card()), "itm", id, &chosen(pairs))?;
        Ok(product.summary)
    }

    #[test]
    fn a_product_is_named_by_each_place_and_told_by_its_options() {
        let raw = [("form", "raw"), ("condition", "mint")];
        let id = "itm::form:raw|gone:-|condition:mint|company:-|grade:-";
        assert_eq!(told(id, &raw), Ok(Some("RAW / MINT".into())));
        let id = "itm::form:raw|gone:-|condition:-|company:-|grade:-";
        assert_eq!(told(id, &raw[..1]), Ok(Some("RAW".into())));
        // An option without a label is told by its code.
        let graded = [("grade", "nine"), ("form", "graded"), ("company", "cgc")];
        let id = "itm::form:graded|gone:-|condition:-|company:cgc|grade:nine";
        assert_eq!(told(id, &graded), Ok(Some("GRADED / CGC / nine".into())));
        let product = describe(Some(&card()), "itm", id, &chosen(&graded)).unwrap();
        let ordered = [("form", "graded"), ("company", "cgc"), ("grade", "nine")];
        assert_eq!(product.options, chosen(&ordered));
    }

    #[test]
    fn a_choice_that_does_not_fit_says_why() {
        let another = Err(ANOTHER.to_owned());
        let misplaced =
            "Selection must use an option for GRADE that applies to the other options.".to_owned();
        for (pairs, why) in [
            (&[][..], Err("Selection must include FORM.".to_owned())),
            (
                &[("form", "graded")],
                Err("Selection must include COMPANY.".into()),
            ),
            (
                &[("form", "graded"), ("company", "cgc"), ("grade", "ten")],
                Err(misplaced),
            ),
            (
                &[("form", "foil")],
                Err("Selection must include FORM.".into()),
            ),
            (&[("form", "raw"), ("other", "x")], another.clone()),
            (&[("form", "raw"), ("grade", "nine")], another.clone()),
            (&[("form", "raw"), ("form", "raw")], another.clone()),
            (&[("form", "raw"), ("condition", "none")], another),
        ] {
            let id = "itm::form:raw|gone:-|condition:-|company:-|grade:-";
            assert_eq!(told(id, pairs), why, "{pairs:?}");
        }
        assert_eq!(
            told("itm::form:raw", &[("form", "raw")]),
            Err(ANOTHER.into())
        );
    }

    #[test]
    fn an_item_without_dimensions_has_one_product() {
        let bare = Schema {
            canonical_dimension_order: Vec::new(),
            dimensions: Vec::new(),
        };
        for schema in [None, Some(&bare)] {
            let of = |id: &str, pairs| describe(schema, "itm", id, &chosen(pairs));
            let product = of("itm::", &[]).unwrap();
            assert_eq!((product.options, product.summary), (Vec::new(), None));
            assert_eq!(of("itm", &[]), Err(ANOTHER.into()));
            assert_eq!(of("itm::", &[("form", "raw")]), Err(NO_OPTIONS.into()));
        }
    }

    #[test]
    fn options_are_trimmed_and_come_in_order_and_half_of_one_is_none() {
        let given = chosen(&[
            (" b", "2"),
            ("b ", "1\u{feff}"),
            ("a", "9"),
            ("c", " "),
            ("", "1"),
        ]);
        let ordered = in_order(given, str::cmp);
        assert_eq!(ordered, chosen(&[("a", "9"), ("b", "1"), ("b", "2")]));
    }
}
