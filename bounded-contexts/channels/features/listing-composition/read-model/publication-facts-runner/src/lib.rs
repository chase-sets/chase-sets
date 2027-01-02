//! The leased Channels publication facts replay passes: what Channels keeps of
//! Catalog items, Inventory items and Marketplace listings for composing channel
//! listings, and its own publication state. Each group runs with its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored fact becomes the write of the incumbent
//! `buildChannelCatalogFactsProjectionHandlers`,
//! `buildChannelInventoryFactsProjectionHandlers` or
//! `buildChannelMarketplaceFactsProjectionHandlers`, or the writes of the
//! state handlers (`state`), with the values node-postgres would bind. See the
//! README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
mod state;
#[cfg(test)]
mod state_tests;
#[cfg(test)]
mod tests;

/// The manifest subscriptions' types in its order, which each event page binds.
pub const CATALOG_EVENT_TYPES: [&str; 8] = [
    "catalog.category.created",
    "catalog.category.revised",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.external-product-reference-linked",
    "catalog.catalog-item.external-product-reference-unlinked",
    "catalog.catalog-item.external-catalog-item-reference-linked",
    "catalog.catalog-item.external-catalog-item-reference-unlinked",
];
pub const INVENTORY_EVENT_TYPES: [&str; 9] = [
    "inventory.item.created",
    "inventory.item.adjusted",
    "inventory.hold.placed",
    "inventory.hold.converted",
    "inventory.hold.extended",
    "inventory.hold.released",
    "inventory.hold.expired",
    "inventory.hold.consumed",
    "inventory.channel-stock-allocation.set",
];
pub const MARKETPLACE_EVENT_TYPES: [&str; 11] = [
    "marketplace.listing.created",
    "marketplace.listing.price-updated",
    "marketplace.listing.quantity-cap-updated",
    "marketplace.listing.certification-number-set",
    "marketplace.listing.published",
    "marketplace.listing.paused",
    "marketplace.listing.auto-unlisted",
    "marketplace.listing.operator-unlisted",
    "marketplace.listing.withdrawn",
    "marketplace.seller-listing-availability.enabled",
    "marketplace.seller-listing-availability.disabled",
];
pub const STATE_EVENT_TYPES: [&str; 17] = [
    "channels.connection.connected",
    "channels.connection.activated",
    "channels.connection.paused",
    "channels.connection.resumed",
    "channels.connection.disconnected",
    "channels.channel-publication-configuration.settings-replaced",
    "channels.channel-publication-configuration.shipped-message-replaced",
    "channels.channel-publication-configuration.mapping-candidate-recorded",
    "channels.channel-publication-configuration.mapping-review-decided",
    "channels.channel-listing.desired-state-changed",
    "channels.channel-listing.existing-ended",
    "channels.channel-listing.existing-managed",
    "channels.channel-listing.publication-blocked",
    "channels.channel-listing.publication-recorded",
    "channels.channel-listing-reconciliation.run-enqueued",
    "channels.channel-listing-reconciliation.chunk-drained",
    "channels.channel-listing-reconciliation.run-settled",
];

const fn replay(
    subscription: &'static str,
    projection: &'static str,
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    lease: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription,
        projection,
        source,
        target: "channels",
        version,
        revision: 1,
        checkpoint,
        lease,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "channel publication fact mutation rejected",
        interrupted: "channel publication fact transaction interrupted",
    }
}

pub const CATALOG_REPLAY: Replay = replay(
    "channels.channel-catalog-publication-facts",
    "channel-catalog-publication-facts",
    "catalog",
    2,
    "channel-catalog-publication-facts:catalog:v2",
    "projection-group:channels.channel-catalog-publication-facts",
    &CATALOG_EVENT_TYPES,
);
pub const INVENTORY_REPLAY: Replay = replay(
    "channels.channel-inventory-publication-facts",
    "channel-inventory-publication-facts",
    "inventory",
    2,
    "channel-inventory-publication-facts:inventory:v2",
    "projection-group:channels.channel-inventory-publication-facts",
    &INVENTORY_EVENT_TYPES,
);
pub const MARKETPLACE_REPLAY: Replay = replay(
    "channels.channel-marketplace-publication-facts",
    "channel-marketplace-publication-facts",
    "marketplace",
    1,
    "channel-marketplace-publication-facts:marketplace:v1",
    "projection-group:channels.channel-marketplace-publication-facts",
    &MARKETPLACE_EVENT_TYPES,
);
pub const STATE_REPLAY: Replay = replay(
    "channels.channel-owned-publication-state",
    "channel-owned-publication-state",
    "channels",
    1,
    "channel-owned-publication-state:channels:v1",
    "projection-group:channels.channel-owned-publication-state",
    &STATE_EVENT_TYPES,
);

