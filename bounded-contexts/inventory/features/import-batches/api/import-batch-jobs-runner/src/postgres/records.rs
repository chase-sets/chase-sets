//! What a row is matched to: the seller's own links, SKUs and storage locations,
//! and Inventory's copy of the Catalog.
use super::{Error, Handler, column, query};
use crate::{
    gate::Link,
    matching::{Item, Mapping, Records},
    selection::{Schema, read_choices},
    snapshot::Reference,
    statements::{
        ARCHIVED, BY_BARCODE, BY_ITEM, BY_PRODUCT, BY_SKU, FENCE, HELD_LINKS, HOLD_FENCES, ITEM,
        LINKS, LOCATIONS,
    },
};
use chase_sets_projection_runner::js;
use serde_json::Value;
use tokio_postgres::Row;

/// One seller's records, read in the transaction that keeps what they say.
pub(super) struct Stored<'a, 'h> {
    pub handler: &'a Handler<'h>,
    pub account: &'a str,
}

impl Records for Stored<'_, '_> {
    type Error = Error;

    async fn links(&mut self, skus: &[String]) -> Result<Vec<Link>, Error> {
        if skus.is_empty() {
            return Ok(Vec::new());
        }
        let rows = query(self.handler, LINKS, &[&self.account, &skus]).await?;
        rows.iter().map(link).collect()
    }

    async fn by_barcode(&mut self, gtin: &str) -> Result<Option<String>, Error> {
        item(query(self.handler, BY_BARCODE, &[&gtin]).await?)
    }

    async fn by_sku(&mut self, sku: &str) -> Result<Vec<Mapping>, Error> {
        let sku = js::trim(sku).to_lowercase();
        let rows = query(self.handler, BY_SKU, &[&self.account, &sku]).await?;
        rows.iter().map(mapping).collect()
    }

    async fn by_product(&mut self, reference: &Reference) -> Result<Option<Mapping>, Error> {
        let named: [&str; 2] = [&reference.provider, &reference.key];
        let rows = query(self.handler, BY_PRODUCT, &[&named[0], &named[1]]).await?;
        rows.first().map(mapping).transpose()
    }

    async fn by_item(&mut self, reference: &Reference) -> Result<Option<String>, Error> {
        let named: [&str; 2] = [&reference.provider, &reference.key];
        item(query(self.handler, BY_ITEM, &[&named[0], &named[1]]).await?)
    }

    async fn item(&mut self, id: &str) -> Result<Option<Item>, Error> {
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

    async fn locations(&mut self) -> Result<Vec<(String, String)>, Error> {
        let rows = query(self.handler, LOCATIONS, &[&self.account]).await?;
        let read = |row| Ok((column(row, "storage_location_id")?, column(row, "name")?));
        rows.iter().map(read).collect()
    }

    async fn archived(&mut self, location: &str) -> Result<Option<bool>, Error> {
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
        unread: column(row, "unread")?,
    })
}
