//! What a row is matched to: the seller's own links, SKUs and storage locations,
//! and Inventory's copy of the Catalog.
use super::{Error, Handler, column, query};
use crate::{
    gate::Link,
    matching::{Item, Mapping, Records},
    selection::{Schema, read_choices},
    snapshot::Reference,
};
use chase_sets_projection_runner::js;
use serde_json::Value;
use tokio_postgres::Row;

/// `cardWordsSql` of channel-sku-links/read-model/card-key.ts.
macro_rules! card_words {
    ($text:expr) => {
        concat!(
            "btrim(regexp_replace(translate(lower(",
            $text,
            "), 'àáâãäåçèéêëìíîïñòóôõöùúûüý', 'aaaaaaceeeeiiiinooooouuuuy'), '[^a-z0-9]+', ' ', 'g'))"
        )
    };
}

/// The last digits of a card's number before any set total.
macro_rules! digits {
    () => {
        "substring(split_part(card.card_number, '/', 1) from '([0-9]+)[^0-9]*$')"
    };
}

/// `readChannelSkuLinks` of channel-sku-links/read-model/store.ts, of what an import
/// asks of a link. A link being matched is `readable` when its listing is known or
/// a TCGplayer product can still be read for it.
macro_rules! links {
    ($lock:literal) => {
        concat!(
            "SELECT sku_id, state, reason, ignored, catalog_item_id, product_id, selected_options,
  (state <> 'matching' OR facts IS NOT NULL OR ((SELECT count(*) = 1 AND bool_and(named_product.external_key ~ '^product:[1-9][0-9]{0,15}$')
    FROM inventory_catalog_external_product_references AS named_sku
    JOIN inventory_catalog_external_catalog_item_references AS named_product
      ON named_product.provider_key = 'tcgplayer' AND named_product.catalog_item_id = named_sku.catalog_item_id
        AND named_product.external_key LIKE 'product:%'
    WHERE named_sku.provider_key = 'tcgplayer' AND named_sku.external_key = 'sku:' || inventory_channel_sku_links.sku_id) OR EXISTS (SELECT 1 FROM inventory_catalog_items AS card
    JOIN inventory_catalog_external_catalog_item_references AS product
      ON product.catalog_item_id = card.catalog_item_id AND product.provider_key = 'tcgplayer'
        AND product.external_key ~ '^product:[1-9][0-9]{0,15}$'
    WHERE (CASE WHEN ",
            digits!(),
            " IS NULL
    THEN NULLIF(regexp_replace(",
            card_words!("card.title"),
            ", ' sealed product$', ''), '')
    ELSE NULLIF(split_part(",
            card_words!("card.title"),
            ", ' ', 1), '') || '|' || regexp_replace(",
            digits!(),
            ", '^0+([0-9])', '\\1') END) = inventory_channel_sku_links.card_key AND card.status = 'active'
      AND substr(product.external_key, 9) <> ALL(inventory_channel_sku_links.refused_product_ids)
      AND (cardinality(inventory_channel_sku_links.refused_product_ids) < 8 OR coalesce(position(' ' || NULLIF(",
            card_words!("regexp_replace(inventory_channel_sku_links.listing->>'setName', '^.*(: | - )', '')"),
            ", '') || ' ' in ' ' || ",
            card_words!("coalesce(card.subtitle, '')"),
            " || ' ') > 0, false))
      AND NOT EXISTS (SELECT 1 FROM inventory_catalog_external_product_references AS own
        WHERE own.provider_key = 'tcgplayer' AND own.external_key = 'sku:' || inventory_channel_sku_links.sku_id)))) AS readable FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])",
            $lock
        )
    };
}

pub(crate) const LINKS: &str = links!("");
/// The same of links that a stocked row holds as they are.
const HELD_LINKS: &str = links!(
    "
     ORDER BY length(sku_id), sku_id
     FOR UPDATE"
);
/// `lockChannelSkuFences`.
pub(crate) const FENCE: &str =
    "INSERT INTO inventory_channel_sku_fences (account_id, provider_key, sku_id)
     SELECT $1, 'tcgplayer', fence.sku_id FROM unnest($2::text[]) WITH ORDINALITY AS fence(sku_id, position)
     ORDER BY fence.position
     ON CONFLICT (account_id, provider_key, sku_id) DO NOTHING";
pub(crate) const HOLD_FENCES: &str = "SELECT sku_id FROM inventory_channel_sku_fences
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
     ORDER BY length(sku_id), sku_id
     FOR UPDATE";
const BY_BARCODE: &str = "SELECT catalog_item_id FROM inventory_catalog_gtins WHERE gtin = $1";
pub(crate) const BY_SKU: &str = "SELECT catalog_item_id, selected_options
     FROM inventory_import_account_sku_mappings
     WHERE account_id = $1
       AND normalized_seller_sku = $2
     ORDER BY updated_at DESC, seller_sku ASC, catalog_item_id ASC";
const BY_PRODUCT: &str = "SELECT catalog_item_id, selected_options
     FROM inventory_catalog_external_product_references
     WHERE provider_key = $1 AND external_key = $2";
const BY_ITEM: &str = "SELECT catalog_item_id
     FROM inventory_catalog_external_catalog_item_references
     WHERE provider_key = $1 AND external_key = $2";
const ITEM: &str =
    "SELECT status, product_schema FROM inventory_catalog_items WHERE catalog_item_id = $1";
const LOCATIONS: &str = "SELECT storage_location_id, name FROM inventory_storage_locations
     WHERE account_id = $1 AND is_archived = false
     ORDER BY is_archived ASC, name ASC";
const ARCHIVED: &str = "SELECT is_archived FROM inventory_storage_locations
     WHERE storage_location_id = $1 AND account_id = $2";

/// One seller's records, read in the transaction that keeps what they say.
pub(super) struct Stored<'a, 'h> {
    pub handler: &'a Handler<'h>,
    pub account: &'a str,
}

impl Records for Stored<'_, '_> {
    type Error = Error;

    async fn links(&self, skus: &[String]) -> Result<Vec<Link>, Error> {
        if skus.is_empty() {
            return Ok(Vec::new());
        }
        let rows = query(self.handler, LINKS, &[&self.account, &skus]).await?;
        rows.iter().map(link).collect()
    }

    async fn by_barcode(&self, gtin: &str) -> Result<Option<String>, Error> {
        item(query(self.handler, BY_BARCODE, &[&gtin]).await?)
    }

    async fn by_sku(&self, sku: &str) -> Result<Vec<Mapping>, Error> {
        let sku = js::trim(sku).to_lowercase();
        let rows = query(self.handler, BY_SKU, &[&self.account, &sku]).await?;
        rows.iter().map(mapping).collect()
    }

    async fn by_product(&self, reference: &Reference) -> Result<Option<Mapping>, Error> {
        let named: [&str; 2] = [&reference.provider, &reference.key];
        let rows = query(self.handler, BY_PRODUCT, &[&named[0], &named[1]]).await?;
        rows.first().map(mapping).transpose()
    }

    async fn by_item(&self, reference: &Reference) -> Result<Option<String>, Error> {
        let named: [&str; 2] = [&reference.provider, &reference.key];
        item(query(self.handler, BY_ITEM, &[&named[0], &named[1]]).await?)
    }

    async fn item(&self, id: &str) -> Result<Option<Item>, Error> {
        let rows = query(self.handler, ITEM, &[&id]).await?;
        let read = |row| {
            let status: &str = column(row, "status")?;
            let schema: Option<Value> = column(row, "product_schema")?;
            Ok(Item {
                active: status == "active",
                schema: schema.as_ref().and_then(Schema::read),
            })
        };
        rows.first().map(read).transpose()
    }

    async fn locations(&self) -> Result<Vec<(String, String)>, Error> {
        let rows = query(self.handler, LOCATIONS, &[&self.account]).await?;
        let read = |row| Ok((column(row, "storage_location_id")?, column(row, "name")?));
        rows.iter().map(read).collect()
    }

    async fn archived(&self, location: &str) -> Result<Option<bool>, Error> {
        let rows = query(self.handler, ARCHIVED, &[&location, &self.account]).await?;
        let read = |row| column(row, "is_archived");
        rows.first().map(read).transpose()
    }
}

fn item(rows: Vec<Row>) -> Result<Option<String>, Error> {
    let read = |row| column(row, "catalog_item_id");
    rows.first().map(read).transpose()
}

/// `fenceChannelSkuImportGate`: the seller's links of these SKUs. No link of one of
/// them is made or changed before the transaction ends.
pub(super) async fn held_links(
    handler: &Handler<'_>,
    account: &str,
    skus: &[String],
) -> Result<Vec<Link>, Error> {
    if skus.is_empty() {
        return Ok(Vec::new());
    }
    for sql in [FENCE, HOLD_FENCES] {
        query(handler, sql, &[&account, &skus]).await?;
    }
    let rows = query(handler, HELD_LINKS, &[&account, &skus]).await?;
    rows.iter().map(link).collect()
}

fn mapping(row: &Row) -> Result<Mapping, Error> {
    let choices: Option<Value> = column(row, "selected_options")?;
    let choices = choices.as_ref().map(read_choices).unwrap_or_default();
    Ok((column(row, "catalog_item_id")?, choices))
}

fn link(row: &Row) -> Result<Link, Error> {
    let (item, choices) = (
        column(row, "catalog_item_id")?,
        column::<Option<Value>>(row, "selected_options")?,
    );
    Ok(Link {
        sku: column(row, "sku_id")?,
        state: column(row, "state")?,
        reason: column(row, "reason")?,
        ignored: column(row, "ignored")?,
        item,
        product: column(row, "product_id")?,
        choices: choices.as_ref().map(read_choices).unwrap_or_default(),
        readable: column::<Option<bool>>(row, "readable")? != Some(false),
    })
}