/// The group a pass or plan is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Catalog,
    Inventory,
    Marketplace,
    /// Channels' own publication state.
    State,
}

impl Group {
    pub const fn replay(self) -> &'static Replay {
        match self {
            Group::Catalog => &CATALOG_REPLAY,
            Group::Inventory => &INVENTORY_REPLAY,
            Group::Marketplace => &MARKETPLACE_REPLAY,
            Group::State => &STATE_REPLAY,
        }
    }

    /// The group's `ownedTables`. Its reset is replay-only.
    pub const fn owned_tables(self) -> &'static [&'static str] {
        match self {
            Group::Catalog => &[
                "channels_catalog_item_category_facts",
                "channels_catalog_category_facts",
                "channels_external_product_reference_facts",
                "channels_external_catalog_item_reference_facts",
            ],
            Group::Inventory => &[
                "channels_inventory_item_facts",
                "channels_inventory_hold_facts",
                "channels_inventory_allocation_facts",
            ],
            Group::Marketplace => &[
                "channels_listing_publication_facts",
                "channels_seller_availability_facts",
            ],
            Group::State => &[
                "channels_connection_facts",
                "channels_connection_publication_settings",
                "channels_connection_shipped_message_settings",
                "channels_channel_mappings",
                "channels_channel_listing_links",
                "channels_listing_reconciliation_runs",
                "channels_channel_publication_operations",
            ],
        }
    }
}

// The incumbent's statements, byte for byte.
/// An Inventory item as created.
pub const ITEM_CREATED_SQL: &str = r#"INSERT INTO channels_inventory_item_facts
           (item_id, account_id, catalog_item_id, storage_location_id, total_quantity, updated_at, item_stream_version)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (item_id) DO UPDATE SET
           account_id = EXCLUDED.account_id, catalog_item_id = EXCLUDED.catalog_item_id,
           storage_location_id = EXCLUDED.storage_location_id,
           total_quantity = EXCLUDED.total_quantity, updated_at = EXCLUDED.updated_at,
           item_stream_version = EXCLUDED.item_stream_version
         WHERE channels_inventory_item_facts.item_stream_version < EXCLUDED.item_stream_version"#;
/// An item's quantity change.
pub const ITEM_ADJUSTED_SQL: &str = r#"UPDATE channels_inventory_item_facts
         SET total_quantity = total_quantity + $2, updated_at = $3, item_stream_version = $4
         WHERE item_id = $1 AND item_stream_version < $4"#;
/// A hold as placed.
pub const HOLD_PLACED_SQL: &str = r#"INSERT INTO channels_inventory_hold_facts
           (hold_id, item_id, quantity, status, updated_at, hold_stream_version)
         VALUES ($1,$2,$3,'active',$4,$5)
         ON CONFLICT (hold_id) DO UPDATE SET
           item_id = EXCLUDED.item_id, quantity = EXCLUDED.quantity, status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at, hold_stream_version = EXCLUDED.hold_stream_version
         WHERE channels_inventory_hold_facts.hold_stream_version < EXCLUDED.hold_stream_version"#;
/// `projectChannelInventoryAllocationFact`.
pub const ALLOCATION_SQL: &str = r#"INSERT INTO channels_inventory_allocation_facts
       (item_id,account_id,mode,partitions,updated_at,allocation_stream_version)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6)
     ON CONFLICT (item_id) DO UPDATE SET
       account_id=EXCLUDED.account_id, mode=EXCLUDED.mode, partitions=EXCLUDED.partitions,
       updated_at=EXCLUDED.updated_at, allocation_stream_version=EXCLUDED.allocation_stream_version
     WHERE channels_inventory_allocation_facts.allocation_stream_version < EXCLUDED.allocation_stream_version"#;
