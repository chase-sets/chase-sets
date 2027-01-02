//! What a seller's listings are judged by before eBay has them (`readState` of
//! `ebay-publication/api/new-listings.ts` and `readNewListingFacts`), for the job that lists
//! them and for the page that shows their seller what it would do.
use super::{Stop, get};
use crate::{
    Refusal,
    judge::{self, Facts, Slab},
    matching::{self, Scan},
};
use chase_sets_channels_desired_state_runner::{
    compose::{Connection, EBAY},
    postgres::{buffer, presented, publishable_units, settings},
};
use chase_sets_channels_ebay_setup_check_runner::{postgres::problems, problems::LOCATION};
use chase_sets_channels_ebay_setup_runner::Selection;
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::Value;

pub(crate) const CHECK: &str = "SELECT state FROM channels_ebay_listing_checks WHERE binding_id=$1";
/// The graded cards the last finished check saw for sale on eBay, whatever the seller answered
/// about them. Null when there is no such check to read: none ran, or its list is shown
/// beside a confirmation that failed.
pub(crate) const LISTED: &str = "SELECT CASE WHEN result ? 'rows' AND NOT result ? 'state' THEN COALESCE((
       SELECT jsonb_agg(jsonb_build_object('certificate',seen->>'certificate','title',seen->>'title'))
       FROM jsonb_array_elements((result->'rows')||COALESCE(result#>'{legacy,rows}','[]')) seen
       WHERE seen->>'certificate' IS NOT NULL AND seen->>'quantity' IS DISTINCT FROM '0' AND NOT seen ? 'ended'
     ),'[]') END AS listed
     FROM channels_ebay_listing_checks WHERE binding_id=$1";
pub(crate) const FACTS: &str = "SELECT listing.*,COALESCE(availability.status,'available') AS seller_availability_status,
       item.total_quantity,item.storage_location_id,
       settings.publish_quantity_cap,settings.low_stock_withhold_units,
       allocation.mode AS allocation_mode,allocation.partitions AS allocation_partitions,
       (SELECT COALESCE(SUM(hold.quantity),0) FROM channels_inventory_hold_facts hold
         WHERE hold.item_id=listing.inventory_item_id AND hold.status='active') AS held_quantity,
       ARRAY(SELECT category.category_id FROM channels_catalog_item_category_facts category
         WHERE category.catalog_item_id=listing.catalog_item_id AND category.assigned ORDER BY category.category_id) AS category_ids,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('categoryId', category.category_id,
           'gameName', category_fact.ebay_game_name) ORDER BY category.category_id)
         FROM channels_catalog_item_category_facts category
         LEFT JOIN channels_catalog_category_facts category_fact ON category_fact.category_id=category.category_id
         WHERE category.catalog_item_id=listing.catalog_item_id AND category.assigned), '[]'::jsonb) AS ebay_game_categories,
       ARRAY(SELECT reference.external_key FROM channels_external_product_reference_facts reference
         WHERE reference.provider_key='ebay' AND reference.link_state='linked'
           AND reference.catalog_item_id=listing.catalog_item_id
           AND reference.selected_option_key=listing.selected_option_key ORDER BY reference.external_key) AS products
     FROM channels_listing_publication_facts listing
     LEFT JOIN channels_inventory_item_facts item ON item.item_id=listing.inventory_item_id AND item.account_id=listing.account_id
     LEFT JOIN channels_inventory_allocation_facts allocation ON allocation.item_id=listing.inventory_item_id
       AND allocation.account_id=listing.account_id
     LEFT JOIN channels_connection_publication_settings settings ON settings.connection_id=$2
     LEFT JOIN channels_seller_availability_facts availability ON availability.account_id=listing.account_id
     WHERE listing.account_id=$1 AND listing.listing_id=ANY($3::text[])
     ORDER BY listing.item_title,listing.listing_id";

/// What the seller has to do before anything can be listed (`NewListingNeed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Need {
    Access,
    Checking,
    Matches,
    Review,
    Settings,
    Setup,
}

impl Need {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Access => "access",
            Self::Checking => "checking",
            Self::Matches => "matches",
            Self::Review => "review",
            Self::Settings => "settings",
            Self::Setup => "setup",
        }
    }
}

/// What a seller's listings can be judged by now.
pub struct Ground {
    /// What comes first, so that nothing is listed yet.
    pub need: Option<Need>,
    /// Also there while only the setup is in the way: a listing that may be up already still has
    /// to be looked for.
    pub scope: Option<judge::Scope>,
}

