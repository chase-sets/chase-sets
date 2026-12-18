//! Catalog's Product Measure facts into `discovery_market_product_measures`
//! and the listings' measure snapshots: the incumbent's
//! `buildProductMeasurePublicationHandlers` staging (parts staged under the
//! subscription's checkpoint key, assembled and purged at completion) around
//! its replacement handler.
use super::bind::{Bind, execute, ids, query};
use super::market::{emit_listing_patch, refresh_feed_row};
use crate::decode::field;
use crate::measures::{self, Invalid};
use crate::{CATALOG, CATALOG_ORDER};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{Error, Handler, Projection},
};
use serde_json::Value;

const STAGE: &str = "INSERT INTO event_projection_measure_publication_parts (checkpoint_key, stream_id, stream_version, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (checkpoint_key, stream_id, stream_version) DO UPDATE
       SET payload = EXCLUDED.payload
       WHERE event_projection_measure_publication_parts.payload = EXCLUDED.payload
     RETURNING stream_version";

const PURGE: &str = "DELETE FROM event_projection_measure_publication_parts
     WHERE checkpoint_key = $1 AND stream_id = $2 AND stream_version <= $3";

const TAKE: &str = "SELECT stream_version, payload FROM event_projection_measure_publication_parts
     WHERE checkpoint_key = $1 AND stream_id = $2 AND stream_version >= $3 AND stream_version < $4
     ORDER BY stream_version";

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

const PUBLICATION_PART: &str = "catalog.catalog-item.product-measures-publication-part-recorded";
const PUBLICATION_COMPLETED: &str = "catalog.catalog-item.product-measures-publication-completed";
const RESOLVED: &str = "catalog.catalog-item.product-measures-resolved";

impl From<Invalid> for Error {
    fn from(_: Invalid) -> Self {
        Error::Handler
    }
}

pub struct Catalog {
    pub indexing: bool,
}

impl Catalog {
    async fn purge(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
        let binds = [
            Bind::text(CATALOG.checkpoint),
            Bind::text(&row.stream),
            Bind::int(row.version),
        ];
        execute(handler, PURGE, &binds).await.map(drop)
    }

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
        execute(handler, DELETE_MEASURES, &[item.clone(), products.clone()]).await?;
        execute(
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
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match row.kind.as_str() {
            PUBLICATION_PART => {
                let part = measures::part(&row.payload)?;
                measures::identity(&row.stream, row.version, part.catalog_item_id)?;
                let binds = [
                    Bind::text(CATALOG.checkpoint),
                    Bind::text(&row.stream),
                    Bind::int(row.version),
                    Bind::Text(js::stringify(&row.payload)),
                ];
                if query(handler, STAGE, &binds).await?.len() != 1 {
                    // "conflicting staged part"
                    return Err(Error::Handler);
                }
                Ok(())
            }
            PUBLICATION_COMPLETED => {
                let completion = measures::completion(&row.payload)?;
                measures::identity(&row.stream, row.version, completion.catalog_item_id)?;
                let binds = [
                    Bind::text(CATALOG.checkpoint),
                    Bind::text(&row.stream),
                    Bind::int(row.version - completion.part_count),
                    Bind::int(row.version),
                ];
                let parts = query(handler, TAKE, &binds)
                    .await?
                    .iter()
                    .map(|staged| Ok((staged.try_get(0)?, staged.try_get(1)?)))
                    .collect::<Result<Vec<(i64, Value)>, tokio_postgres::Error>>()
                    .map_err(|_| Error::State)?;
                let products = Value::Array(measures::assemble(
                    &row.stream,
                    row.version,
                    &row.payload,
                    &parts,
                )?);
                let item = Bind::text(completion.catalog_item_id);
                Self::purge(handler, row).await?;
                self.replace(handler, row, item, Some(&products)).await
            }
            RESOLVED => {
                Self::purge(handler, row).await?;
                let item = Bind::value(field(&row.payload, "catalogItemId")?)?;
                let products = field(&row.payload, "products")?;
                self.replace(handler, row, item, products).await
            }
            _ => Err(Error::State),
        }
    }
}
