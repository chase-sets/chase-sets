//! The leased Catalog Product Measures projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored Product Measure fact goes through
//! the shared Product Measure Publication staging under this subscription's
//! checkpoint key, and a resolved or completed publication becomes the write
//! of the incumbent's `replaceResolvedProductMeasures`, with the values
//! node-postgres would bind: the item's one row.
//! See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-product-measures-projection";
pub const PROJECTION: &str = "catalog-product-measures-projection";
pub const CHECKPOINT: &str = "catalog-product-measures-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-product-measures-projection";
pub const COMPLETED: &str = "catalog.catalog-item.product-measures-publication-completed";
pub const PART_RECORDED: &str = "catalog.catalog-item.product-measures-publication-part-recorded";
pub const RESOLVED: &str = "catalog.catalog-item.product-measures-resolved";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [COMPLETED, PART_RECORDED, RESOLVED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "catalog",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "catalog product measures mutation rejected",
    interrupted: "catalog product measures transaction interrupted",
};

/// `replaceResolvedProductMeasures`'s statement: the item's one row, over whatever row the
/// item has. A list without products empties the item's row and writes none for an item
/// that has no row.
pub const ITEM_INSERT_SQL: &str = r#"WITH emptied AS (
       UPDATE catalog_item_product_measures
       SET measures = '[]'::jsonb, products = '{}'::jsonb, updated_at = clock_timestamp()
       WHERE catalog_item_id = $1::text AND jsonb_array_length($2::jsonb) = 0
     )
     INSERT INTO catalog_item_product_measures (catalog_item_id, measures, products, updated_at)
     SELECT $1::text,
            jsonb_agg(numbered.shared ORDER BY numbered.measure_no) FILTER (WHERE numbered.first_of_measure),
            jsonb_object_agg(numbered.product_id, jsonb_build_array(numbered.measure_no, numbered.selected_options)),
            clock_timestamp()
     FROM (
       SELECT named.product_id,
              named.selected_options,
              named.shared,
              dense_rank() OVER (ORDER BY named.shared) - 1 AS measure_no,
              row_number() OVER (PARTITION BY named.shared ORDER BY named.product_id) = 1 AS first_of_measure
       FROM (
         SELECT DISTINCT ON (listed.product ->> 'productId')
                listed.product ->> 'productId' AS product_id,
                listed.product -> 'selectedOptions' AS selected_options,
                listed.product - 'productId' - 'selectedOptions' AS shared
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS listed(product, place)
         ORDER BY listed.product ->> 'productId', listed.place DESC
       ) AS named
     ) AS numbered
     HAVING count(*) > 0
     ON CONFLICT (catalog_item_id) DO UPDATE SET
       measures = EXCLUDED.measures,
       products = EXCLUDED.products,
       updated_at = EXCLUDED.updated_at"#;
/// The binds of `ITEM_INSERT_SQL`: the item, `None` for SQL NULL, and its products as
/// `JSON.stringify` writes them.
#[derive(Debug, PartialEq)]
pub struct Replacement {
    pub item: Option<String>,
    pub products: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: products
    /// that are no list, one without `selectedOptions`, or a Product Measure
    /// Publication the shared staging refuses. Its strict-per-stream policy
    /// quarantines the stream, and so does this port.
    Poison(&'static str),
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly as text. The incumbent sends its
    /// node-postgres array literal; this port does not build it, so it stalls
    /// the group until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly as text. The incumbent sends
    /// `JSON.stringify` of the object in the key order its jsonb payload
    /// parsed to; this port does not reproduce that order, so it stalls.
    ObjectBind(&'static str),
}

/// Whether the stored fact is one of the subscription's. Its staging runs in
/// `postgres`; this checks the one thing the page read refuses first: a
/// payload that is not an object.
pub fn subscribed(row: &Fact) -> Result<bool, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(false);
    }
    match row.payload {
        Value::Object(_) => Ok(true),
        _ => Err(Stop::Data),
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`. An
/// array or object is refused (see `Stop`).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(other) => Some(js::stringify(other)),
    })
}

/// The incumbent's `replaceResolvedProductMeasures(db, catalogItemId,
/// products)`, whose one statement writes the item's row from the whole list.
///
/// A throw decides the outcome before the item this port may refuse to bind.
/// The incumbent throws for what it cannot iterate and for a product whose
/// `selectedOptions` is undefined, which that of a null or primitive product
/// is too. An empty string it iterates, and PostgreSQL then refuses it.
pub fn replacement(item: Option<&Value>, products: Option<&Value>) -> Result<Replacement, Stop> {
    let Some(products @ Value::Array(list)) = products else {
        return Err(Stop::Poison("products are no list"));
    };
    if list.iter().any(|one| one.get("selectedOptions").is_none()) {
        return Err(Stop::Poison("a product has no selected options"));
    }
    Ok(Replacement {
        item: bind(item, "catalogItemId")?,
        products: js::stringify(products),
    })
}