/// `projectListingCreated`.
pub const LISTING_CREATED_SQL: &str = r#"INSERT INTO channels_listing_publication_facts (
       listing_id, account_id, inventory_item_id, catalog_item_id, price_amount, price_currency_code,
       quantity_cap, selected_options, selected_option_key, listing_status, pause_reason,
       item_title, item_subtitle, product_summary, graded_card, updated_at, listing_stream_version, channel_prices)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'draft',NULL,$10,$11,$12,$13::jsonb,$14,$15,$16::jsonb)
     ON CONFLICT (listing_id) DO UPDATE SET
       account_id=EXCLUDED.account_id, inventory_item_id=EXCLUDED.inventory_item_id,
       catalog_item_id=EXCLUDED.catalog_item_id, price_amount=EXCLUDED.price_amount,
       price_currency_code=EXCLUDED.price_currency_code, quantity_cap=EXCLUDED.quantity_cap,
       selected_options=EXCLUDED.selected_options, selected_option_key=EXCLUDED.selected_option_key,
       listing_status=EXCLUDED.listing_status, pause_reason=NULL, item_title=EXCLUDED.item_title,
       item_subtitle=EXCLUDED.item_subtitle, product_summary=EXCLUDED.product_summary,
       graded_card=EXCLUDED.graded_card, updated_at=EXCLUDED.updated_at,
       listing_stream_version=EXCLUDED.listing_stream_version, channel_prices=EXCLUDED.channel_prices
     WHERE channels_listing_publication_facts.listing_stream_version < EXCLUDED.listing_stream_version"#;
/// `projectListingPrice`.
pub const LISTING_PRICE_SQL: &str = r#"UPDATE channels_listing_publication_facts
     SET price_amount=$2, price_currency_code=$3, updated_at=$4, listing_stream_version=$5, channel_prices=$6::jsonb
     WHERE listing_id=$1 AND listing_stream_version < $5"#;
/// `projectListingQuantity`.
pub const LISTING_QUANTITY_SQL: &str = r#"UPDATE channels_listing_publication_facts
     SET quantity_cap=$2, updated_at=$3, listing_stream_version=$4
     WHERE listing_id=$1 AND listing_stream_version < $4"#;
/// `projectListingCertificationNumber`.
pub const CERTIFICATION_SQL: &str = r#"UPDATE channels_listing_publication_facts
     SET graded_card = jsonb_set(graded_card, '{certificationNumber}', to_jsonb($2::text)),
         updated_at=$3, listing_stream_version=$4
     WHERE listing_id=$1 AND listing_stream_version < $4"#;
/// `projectListingStatus`.
pub const LISTING_STATUS_SQL: &str = r#"UPDATE channels_listing_publication_facts
     SET listing_status=$2, pause_reason=$3, updated_at=$4, listing_stream_version=$5
     WHERE listing_id=$1 AND listing_stream_version < $5"#;
/// `projectAvailability`.
pub const AVAILABILITY_SQL: &str = r#"INSERT INTO channels_seller_availability_facts
       (account_id,status,reason_category,available_again_at,updated_at,availability_stream_version)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (account_id) DO UPDATE SET status=EXCLUDED.status, reason_category=EXCLUDED.reason_category,
       available_again_at=EXCLUDED.available_again_at, updated_at=EXCLUDED.updated_at,
       availability_stream_version=EXCLUDED.availability_stream_version
     WHERE channels_seller_availability_facts.availability_stream_version < EXCLUDED.availability_stream_version"#;
/// `projectCategoryFact`: eBay's name for the game a Category stands for.
pub const CATEGORY_FACT_SQL: &str = r#"INSERT INTO channels_catalog_category_facts (category_id, ebay_game_name, updated_at, category_stream_version)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (category_id) DO UPDATE SET ebay_game_name=CASE WHEN $5 THEN EXCLUDED.ebay_game_name ELSE channels_catalog_category_facts.ebay_game_name END,
       updated_at=EXCLUDED.updated_at, category_stream_version=EXCLUDED.category_stream_version
     WHERE channels_catalog_category_facts.category_stream_version < EXCLUDED.category_stream_version"#;
/// `projectCategory`.
pub const CATEGORY_SQL: &str = r#"INSERT INTO channels_catalog_item_category_facts
       (catalog_item_id,category_id,assigned,updated_at,catalog_item_stream_version)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (catalog_item_id,category_id) DO UPDATE SET assigned=EXCLUDED.assigned,
       updated_at=EXCLUDED.updated_at,catalog_item_stream_version=EXCLUDED.catalog_item_stream_version
     WHERE channels_catalog_item_category_facts.catalog_item_stream_version < EXCLUDED.catalog_item_stream_version"#;