/// What came of the seller's last check, or that one is running.
pub(crate) async fn check(handler: &Handler<'_>, binding: &str) -> Result<Option<String>, Error> {
    let rows = handler.rows(CHECK, &[&binding]).await?;
    rows.first().map(|row| get(row, "state")).transpose()
}

/// The check that links can be added to: a finished one of the setup in use now.
pub(crate) fn finished<'a>(
    of: &matching::Scope,
    last: Option<&'a Scan>,
    check: Option<&str>,
) -> Option<&'a Scan> {
    last.filter(|scan| {
        scan.connection_id == of.connection_id
            && scan.setup_generation == of.setup_generation
            && check.is_none_or(|state| state == "complete")
    })
}

/// The graded cards the seller's last check saw for sale on eBay, or None without a check that says
/// (`readListedSlabs`).
pub async fn listed(handler: &Handler<'_>, binding: &str) -> Result<Option<Vec<Slab>>, Error> {
    let rows = handler.rows(LISTED, &[&binding]).await?;
    let slabs: Option<Value> = match rows.first() {
        Some(row) => get(row, "listed")?,
        None => None,
    };
    let slabs = slabs.map(serde_json::from_value).transpose();
    slabs.map_err(|_| Error::State)
}

/// `readState` of a seller whose setup is `setup` and whose last committed check is `last`.
pub async fn ground(
    handler: &Handler<'_>,
    account: &str,
    of: &matching::Scope,
    setup: Selection,
    last: Option<&Scan>,
) -> Result<Ground, Stop> {
    let check = check(handler, &of.binding_id).await?;
    let settings = settings(handler, &of.connection_id).await?;
    let listed = listed(handler, &of.binding_id).await?;
    let (id, generation) = (&of.connection_id, of.setup_generation);
    let problems = problems(handler, account, id, generation).await?;
    let problems = problems.ok_or(Refusal::InvalidSelection)?;
    let first = |need| {
        Ok(Ground {
            need: Some(need),
            scope: None,
        })
    };
    if !of.writable {
        return first(Need::Access);
    }
    if check.as_deref() == Some("checking") {
        return first(Need::Checking);
    }
    let (Some(scan), Some(listed)) = (finished(of, last, check.as_deref()), listed) else {
        return first(Need::Matches);
    };
    if scan.unidentified {
        return first(Need::Review);
    }
    // What the seller has on eBay outside the Inventory API must be known as well.
    if scan.legacy.as_deref() != Some("complete") {
        return first(Need::Matches);
    }
    let Some(settings) = settings else {
        return first(Need::Settings);
    };
    let is_broken = problems.iter().any(|problem| problem.item != LOCATION);
    Ok(Ground {
        need: is_broken.then_some(Need::Setup),
        scope: Some(judge::Scope {
            connection: Connection {
                id: id.clone(),
                account: account.to_owned(),
                provider: EBAY.into(),
                connected: true,
            },
            settings,
            setup,
            problems,
            scan: scan.clone(),
            listed,
        }),
    })
}

/// What Chase Sets knows of these listings now, by their names (`readNewListingFacts`). One it
/// knows nothing of is left out.
pub async fn facts(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
    listings: &[&str],
) -> Result<Vec<Facts>, Error> {
    let buffer = buffer(handler).await?;
    if listings.is_empty() {
        return Ok(Vec::new());
    }
    let rows = handler
        .rows(FACTS, &[&account, &connection, &listings])
        .await?;
    let facts = rows.iter().map(|row| {
        let units = [
            get(row, "publish_quantity_cap")?,
            get(row, "low_stock_withhold_units")?,
        ];
        let quantity = publishable_units(row, connection, units, buffer)?;
        Ok(Facts {
            listing_id: get(row, "listing_id")?,
            listing: presented(row, EBAY, get(row, "category_ids")?, quantity)?,
            item_id: get(row, "inventory_item_id")?,
            storage: get(row, "storage_location_id")?,
            products: get(row, "products")?,
            games: games(&get(row, "ebay_game_categories")?),
        })
    });
    facts.collect()
}

/// The card's categories with the name Catalog gives each one's game on eBay.
fn games(stored: &Value) -> Vec<(String, Option<String>)> {
    let text = |row: &Value, name: &str| row[name].as_str().map(str::to_owned);
    let rows = stored.as_array().into_iter().flatten();
    rows.filter_map(|row| Some((text(row, "categoryId")?, text(row, "gameName"))))
        .collect()
}
