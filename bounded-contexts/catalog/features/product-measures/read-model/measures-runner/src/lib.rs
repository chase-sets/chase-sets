//! The leased Catalog Product Measures projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored Product Measure fact goes through
//! the shared Product Measure Publication staging under this subscription's
//! checkpoint key, and a resolved or completed publication becomes the writes
//! of the incumbent's `replaceResolvedProductMeasures`, with the values
//! node-postgres would bind: the item's product rows, then its one item row.
//! See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::collections::HashSet;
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

/// `replaceResolvedProductMeasures`'s first statement.
pub const DELETE_SQL: &str =
    "DELETE FROM catalog_resolved_product_measures WHERE catalog_item_id = $1";
/// `replaceResolvedProductMeasures`'s statement for each product.
pub const UPSERT_SQL: &str = r#"INSERT INTO catalog_resolved_product_measures (
         product_id,
         catalog_item_id,
         selected_options,
         measure_snapshot,
         missing_reason,
         updated_at
       ) VALUES ($1, $2, $3, $4, NULL, now())
       ON CONFLICT (product_id) DO UPDATE SET
         catalog_item_id = EXCLUDED.catalog_item_id,
         selected_options = EXCLUDED.selected_options,
         measure_snapshot = EXCLUDED.measure_snapshot,
         missing_reason = EXCLUDED.missing_reason,
         updated_at = EXCLUDED.updated_at"#;

/// `UPSERT_SQL` for several products at once, in their order: each parameter lists one
/// of its values for every product. It must name no product twice (see `batches`).
pub const BATCH_SQL: &str = r#"INSERT INTO catalog_resolved_product_measures (
         product_id,
         catalog_item_id,
         selected_options,
         measure_snapshot,
         missing_reason,
         updated_at
       ) SELECT product.id, product.item, product.options::jsonb, product.measure::jsonb, NULL, now()
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])
         WITH ORDINALITY AS product(id, item, options, measure, place)
       ORDER BY product.place
       ON CONFLICT (product_id) DO UPDATE SET
         catalog_item_id = EXCLUDED.catalog_item_id,
         selected_options = EXCLUDED.selected_options,
         measure_snapshot = EXCLUDED.measure_snapshot,
         missing_reason = EXCLUDED.missing_reason,
         updated_at = EXCLUDED.updated_at"#;
/// The most products one statement writes. A card has about 85.
const BATCH: usize = 500;

/// `replaceResolvedProductMeasures`'s last statement: the item's one row, built from the
/// products it has just written, over whatever row the item has. A list without products
/// empties the item's row and writes none for an item that has no row.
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
/// How many statements end a replacement for the item's one row.
pub const ITEM_STATEMENTS: usize = 1;

/// The upserts of a replacement as the runs that one statement can write. A list that
/// names a product twice is written one by one, because the later row replaces the
/// earlier, and PostgreSQL refuses to change a row twice in one statement.
pub fn batches(upserts: &[Statement]) -> std::slice::Chunks<'_, Statement> {
    let mut named = HashSet::new();
    let once = upserts
        .iter()
        .filter_map(|upsert| upsert.values.first()?.as_deref())
        .all(|product| named.insert(product));
    upserts.chunks(if once { BATCH } else { 1 })
}

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: products
    /// that are not iterable, a null product, or a Product Measure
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

/// `JSON.stringify` bound as a jsonb parameter: `undefined` (a missing
/// member) binds NULL, any other value its JSON text. The column parses it,
/// so key order does not matter.
fn json(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// The incumbent's `replaceResolvedProductMeasures(db, catalogItemId,
/// products)`: delete the item's rows, upsert each product in order, then
/// write the item's one row from the same products (the last
/// `ITEM_STATEMENTS` statement), as `JSON.stringify` of the list it iterated.
///
/// The whole handler rolls back when any step throws, so a throw decides the
/// outcome before any bind this port refuses: products that `for...of`
/// cannot iterate (anything but an array or a string) and a null product
/// (whose `productId` read throws) quarantine the stream first. A string
/// iterates its code points, each a primitive with no members.
pub fn replacement(item: Option<&Value>, products: Option<&Value>) -> Result<Vec<Statement>, Stop> {
    let products: Vec<Value> = match products {
        Some(Value::Array(list)) => list.clone(),
        Some(Value::String(text)) => text.chars().map(|c| Value::String(c.into())).collect(),
        _ => return Err(Stop::Poison("products are not iterable")),
    };
    if products.iter().any(Value::is_null) {
        return Err(Stop::Poison("a product is null"));
    }
    let item = bind(item, "catalogItemId")?;
    let mut statements = vec![Statement {
        sql: DELETE_SQL,
        values: vec![item.clone()],
    }];
    for product in &products {
        let (product_id, selected_options) = match product {
            Value::Object(member) => (
                bind(member.get("productId"), "productId")?,
                json(member.get("selectedOptions")),
            ),
            _ => (None, None),
        };
        statements.push(Statement {
            sql: UPSERT_SQL,
            values: vec![
                product_id,
                item.clone(),
                selected_options,
                Some(js::stringify(product)),
            ],
        });
    }
    statements.push(Statement {
        sql: ITEM_INSERT_SQL,
        values: vec![item, Some(js::stringify(&Value::Array(products)))],
    });
    Ok(statements)
}
