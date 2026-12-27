//! The second step, `linkDueListings`: each of a seller's listings manages the
//! TCGplayer listing the seller already had for the same product, as far as the
//! newest export and Inventory's links tell. TCGplayer is sent nothing for it.
use super::{CHANNELS, INVENTORY, Pass, WORKING, acting, execute, get, rows};
use crate::links::{self, Listing, LiveRow, Product, plan};
use chase_sets_channels_desired_state_runner::postgres::{Existing, link_existing};
use chase_sets_inventory_channel_sku_read_port::postgres::decided;
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    steps::{Fault, Steps},
};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};
use tokio_postgres::types::ToSql;

/// `skusPerRead`: how many SKUs Inventory is asked for at once.
pub(crate) const READ: usize = 1_000;
/// `changesPerPass`: how many of a store's listings one pass changes.
pub(crate) const CHANGES: usize = 200;

// The statements keep the incumbent's text; the tests compare them with it.
pub(crate) const UNLINKED: &str = "SELECT connection.connection_id,connection.account_id,newest.snapshot_id
         FROM channel_connections AS connection
         JOIN LATERAL (SELECT snapshot.snapshot_id FROM channel_inventory_snapshots AS snapshot
           WHERE snapshot.connection_id=connection.connection_id AND snapshot.surface='live'
           ORDER BY snapshot.snapshot_generation DESC LIMIT 1) AS newest ON true
         LEFT JOIN channel_live_export_consumer AS consumer ON consumer.connection_id=connection.connection_id
         WHERE connection.provider_key='tcgplayer' AND connection.status='active'
           AND (consumer.listings_linked_at IS NULL OR consumer.listings_linked_at<now()-interval '5 minutes')
         ORDER BY consumer.listings_linked_at NULLS FIRST,connection.connection_id LIMIT 20";
pub(crate) const LIVE_ROWS: &str =
    "SELECT external_key,condition_text FROM channel_inventory_snapshot_rows WHERE snapshot_id=$1";
pub(crate) const LISTINGS: &str = "SELECT listing.listing_id,listing.inventory_item_id,listing.catalog_item_id,listing.selected_option_key,
              listing.listing_status,link.external_listing_id,link.publish_state
       FROM channels_listing_publication_facts AS listing
       LEFT JOIN channels_channel_listing_links AS link
         ON link.connection_id=$1 AND link.listing_id=listing.listing_id
       WHERE listing.account_id=$2 ORDER BY listing.listing_id";
pub(crate) const HANDED_OVER: &str =
    "INSERT INTO channel_tcgplayer_row_handovers (connection_id,sku_id,handed_over_at,listing_id)
         SELECT $1,handover.sku_id,now(),handover.listing_id
         FROM unnest($2::text[],$3::text[]) AS handover(sku_id,listing_id) ON CONFLICT DO NOTHING";
pub(crate) const LINKED: &str = "INSERT INTO channel_live_export_consumer (connection_id,listings_linked_at)
           VALUES ($1,now()-CASE WHEN $2::boolean THEN interval '0' ELSE interval '5 minutes' END)
           ON CONFLICT (connection_id) DO UPDATE SET listings_linked_at=EXCLUDED.listings_linked_at";

/// A store and the newest snapshot of what it has on TCGplayer.
struct Store {
    connection: String,
    account: String,
    snapshot: String,
}

/// Every five minutes for each store, because Inventory matches SKUs and sellers
/// add listings between two exports.
pub(super) async fn link_listings(pass: &mut Pass<'_, '_>) -> Result<(), Error> {
    let due = async |handler: &mut Handler<'_>| {
        let due = rows(handler, UNLINKED, &[]).await?;
        let stores = due.iter().map(|row| {
            Ok(Store {
                connection: get(row, 0)?,
                account: get(row, 1)?,
                snapshot: get(row, 2)?,
            })
        });
        stores.collect()
    };
    pass.step("listing-links", due, |store| &store.connection, link_store)
        .await
}

/// How many of the store's listings changed.
async fn link_store(steps: &mut Steps<'_>, store: &Store, _until: Duration) -> Result<u64, Fault> {
    let linked = change(steps, store).await;
    // It has had its turn even when it failed. One with more to change is due
    // again at once, behind the stores already waiting.
    let finished = match &linked {
        Ok((_, finished)) => *finished,
        Err(Fault::Failed(_)) => true,
        Err(Fault::Ends(error)) => return Err(Fault::Ends(*error)),
    };
    steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            execute(handler, LINKED, &[&store.connection, &finished]).await
        })
        .await?;
    linked.map(|(changed, _)| changed)
}

