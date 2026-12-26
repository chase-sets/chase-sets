//! Inventory's storage location, item and hold facts into Discovery's market
//! supply tables, and the listing supply they recompute.
use super::bind::{Bind, execute, first_text, ids, query};
use super::market::{emit_listing_patch, refresh_feed_row};
use crate::decode::field;
use crate::{INVENTORY, INVENTORY_ORDER};
use chase_sets_projection_runner::recovery::Reset;
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{Error, Handler, Projection},
};
use serde_json::{Value, json};

const LOCATION_CREATED: &str = "INSERT INTO discovery_market_supply_locations (
           storage_location_id,
           account_id,
           name,
           ship_from_code,
           ship_from_address,
           is_archived,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, false, $6)
         ON CONFLICT (storage_location_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           name = EXCLUDED.name,
           ship_from_code = EXCLUDED.ship_from_code,
           ship_from_address = EXCLUDED.ship_from_address,
           is_archived = false,
           updated_at = EXCLUDED.updated_at";

const LOCATION_UPDATED: &str = "UPDATE discovery_market_supply_locations
         SET name = $2,
             ship_from_code = $3,
             ship_from_address = $4,
             updated_at = $5
         WHERE storage_location_id = $1";

const LOCATION_ARCHIVED: &str = "UPDATE discovery_market_supply_locations
         SET is_archived = true,
             updated_at = $2
         WHERE storage_location_id = $1";

const ITEM_CREATED: &str = "INSERT INTO discovery_market_supply_items (
           item_id,
           account_id,
           catalog_catalog_item_id,
           product_id,
           selected_options,
           graded_card,
           storage_location_id,
           total_quantity,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (item_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
           product_id = EXCLUDED.product_id,
           selected_options = EXCLUDED.selected_options,
           graded_card = EXCLUDED.graded_card,
           storage_location_id = EXCLUDED.storage_location_id,
           total_quantity = EXCLUDED.total_quantity,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE discovery_market_supply_items.last_stream_version < EXCLUDED.last_stream_version";

const ITEM_ADJUSTED: &str = "UPDATE discovery_market_supply_items
         SET total_quantity = total_quantity + $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE item_id = $1
           AND last_stream_version < $4";

const HOLD_PLACED: &str = "INSERT INTO discovery_market_supply_holds (
           hold_id,
           item_id,
           quantity,
           status,
           released_at,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, 'active', NULL, $4, $5)
         ON CONFLICT (hold_id) DO UPDATE SET
           item_id = EXCLUDED.item_id,
           quantity = EXCLUDED.quantity,
           status = EXCLUDED.status,
           released_at = EXCLUDED.released_at,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE discovery_market_supply_holds.last_stream_version < EXCLUDED.last_stream_version";

/// The converted and extended holds' shared statement.
const HOLD_TOUCHED: &str = "UPDATE discovery_market_supply_holds
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3";

const HOLD_TERMINAL: &str = "UPDATE discovery_market_supply_holds
     SET status = $2,
         released_at = $3,
         updated_at = $4,
         last_stream_version = $5
     WHERE hold_id = $1
       AND last_stream_version < $5
     RETURNING item_id";

const LISTING_SUPPLY: &str = "UPDATE discovery_market_listings AS listing
     SET supply_total_quantity = supply.total_quantity,
         active_held_quantity = COALESCE(holds.held_quantity, 0)
     FROM discovery_market_supply_items AS supply
     LEFT JOIN (
       SELECT item_id, SUM(quantity)::integer AS held_quantity
       FROM discovery_market_supply_holds
       WHERE status = 'active'
       GROUP BY item_id
     ) AS holds
       ON holds.item_id = supply.item_id
     WHERE supply.item_id = $1
       AND listing.inventory_item_id = supply.item_id
     RETURNING listing.listing_id";

pub struct Inventory {
    pub indexing: bool,
}

impl Projection for Inventory {
    const REPLAY: Replay = INVENTORY;
    const ORDER: u32 = INVENTORY_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let data = &row.payload;
        let recorded = || Bind::text(&row.recorded_at);
        let version = || Bind::int(row.version);
        match row.kind.as_str() {
            "inventory.storage-location.created" => {
                let binds = [
                    Bind::value(field(data, "storageLocationId")?)?,
                    Bind::value(field(data, "accountId")?)?,
                    Bind::value(field(data, "name")?)?,
                    Bind::value(field(data, "shipFromCode")?)?,
                    address(field(data, "shipFromAddress")?),
                    recorded(),
                ];
                execute(handler, LOCATION_CREATED, &binds).await.map(drop)
            }
            "inventory.storage-location.updated" => {
                let binds = [
                    Bind::value(field(data, "storageLocationId")?)?,
                    Bind::value(field(data, "name")?)?,
                    Bind::value(field(data, "shipFromCode")?)?,
                    address(field(data, "shipFromAddress")?),
                    recorded(),
                ];
                execute(handler, LOCATION_UPDATED, &binds).await.map(drop)
            }
            "inventory.storage-location.archived" => {
                let binds = [Bind::value(field(data, "storageLocationId")?)?, recorded()];
                execute(handler, LOCATION_ARCHIVED, &binds).await.map(drop)
            }
            "inventory.item.created" => {
                let item = field(data, "itemId")?;
                let options = match field(data, "selectedOptions")? {
                    Some(options @ Value::Array(_)) => js::stringify(options),
                    _ => "[]".to_owned(),
                };
                // `gradedCard === null || typeof gradedCard !== "object"`: an
                // array is an object and is kept.
                let graded = match field(data, "gradedCard")? {
                    Some(card @ (Value::Object(_) | Value::Array(_))) => {
                        Bind::Text(js::stringify(card))
                    }
                    _ => Bind::Null,
                };
                let binds = [
                    Bind::value(item)?,
                    Bind::value(field(data, "accountId")?)?,
                    Bind::value(field(data, "catalogItemId")?)?,
                    Bind::value(field(data, "productId")?)?,
                    Bind::Text(options),
                    graded,
                    Bind::value(field(data, "storageLocationId")?)?,
                    Bind::value(field(data, "totalQuantity")?)?,
                    version(),
                    recorded(),
                ];
                execute(handler, ITEM_CREATED, &binds).await?;
                self.recompute(handler, row, Bind::value(item)?).await
            }
            "inventory.item.adjusted" => {
                let item = field(data, "itemId")?;
                let binds = [
                    Bind::value(item)?,
                    Bind::value(field(data, "quantityDelta")?)?,
                    recorded(),
                    version(),
                ];
                execute(handler, ITEM_ADJUSTED, &binds).await?;
                self.recompute(handler, row, Bind::value(item)?).await
            }
            "inventory.hold.placed" => {
                let item = field(data, "itemId")?;
                let binds = [
                    Bind::value(field(data, "holdId")?)?,
                    Bind::value(item)?,
                    Bind::value(field(data, "quantity")?)?,
                    version(),
                    recorded(),
                ];
                execute(handler, HOLD_PLACED, &binds).await?;
                self.recompute(handler, row, Bind::value(item)?).await
            }
            "inventory.hold.converted" | "inventory.hold.extended" => {
                let binds = [Bind::value(field(data, "holdId")?)?, recorded(), version()];
                execute(handler, HOLD_TOUCHED, &binds).await.map(drop)
            }
            "inventory.hold.released" => {
                self.terminal(handler, row, "released", "releasedAt").await
            }
            "inventory.hold.expired" => self.terminal(handler, row, "expired", "expiredAt").await,
            "inventory.hold.consumed" => {
                self.terminal(handler, row, "consumed", "consumedAt").await
            }
            _ => Err(Error::State),
        }
    }
}