/// `projectProductReference`.
pub const PRODUCT_REFERENCE_SQL: &str = r#"INSERT INTO channels_external_product_reference_facts
       (provider_key,external_key,catalog_item_id,selected_options,selected_option_key,link_state,updated_at,reference_stream_version)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8)
     ON CONFLICT (provider_key,external_key) DO UPDATE SET catalog_item_id=EXCLUDED.catalog_item_id,
       selected_options=CASE WHEN EXCLUDED.link_state='linked' THEN EXCLUDED.selected_options ELSE channels_external_product_reference_facts.selected_options END,
       selected_option_key=CASE WHEN EXCLUDED.link_state='linked' THEN EXCLUDED.selected_option_key ELSE channels_external_product_reference_facts.selected_option_key END,
       link_state=EXCLUDED.link_state,updated_at=EXCLUDED.updated_at,reference_stream_version=EXCLUDED.reference_stream_version
     WHERE channels_external_product_reference_facts.reference_stream_version < EXCLUDED.reference_stream_version"#;
/// `projectCatalogReference`.
pub const CATALOG_REFERENCE_SQL: &str = r#"INSERT INTO channels_external_catalog_item_reference_facts
       (provider_key,external_key,catalog_item_id,link_state,updated_at,reference_stream_version)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (provider_key,external_key) DO UPDATE SET catalog_item_id=EXCLUDED.catalog_item_id,
       link_state=EXCLUDED.link_state,updated_at=EXCLUDED.updated_at,reference_stream_version=EXCLUDED.reference_stream_version
     WHERE channels_external_catalog_item_reference_facts.reference_stream_version < EXCLUDED.reference_stream_version"#;
