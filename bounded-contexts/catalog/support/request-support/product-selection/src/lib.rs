//! Which Product a choice of options names: `resolveCatalogProductSelection` over the same rows.

#[cfg(test)]
mod incumbent_tests;
mod rules;

use chase_sets_event_store::{DbError, Session, Type, column};
pub use rules::{Applicability, Blueprint, Misfit};
use serde_json::Value;

const ITEM: &str = "SELECT status, blueprint_id FROM catalog_admin_catalog_item_detail_pages WHERE catalog_item_id = $1";
const BLUEPRINT: &str = "SELECT dimension_rules, canonical_dimension_order FROM catalog_blueprints WHERE blueprint_id = $1";
/// An Option without a row or without clauses is absent.
const APPLICABILITY: &str = "SELECT option.dimension_id, option.option_id, option.applies_when FROM unnest($1::text[], $2::text[]) AS selected(dimension_id, option_id) JOIN catalog_dimension_options AS option ON option.dimension_id = selected.dimension_id AND option.option_id = selected.option_id WHERE option.applies_when <> '[]'::jsonb";

/// The Option chosen for one Dimension.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Selected {
    pub dimension_id: String,
    pub option_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Product {
    pub id: String,
    /// In the Blueprint's order of Dimensions.
    pub options: Vec<Selected>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Resolution {
    Product(Product),
    /// The Catalog Item is active and none of its Products has these options.
    Refused,
    /// The Catalog Item is archived or removed.
    Retired,
    Missing,
    /// The Catalog Item is not published, or its rules cannot be read.
    Unavailable,
}

/// Reads the item's rules and those of the chosen Options, and writes nothing.
pub async fn resolve(
    catalog: &mut Session,
    item: &str,
    options: &[Selected],
) -> Result<Resolution, DbError> {
    let rows = catalog.query(ITEM, &[(&item, Type::TEXT)]).await?;
    let Some(row) = rows.first() else {
        return Ok(Resolution::Missing);
    };
    match column(row, 0)? {
        "active" => {}
        "archived" | "removed" => return Ok(Resolution::Retired),
        _ => return Ok(Resolution::Unavailable),
    }
    let blueprint: Option<&str> = column(row, 1)?;
    let Some(blueprint) = blueprint.filter(|id| !id.is_empty()) else {
        return Ok(if options.is_empty() {
            Resolution::Product(Product {
                id: format!("{item}::"),
                options: Vec::new(),
            })
        } else {
            Resolution::Refused
        });
    };

    let rows = catalog
        .query(BLUEPRINT, &[(&blueprint, Type::TEXT)])
        .await?;
    let Some(row) = rows.first() else {
        return Ok(Resolution::Unavailable);
    };
    let (rules, order): (Option<Value>, Option<Value>) = (column(row, 0)?, column(row, 1)?);
    let blueprint = rules.zip(order);
    let Some(blueprint) = blueprint.and_then(|(rules, order)| Blueprint::parse(&rules, &order))
    else {
        return Ok(Resolution::Unavailable);
    };
    let Some(applicability) = applicability(catalog, options).await? else {
        return Ok(Resolution::Unavailable);
    };
    Ok(blueprint
        .product(item, options, &applicability)
        .map_or(Resolution::Refused, Resolution::Product))
}

/// What the chosen Options ask of the rest of a choice: `listSelectedOptionApplicability` and
/// `parseOptionApplicability`. None when a stored clause cannot be read.
pub async fn applicability(
    catalog: &mut Session,
    options: &[Selected],
) -> Result<Option<Vec<Applicability>>, DbError> {
    if options.is_empty() {
        return Ok(Some(Vec::new()));
    }
    let (dimensions, chosen): (Vec<_>, Vec<_>) = options
        .iter()
        .map(|option| (&option.dimension_id, &option.option_id))
        .unzip();
    let rows = catalog
        .query(
            APPLICABILITY,
            &[(&dimensions, Type::TEXT_ARRAY), (&chosen, Type::TEXT_ARRAY)],
        )
        .await?;
    let mut read = Vec::with_capacity(rows.len());
    for row in &rows {
        let clauses: Value = column(row, 2)?;
        match Applicability::parse(column(row, 0)?, column(row, 1)?, &clauses) {
            Some(one) => read.push(one),
            None => return Ok(None),
        }
    }
    Ok(Some(read))
}