/// `JSON.stringify(shipFromAddress ?? {})`.
fn address(value: Option<&Value>) -> Bind {
    match value {
        None | Some(Value::Null) => Bind::Text(js::stringify(&json!({}))),
        Some(v) => Bind::Text(js::stringify(v)),
    }
}

impl Inventory {
    /// `markDiscoveryMarketSupplyHoldTerminal`, then the item's supply when a
    /// hold changed (`if (itemId)`: a non-empty item id).
    async fn terminal(
        &self,
        handler: &mut Handler<'_>,
        row: &Fact,
        status: &str,
        at: &str,
    ) -> Result<(), Error> {
        let data = &row.payload;
        let binds = [
            Bind::value(field(data, "holdId")?)?,
            Bind::text(status),
            Bind::value(field(data, at)?)?,
            Bind::text(&row.recorded_at),
            Bind::int(row.version),
        ];
        let released = query(handler, HOLD_TERMINAL, &binds).await?;
        match first_text(&released, 0)? {
            Some(item) if !item.is_empty() => self.recompute(handler, row, Bind::Text(item)).await,
            _ => Ok(()),
        }
    }

    /// `recomputeDiscoveryMarketListingSupply`, then
    /// `refreshAvailabilityListingPatches` over the listings it updated.
    async fn recompute(
        &self,
        handler: &mut Handler<'_>,
        row: &Fact,
        item: Bind,
    ) -> Result<(), Error> {
        let listings = ids(&query(handler, LISTING_SUPPLY, &[item]).await?)?;
        for listing in &listings {
            refresh_feed_row(handler, row, listing, "availability", self.indexing).await?;
            emit_listing_patch(handler, row, listing).await?;
        }
        Ok(())
    }
}