/// `projectHoldStatus`.
pub const HOLD_STATUS_SQL: &str = r#"UPDATE channels_inventory_hold_facts SET status=$2,updated_at=$3,hold_stream_version=$4
     WHERE hold_id=$1 AND hold_stream_version < $4"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent handler throws (a Catalog fact outside its item streams, a
    /// certification number that is not a non-empty string, a null selection,
    /// settings, mapping candidate or outcome, a desired state out of
    /// sequence), which quarantines the stream.
    Poison,
    /// An array or object where the incumbent binds a scalar. This port does
    /// not build node-postgres's text for one; the group stalls.
    Coercion(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(data: &Map<String, Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(name) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// `textOrNull`: a string as itself, anything else NULL.
fn text(data: &Map<String, Value>, name: &str) -> Option<String> {
    data.get(name).and_then(Value::as_str).map(str::to_owned)
}

fn some(text: &str) -> Option<String> {
    Some(text.to_owned())
}

/// `channelPrices`: what the listing is to cost on each channel, of which only amounts
/// written like "5.00" are kept. None where the fact names no prices at all.
fn channel_prices(value: Option<&Value>) -> Option<String> {
    let named = value.filter(|value| !value.is_null())?;
    let kept = ["tcgplayer", "ebay"].into_iter().filter_map(|channel| {
        let amount = named.get(channel)?.as_str()?;
        is_amount(amount).then(|| (channel.to_owned(), json!(amount)))
    });
    Some(js::stringify(&Value::Object(kept.collect())))
}

/// `^(?!0\.00$)(0|[1-9][0-9]{0,9})\.[0-9]{2}$`
fn is_amount(text: &str) -> bool {
    let Some((whole, cents)) = text.split_once('.') else {
        return false;
    };
    let digits = |part: &str| part.bytes().all(|byte| byte.is_ascii_digit());
    (1..=10).contains(&whole.len())
        && cents.len() == 2
        && digits(whole)
        && digits(cents)
        && (whole == "0" || !whole.starts_with('0'))
        && text != "0.00"
}

/// `selections`: the entries with a string dimension and option, and no
/// other. A null entry has no members to read, so it throws.
fn selections(value: Option<&Value>) -> Result<Vec<[&str; 2]>, Stop> {
    let Some(Value::Array(entries)) = value else {
        return Ok(Vec::new());
    };
    let mut kept = Vec::with_capacity(entries.len());
    for entry in entries {
        if entry.is_null() {
            return Err(Stop::Poison);
        }
        let member = |name: &str| entry.get(name).and_then(Value::as_str);
        if let (Some(dimension), Some(option)) = (member("dimensionId"), member("optionId")) {
            kept.push([dimension, option]);
        }
    }
    Ok(kept)
}

/// `JSON.stringify(selectedOptions)`, then `deriveChannelSelectedOptionKey`:
/// the trimmed non-empty pairs, ordered by code point (as UTF-8 bytes order).
fn selected(selections: &[[&str; 2]]) -> [Option<String>; 2] {
    let stored: Vec<Value> = selections
        .iter()
        .map(|[dimension, option]| json!({"dimensionId": dimension, "optionId": option}))
        .collect();
    let mut pairs: Vec<[&str; 2]> = selections
        .iter()
        .map(|pair| pair.map(js::trim))
        .filter(|pair| pair.iter().all(|part| !part.is_empty()))
        .collect();
    pairs.sort_unstable();
    let key: Vec<String> = pairs.iter().map(|pair| pair.join(":")).collect();
    [
        Some(js::stringify(&Value::Array(stored))),
        Some(key.join("|")),
    ]
}

/// The incumbent's writes in `group` for a stored fact, in its order; none for
/// another type.
pub fn plan(group: Group, row: &Fact) -> Result<Vec<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !group.replay().event_types.contains(&kind) {
        return Ok(Vec::new());
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let (sql, mut values) = match group {
        Group::Catalog => catalog(row, kind, data)?,
        Group::Inventory => inventory(kind, data)?,
        Group::Marketplace => marketplace(row, kind, data)?,
        Group::State => return state::plan(row, kind, data),
    };
    // Every facts statement binds the fact's recorded time, then its stream version, last.
    // After those a Category's binds whether the fact says anything of marketplaces, and a
    // listing's what it is to cost on each channel.
    values.push(Some(row.recorded_at.clone()));
    values.push(Some(row.version.to_string()));
    if sql == CATEGORY_FACT_SQL {
        values.push(Some(data.contains_key("marketplaceFacts").to_string()));
    }
    if [LISTING_CREATED_SQL, LISTING_PRICE_SQL].contains(&sql) {
        values.push(channel_prices(data.get("channelPrices")));
    }
    Ok(vec![Statement { sql, values }])
}

type Write = (&'static str, Vec<Option<String>>);

fn catalog(row: &Fact, kind: &str, data: &Map<String, Value>) -> Result<Write, Stop> {
    // `extractIdFromStreamId` throws for another stream.
    let item = || row.stream.strip_prefix("catalog.item-").ok_or(Stop::Poison);
    let link = |linked: bool| some(if linked { "linked" } else { "unlinked" });
    Ok(match kind {
        "catalog.category.created" | "catalog.category.revised" => {
            let id = match kind {
                // `String(categoryId)`, which makes text of a member that is not there.
                "catalog.category.created" => match data.get("categoryId") {
                    None => some("undefined"),
                    Some(Value::Null) => some("null"),
                    Some(_) => bind(data, "categoryId")?,
                },
                _ => some(
                    row.stream
                        .strip_prefix("catalog.category-")
                        .ok_or(Stop::Poison)?,
                ),
            };
            let ebay = data
                .get("marketplaceFacts")
                .and_then(|facts| facts.get("ebay"));
            let game = ebay.and_then(|ebay| ebay.get("gameName"));
            let game = game.and_then(Value::as_str).map(str::to_owned);
            (CATEGORY_FACT_SQL, vec![id, game])
        }
        "catalog.catalog-item.category-assigned" | "catalog.catalog-item.category-removed" => {
            let assigned = kind == "catalog.catalog-item.category-assigned";
            let item = item()?;
            (
                CATEGORY_SQL,
                vec![
                    some(item),
                    bind(data, "categoryId")?,
                    Some(assigned.to_string()),
                ],
            )
        }
        "catalog.catalog-item.external-product-reference-linked"
        | "catalog.catalog-item.external-product-reference-unlinked" => {
            let linked = kind == "catalog.catalog-item.external-product-reference-linked";
            let selections = if linked {
                selections(data.get("selectedOptions"))?
            } else {
                Vec::new()
            };
            let item = item()?;
            let [options, key] = selected(&selections);
            (
                PRODUCT_REFERENCE_SQL,
                vec![
                    bind(data, "providerKey")?,
                    bind(data, "externalKey")?,
                    some(item),
                    options,
                    key,
                    link(linked),
                ],
            )
        }
        _ => {
            let linked = kind == "catalog.catalog-item.external-catalog-item-reference-linked";
            let item = item()?;
            (
                CATALOG_REFERENCE_SQL,
                vec![
                    bind(data, "providerKey")?,
                    bind(data, "externalKey")?,
                    some(item),
                    link(linked),
                ],
            )
        }
    })
}

fn inventory(kind: &str, data: &Map<String, Value>) -> Result<Write, Stop> {
    let hold = |status: &str| -> Result<Write, Stop> {
        Ok((HOLD_STATUS_SQL, vec![bind(data, "holdId")?, some(status)]))
    };
    Ok(match kind {
        "inventory.item.created" => (
            ITEM_CREATED_SQL,
            vec![
                bind(data, "itemId")?,
                bind(data, "accountId")?,
                bind(data, "catalogItemId")?,
                bind(data, "storageLocationId")?,
                bind(data, "totalQuantity")?,
            ],
        ),
        "inventory.item.adjusted" => (
            ITEM_ADJUSTED_SQL,
            vec![bind(data, "itemId")?, bind(data, "quantityDelta")?],
        ),
        "inventory.hold.placed" => (
            HOLD_PLACED_SQL,
            vec![
                bind(data, "holdId")?,
                bind(data, "itemId")?,
                bind(data, "quantity")?,
            ],
        ),
        "inventory.hold.converted" | "inventory.hold.extended" => hold("active")?,
        "inventory.hold.released" => hold("released")?,
        "inventory.hold.expired" => hold("expired")?,
        "inventory.hold.consumed" => hold("consumed")?,
        _ => (
            ALLOCATION_SQL,
            vec![
                bind(data, "inventoryItemId")?,
                bind(data, "accountId")?,
                bind(data, "mode")?,
                // `JSON.stringify(undefined)` is undefined, bound as NULL.
                data.get("partitions").map(js::stringify),
            ],
        ),
    })
}

fn marketplace(row: &Fact, kind: &str, data: &Map<String, Value>) -> Result<Write, Stop> {
    // `streamId.replace` drops the first occurrence, wherever it is.
    let listing = || Some(row.stream.replacen("marketplace.listing-", "", 1));
    let status = |status: &str, reason: Option<String>| {
        (LISTING_STATUS_SQL, vec![listing(), some(status), reason])
    };
    let availability = |available: bool| -> Result<Write, Stop> {
        let member = |name: &str| if available { None } else { text(data, name) };
        Ok((
            AVAILABILITY_SQL,
            vec![
                bind(data, "accountId")?,
                some(if available {
                    "available"
                } else {
                    "unavailable"
                }),
                member("reasonCategory"),
                member("availableAgainAt"),
            ],
        ))
    };
    Ok(match kind {
        "marketplace.listing.created" => {
            let [options, key] = selected(&selections(data.get("selectedOptions"))?);
            (
                LISTING_CREATED_SQL,
                vec![
                    bind(data, "listingId")?,
                    bind(data, "accountId")?,
                    bind(data, "inventoryItemId")?,
                    bind(data, "catalogItemId")?,
                    bind(data, "priceAmount")?,
                    text(data, "priceCurrencyCode"),
                    bind(data, "quantityCap")?,
                    options,
                    key,
                    text(data, "itemTitle"),
                    text(data, "itemSubtitle"),
                    text(data, "productSummary"),
                    data.get("gradedCard")
                        .filter(|card| card.is_object() || card.is_array())
                        .map(js::stringify),
                ],
            )
        }
        "marketplace.listing.price-updated" => (
            LISTING_PRICE_SQL,
            vec![
                listing(),
                bind(data, "priceAmount")?,
                text(data, "priceCurrencyCode"),
            ],
        ),
        "marketplace.listing.quantity-cap-updated" => (
            LISTING_QUANTITY_SQL,
            vec![listing(), bind(data, "quantityCap")?],
        ),
        "marketplace.listing.certification-number-set" => {
            let number = text(data, "certificationNumber")
                .filter(|number| !number.is_empty())
                .ok_or(Stop::Poison)?;
            (CERTIFICATION_SQL, vec![listing(), Some(number)])
        }
        "marketplace.listing.published" => status("active", None),
        "marketplace.listing.paused" => status("paused", text(data, "reason")),
        "marketplace.listing.auto-unlisted" | "marketplace.listing.operator-unlisted" => {
            status("auto-unlisted", None)
        }
        "marketplace.listing.withdrawn" => status("withdrawn", None),
        "marketplace.seller-listing-availability.disabled" => availability(false)?,
        _ => availability(true)?,
    })
}