/// `linkConnection`: how many listings changed, and whether every change it found
/// was made.
async fn change(steps: &mut Steps<'_>, store: &Store) -> Result<(u64, bool), Fault> {
    let (rows, listings) = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let listings = listings(handler, store).await?;
            if listings.is_empty() {
                return Ok((Vec::new(), listings));
            }
            Ok((live_rows(handler, &store.snapshot).await?, listings))
        })
        .await?;
    if listings.is_empty() {
        return Ok((0, true));
    }
    let products = products(steps, &store.account, &rows, &listings).await?;
    let changes = plan(&rows, &listings, &products);
    let now = &changes[..changes.len().min(CHANGES)];
    // Recorded first: a sale made before the row changes hands belongs to the
    // listing that held it.
    let given = now
        .iter()
        .filter_map(|change| Some((change.handed_over?, change.listing.id.as_str())));
    let (skus, holders): (Vec<_>, Vec<_>) = given.unzip();
    if !skus.is_empty() {
        steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                let values: [&(dyn ToSql + Sync); 3] = [&store.connection, &skus, &holders];
                execute(handler, HANDED_OVER, &values).await
            })
            .await?;
    }
    let mut changed = 0;
    for change in now {
        if steps.elapsed() >= WORKING {
            return Ok((changed, false));
        }
        let existing = Existing {
            connection: &store.connection,
            listing: &change.listing.id,
            inventory_item: &change.listing.inventory_item,
            external_listing: change.external,
        };
        // A listing that moved meanwhile is planned again in the next pass.
        let linked = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                link_existing(handler, acting(&store.account), &existing).await
            })
            .await?;
        changed += u64::from(linked);
    }
    Ok((changed, changes.len() <= CHANGES))
}

async fn live_rows(handler: &Handler<'_>, snapshot: &str) -> Result<Vec<LiveRow>, Error> {
    let found = rows(handler, LIVE_ROWS, &[&snapshot]).await?;
    let mut live = Vec::with_capacity(found.len());
    for row in &found {
        live.extend(LiveRow::new(get(row, 0)?, get(row, 1)?));
    }
    Ok(live)
}

async fn listings(handler: &Handler<'_>, store: &Store) -> Result<Vec<Listing>, Error> {
    let found = rows(handler, LISTINGS, &[&store.connection, &store.account]).await?;
    let listings = found.iter().map(|row| {
        Ok(Listing {
            id: get(row, 0)?,
            inventory_item: get(row, 1)?,
            product: Product {
                item: get(row, 2)?,
                options: get(row, 3)?,
            },
            status: get(row, 4)?,
            external: get(row, 5)?,
            publish_state: get(row, 6)?,
        })
    });
    listings.collect()
}

/// What Inventory decided each SKU is that the export lists or a listing manages. It
/// fails when the pass is over before Inventory was asked for all of them.
async fn products(
    steps: &mut Steps<'_>,
    account: &str,
    rows: &[LiveRow],
    listings: &[Listing],
) -> Result<HashMap<String, Option<Product>>, Error> {
    let listed = rows.iter().map(|row| row.sku.as_str());
    let managed = listings
        .iter()
        .filter_map(|listing| links::sku(listing.external.as_deref()?));
    let mut asked = HashSet::with_capacity(rows.len());
    let skus = listed.chain(managed).filter(|sku| asked.insert(*sku));
    let skus: Vec<&str> = skus.collect();
    let until = Instant::now() + WORKING.saturating_sub(steps.elapsed());
    let decided = steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            let mut products = Vec::with_capacity(skus.len());
            for skus in skus.chunks(READ) {
                if Instant::now() >= until {
                    return Err(Error::Database);
                }
                products.extend(decided(handler, account, skus).await?);
            }
            Ok(products)
        })
        .await?;
    let products = decided.into_iter().map(|decided| {
        let product = decided.product.map(|product| {
            let options = links::option_key(&product.options).ok_or(Error::State)?;
            Ok::<_, Error>(Product {
                item: product.item,
                options,
            })
        });
        Ok((decided.sku, product.transpose()?))
    });
    products.collect()
}
