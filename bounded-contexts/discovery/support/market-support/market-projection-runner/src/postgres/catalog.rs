//! Catalog's Product Measure facts into `discovery_market_product_measures`
//! and the listings' measure snapshots: the incumbent's
//! `buildProductMeasurePublicationHandlers` staging (the shared runner's
//! `postgres::measures`, under the subscription's checkpoint key) around its
//! replacement handler.
use super::bind::{Bind, ids, query, write};
use super::market::{emit_listing_patch, refresh_feed_row};
use crate::decode::field;
use crate::{CATALOG, CATALOG_ORDER};
use chase_sets_projection_runner::recovery::Reset;
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{
        Error, Handler, Projection,
        measures::{self, Publication},
    },
};
use serde_json::Value;

const DELETE_MEASURES: &str = "DELETE FROM discovery_market_product_measures
         WHERE catalog_item_id = $1
           AND product_id NOT IN (
             SELECT measure->>'productId'
             FROM jsonb_array_elements($2::jsonb) AS product(measure)
             WHERE COALESCE(measure->>'productId', '') <> ''
           )";

const UPSERT_MEASURES: &str = "INSERT INTO discovery_market_product_measures (
           catalog_item_id,
           product_id,
           measure_snapshot,
           updated_at
         )
         SELECT $1, measure->>'productId', measure, $3
         FROM jsonb_array_elements($2::jsonb) AS product(measure)
         WHERE COALESCE(measure->>'productId', '') <> ''
         ON CONFLICT (catalog_item_id, product_id) DO UPDATE SET
           measure_snapshot = EXCLUDED.measure_snapshot,
           updated_at = EXCLUDED.updated_at";

const UPDATE_LISTINGS: &str = "WITH resolved_products AS (
           SELECT measure
           FROM jsonb_array_elements($2::jsonb) AS product(measure)
         )
         UPDATE discovery_market_listings AS listing
         SET product_measure_snapshot = (
               SELECT measure
               FROM resolved_products
               WHERE measure->>'productId' = listing.product_id
               LIMIT 1
             ),
             updated_at = $3
         WHERE listing.catalog_catalog_item_id = $1
         RETURNING listing.listing_id";

pub struct Catalog {
    pub indexing: bool,
}

impl Catalog {
    /// The incumbent's replacement: the item's measures become exactly the
    /// products given, and its listings take each product's snapshot.
    async fn replace(
        &self,
        handler: &mut Handler<'_>,
        row: &Fact,
        item: Bind,
        products: Option<&Value>,
    ) -> Result<(), Error> {
        let products = Bind::Text(match products {
            Some(list @ Value::Array(_)) => js::stringify(list),
            _ => "[]".to_owned(),
        });
        let recorded = Bind::text(&row.recorded_at);
        write(handler, DELETE_MEASURES, &[item.clone(), products.clone()]).await?;
        write(
            handler,
            UPSERT_MEASURES,
            &[item.clone(), products.clone(), recorded.clone()],
        )
        .await?;
        let listings = ids(&query(handler, UPDATE_LISTINGS, &[item, products, recorded]).await?)?;
        for listing in &listings {
            refresh_feed_row(handler, row, listing, "catalog", self.indexing).await?;
            emit_listing_patch(handler, row, listing).await?;
        }
        Ok(())
    }
}

impl Projection for Catalog {
    const REPLAY: Replay = CATALOG;
    const ORDER: u32 = CATALOG_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match measures::apply(handler, CATALOG.checkpoint, row).await? {
            Some(Publication::Staged) => Ok(()),
            Some(Publication::Completed {
                catalog_item_id,
                products,
            }) => {
                let item = Bind::Text(catalog_item_id);
                self.replace(handler, row, item, Some(&products)).await
            }
            Some(Publication::Resolved) => {
                let item = Bind::value(field(&row.payload, "catalogItemId")?)?;
                let products = field(&row.payload, "products")?;
                self.replace(handler, row, item, products).await
            }
            None => Err(Error::State),
        }
    }
    fn leaves(&self, event: &Fact, next: &Fact) -> bool {
        measures::leaves(event, next)
    }
}
