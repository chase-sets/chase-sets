//! The seller's copies that an eBay listing could be selling (`matchingStock`).
use super::{Stop, get, state::places};
use crate::{Refusal, condition, matching::Stock};
use chase_sets_channels_desired_state_runner::{
    compose::{self, Buffer, Quantity, cents, increased},
    postgres::buffer,
};
use chase_sets_channels_ebay_setup_runner::Selection;
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::Value;
use tokio_postgres::Row;

/// The most rows a check compares.
const MOST: usize = 5000;
pub(crate) const STOCK: &str = r#"SELECT l.listing_id AS "listingId", i.item_id AS "itemId", r.external_key AS product,
       concat_ws(':', l.listing_stream_version, i.item_stream_version, r.reference_stream_version, m.last_stream_version) AS revision,
       pairs."merchantLocationKey" AS location, m.target_key AS target, l.selected_options AS options, l.graded_card IS NOT NULL AS graded,
       l.graded_card->>'certificationNumber' AS certificate,
       i.total_quantity AS quantity, CASE WHEN l.price_currency_code='USD' THEN
         CASE WHEN l.channel_prices IS NULL THEN l.price_amount ELSE l.channel_prices->>'ebay' END END AS "priceUsd",
       l.item_title AS title, l.item_subtitle AS subtitle, a.mode, a.partitions, settings.publish_quantity_cap AS cap, settings.low_stock_withhold_units AS withhold,
       CASE WHEN l.channel_prices IS NULL THEN settings.price_increase_percent END AS increase
     FROM channels_listing_publication_facts l
     JOIN channels_inventory_item_facts i ON i.item_id=l.inventory_item_id AND i.account_id=l.account_id
       AND i.catalog_item_id=l.catalog_item_id
     JOIN jsonb_to_recordset($3::text::jsonb) AS pairs("merchantLocationKey" text,"storageLocationId" text)
       ON pairs."storageLocationId"=i.storage_location_id
     LEFT JOIN channels_inventory_allocation_facts a ON a.account_id=i.account_id AND a.item_id=i.item_id
     LEFT JOIN channels_connection_publication_settings settings ON settings.connection_id=$2
     LEFT JOIN channels_external_product_reference_facts r ON r.provider_key='ebay' AND r.external_key=ANY($4::text[]) AND r.link_state='linked'
       AND r.catalog_item_id=l.catalog_item_id AND r.selected_option_key=l.selected_option_key
       AND r.selected_options @> l.selected_options AND l.selected_options @> r.selected_options
     LEFT JOIN channels_channel_mappings m ON m.connection_id=$2 AND m.dimension='condition'
       AND m.review_status IN ('accepted','auto-accepted') AND m.target_key IS NOT NULL AND
       (CASE WHEN l.graded_card IS NOT NULL THEN
           m.source_key=concat('graded-condition:',l.graded_card->>'gradingCompany','|',l.graded_card->>'grade')
         ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(l.selected_options) opt
           WHERE m.source_key=concat('selected-option:', opt->>'dimensionId', ':', opt->>'optionId')) END)
     WHERE l.account_id=$1 AND (r.external_key IS NOT NULL OR encode(sha256(convert_to(i.item_id,'UTF8')),'hex')=ANY($5::text[])
         OR encode(sha256(convert_to(regexp_replace(i.item_id,'[^A-Za-z0-9]','','g'),'UTF8')),'hex')=ANY($5::text[])
         OR regexp_replace(regexp_replace(upper(normalize(l.graded_card->>'certificationNumber',NFKC)),'\s','','g'),'^#','')=ANY($6::text[]))
       AND l.listing_status IN ('active','draft')
       AND i.total_quantity>0 AND l.quantity_cap>=i.total_quantity AND l.item_title IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM channels_inventory_hold_facts h WHERE h.item_id=i.item_id AND h.status='active')
     ORDER BY l.listing_id,r.external_key,location,m.target_key LIMIT 5001 FOR SHARE OF l,i"#;

/// What a listing on eBay says it is: a product, the hash of its SKU and a certificate.
pub struct Identity<'a> {
    pub product: Option<&'a str>,
    pub variation: &'a str,
    pub certificate: Option<&'a str>,
}

/// An ePID must resolve to an accepted Catalog printing and its exact options. Without one,
/// a SKU may only identify this seller's own item ID, and a slab's certificate its own
/// graded card, never a title. The listings and items found stay as they are until the
/// transaction ends.
pub async fn matching(
    handler: &Handler<'_>,
    account: &str,
    setup: &Selection,
    identities: &[Identity<'_>],
) -> Result<Vec<Stock>, Stop> {
    let buffer = buffer(handler).await?;
    let products: Vec<_> = identities.iter().filter_map(|one| one.product).collect();
    let bare = identities.iter().filter(|one| one.product.is_none());
    let skus: Vec<_> = bare.map(|one| one.variation).collect();
    let certificates = identities.iter();
    let certificates = certificates.filter_map(|one| condition::identifying(one.certificate));
    let certificates: Vec<_> = certificates.collect();
    let connection = &setup.connection;
    let rows = handler
        .rows(
            STOCK,
            &[
                &account,
                connection,
                &places(setup),
                &products,
                &skus,
                &certificates,
            ],
        )
        .await?;
    if rows.len() > MOST {
        return Err(Refusal::Incomplete.into());
    }
    let stock: Result<_, Error> = rows
        .iter()
        .map(|row| copy(row, connection, buffer))
        .collect();
    Ok(stock?)
}

fn copy(row: &Row, connection: &str, buffer: Buffer) -> Result<Stock, Error> {
    let graded: bool = get(row, "graded")?;
    let target: Option<String> = get(row, "target")?;
    let total: i32 = get(row, "quantity")?;
    let price: Option<String> = get(row, "priceUsd")?;
    let increase: Option<i32> = get(row, "increase")?;
    let shared = get::<Option<&str>>(row, "mode")?.is_none_or(|mode| mode == "shared-pool");
    let partitions = get::<Option<Value>>(row, "partitions")?.unwrap_or(Value::Null);
    let offered = compose::Stock {
        connection,
        cap: total,
        total,
        held: 0,
        partitions: (!shared).then_some(&partitions),
        units: [get(row, "cap")?, get(row, "withhold")?],
        buffer,
    };
    let options: Value = get(row, "options")?;
    let options = condition::chosen(&options);
    let own = || {
        let known = condition::of(&options, graded)?;
        Some(condition::key(&known.condition, &known.descriptors))
    };
    Ok(Stock {
        listing_id: get(row, "listingId")?,
        item_id: get(row, "itemId")?,
        product: get(row, "product")?,
        revision: get(row, "revision")?,
        location: get(row, "location")?,
        graded,
        certificate: condition::certificate(get(row, "certificate")?),
        quantity: total.into(),
        price_usd: match (price, increase) {
            // What the listing would be published at here, so the review counts a raised
            // price as a change.
            (Some(price), Some(_)) => {
                let raised = increased(cents(&price).ok_or(Error::State)?, increase);
                Some(format!("{}.{:02}", raised / 100, raised % 100))
            }
            (price, _) => price,
        },
        title: get(row, "title")?,
        subtitle: get(row, "subtitle")?,
        unnamed_grader: graded
            .then(|| condition::unnamed_grader(&options))
            .flatten(),
        condition: target.or_else(own),
        publish_quantity: match offered.quantity() {
            Quantity::Units(units) => units,
            Quantity::Withheld | Quantity::Unavailable => 0,
        },
    })
}
