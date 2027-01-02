//! What Channels, Catalog and Inventory know of the orders a seller picks: `pick-sales.ts`,
//! `pick-products.ts`, `readChannelSkuLabels` and `getStorageLocation`.

use crate::{Row, command_center::compared, text};
use chase_sets_api_mounts::{
    Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::{
    cmp::{Ordering, Reverse},
    collections::{HashMap, HashSet},
};

/// The databases of the contexts besides Fulfillment.
pub struct Sources {
    pub channels: Pool,
    pub catalog: Pool,
    pub inventory: Pool,
    pub ordering: Pool,
}

/// `acceptedReadyToShipSql`, of a seller's open orders.
macro_rules! ready {
    ($of:literal) => {
        concat!(
            "orders.account_id = ",
            $of,
            r#"
  AND orders.status = 'active'
  AND orders.accepted_at IS NOT NULL
  AND orders.provider_order_status IN (
    '{"surface":"list","value":"Ready to Ship"}'::jsonb,
    '{"surface":"detail","value":"Ready to Ship"}'::jsonb,
    '{"surface":"ebay","value":"ready"}'::jsonb
  )"#
        )
    };
}

/// `listReadyChannelPickOrders`
const READY: &str = concat!(
    "\
SELECT orders.connection_id, orders.order_reference, connection.provider_key
FROM channel_fulfillment_orders AS orders
JOIN channels_connection_facts AS connection
  ON connection.connection_id = orders.connection_id
  AND connection.account_id = orders.account_id
WHERE ",
    ready!("$1"),
    "
ORDER BY orders.accepted_at, orders.connection_id, orders.order_reference"
);

/// `listHeldChannelPickOrders`
const HELD: &str = "\
SELECT order_reference, provider_order_status->>'value' AS reason
FROM channel_fulfillment_orders
WHERE account_id = $1
  AND provider_order_status->>'surface' = 'ebay'
  AND provider_order_status->>'value' IN ('cancel-requested', 'check-sale', 'on-ebay')
ORDER BY order_reference";

/// `readReadyChannelPickSales`. A line that took no stock here had none refused.
const SALES: &str = concat!(
    "\
SELECT (request.ordinality - 1)::int AS position, sale.refused, sale.applied
FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS request(line, ordinality)
JOIN channel_fulfillment_orders AS orders
  ON orders.connection_id = line->>'connectionId'
  AND orders.order_reference = line->>'externalOrderReference'
CROSS JOIN LATERAL (
  SELECT committed_sale->'refusedQuantity' AS refused, committed_sale->'appliedQuantity' AS applied
  FROM (
    SELECT recorded.committed_sale
    FROM channel_order_lines AS recorded
    WHERE recorded.connection_id = orders.connection_id
      AND recorded.committed_sale->'saleKey'->>'providerKey' = line->'saleKey'->>'providerKey'
      AND recorded.committed_sale->'saleKey'->>'orderLineIdentity' = line->'saleKey'->>'orderLineIdentity'
    UNION ALL
    SELECT recorded.committed_sale
    FROM channels_ebay_order_lines AS recorded
    WHERE recorded.connection_id = orders.connection_id
      AND recorded.committed_sale IS NOT NULL
      AND recorded.committed_sale->'saleKey'->>'orderLineIdentity' = line->'saleKey'->>'orderLineIdentity'
  ) AS stocked
  WHERE committed_sale->>'accountId' = $1
    AND committed_sale->'saleKey' = line->'saleKey'
    AND committed_sale->>'inventoryItemId' = line->>'inventoryItemId'
    AND committed_sale->>'storageLocationId' = line->>'storageLocationId'
    AND committed_sale->'requestedQuantity' = line->'quantity'
  UNION ALL
  SELECT '0'::jsonb, line->'quantity'
  WHERE line->>'inventoryItemId' IS NULL
) AS sale
WHERE ",
    ready!("$1")
);

/// `readKeptShipTo` of the orders of one connection: the address of each, as the seller's own latest accepted
/// read of it has it. No row at all says that the channel keeps the addresses itself.
const ADDRESSES: &str = concat!(
    "\
SELECT kept.ship_to, kept.received_at
FROM channel_connections AS connection
CROSS JOIN unnest($3::text[]) WITH ORDINALITY AS request(order_reference, position)
LEFT JOIN channel_fulfillment_orders AS orders
  ON orders.connection_id = connection.connection_id
  AND orders.order_reference = request.order_reference
  AND ",
    ready!("$1"),
    "
LEFT JOIN LATERAL (
  SELECT payload.payload->'records'->0->'shipTo' AS ship_to, payload.received_at
  FROM channel_fulfillment_observations AS observation
  JOIN channel_connector_inbound_payloads AS payload USING (provider_event_id)
  WHERE observation.connection_id = orders.connection_id
    AND observation.order_reference = orders.order_reference
    AND observation.state = 'accepted'
    AND payload.payload->'records'->0->>'variant' = 'full'
  ORDER BY observation.sequence DESC
  LIMIT 1
) AS kept ON true
WHERE connection.connection_id = $2
  AND connection.account_id = $1
  AND connection.provider_key = 'tcgplayer'
ORDER BY request.position"
);

/// `readChannelSkuLabels`
const LINKS: &str = "\
SELECT sku_id, product_id, facts->>'printing' AS printing, facts->>'language' AS language
FROM inventory_channel_sku_links
WHERE account_id = $1
  AND provider_key = 'tcgplayer'
  AND sku_id = ANY($2)
  AND state = 'matched'
  AND facts IS NOT NULL";

/// `readByProduct`
const BY_PRODUCT: &str = r#"SELECT
  requested.*,
  item.image_urls->>0 AS "imageUrl",
  coalesce(choice.label, '') AS condition,
  coalesce(btrim(variant.value), '') AS printing,
  item.language_code AS language,
  NULL::text AS "evidenceVersion"
FROM jsonb_to_recordset($1::jsonb)
  AS requested("providerKey" text, sku text, "catalogItemId" text, "productId" text)
JOIN catalog_item_product_measures AS kept
  ON kept.catalog_item_id = requested."catalogItemId"
  AND kept.products->requested."productId" IS NOT NULL
CROSS JOIN LATERAL (
  SELECT kept.catalog_item_id, kept.products->requested."productId"->1 AS selected_options
) AS product
JOIN catalog_items AS item ON item.catalog_item_id = product.catalog_item_id
LEFT JOIN LATERAL (
  SELECT string_agg(opt.label, ' ' ORDER BY selection.position) AS label
  FROM jsonb_array_elements(product.selected_options) WITH ORDINALITY AS selection(value, position)
  JOIN catalog_dimensions AS dim ON dim.dimension_id = selection.value->>'dimensionId'
  JOIN catalog_dimension_options AS opt
    ON opt.dimension_id = dim.dimension_id
    AND opt.option_id = selection.value->>'optionId'
  WHERE dim.key <> 'form' OR opt.option_id = 'chc_seed_form_wrapped'
) AS choice ON true
LEFT JOIN LATERAL (
  SELECT field->>'value' AS value
  FROM jsonb_array_elements(item.field_values) AS field
  WHERE field->>'fieldId' = 'fld_seed_card_variant'
  LIMIT 1
) AS variant ON true"#;

/// `readBySku`
const BY_SKU: &str = r#"SELECT
  requested.*,
  item.image_urls->>0 AS "imageUrl",
  opt.label AS condition,
  CASE WHEN evidence.matches = 1 THEN evidence.version END AS "evidenceVersion",
  CASE WHEN evidence.matches = 1 THEN evidence.printing END AS printing,
  CASE WHEN evidence.matches = 1 THEN evidence.language END AS language
FROM jsonb_to_recordset($1::jsonb)
  AS requested("providerKey" text, sku text, "catalogItemId" text, "productId" text)
JOIN catalog_external_product_references AS ref
  ON ref.provider_key = requested."providerKey"
  AND ref.external_key = 'sku:' || requested.sku
  AND ref.catalog_item_id = requested."catalogItemId"
JOIN catalog_item_product_measures AS kept
  ON kept.catalog_item_id = ref.catalog_item_id
  AND kept.products->requested."productId" IS NOT NULL
JOIN LATERAL (
  SELECT kept.catalog_item_id, kept.products->requested."productId"->1 AS selected_options
) AS product
  ON product.selected_options @> ref.selected_options
  AND ref.selected_options @> product.selected_options
JOIN catalog_items AS item ON item.catalog_item_id = product.catalog_item_id
CROSS JOIN LATERAL jsonb_array_elements(product.selected_options) AS selection
JOIN catalog_dimensions AS dim ON dim.dimension_id = selection->>'dimensionId'
JOIN catalog_dimension_options AS opt
  ON opt.dimension_id = dim.dimension_id
  AND opt.option_id = selection->>'optionId'
LEFT JOIN LATERAL (
  SELECT
    count(*) AS matches,
    max(jsonb_build_array(observation.observation_id, observation.source_record_hash,
      observation.source_mapping_fingerprint)::text) AS version,
    max(nullif(btrim(facts.sku->>'variant'), ''))
      FILTER (WHERE jsonb_typeof(facts.sku->'variant') = 'string') AS printing,
    max(nullif(btrim(facts.sku->>'language'), ''))
      FILTER (WHERE jsonb_typeof(facts.sku->'language') = 'string') AS language
  FROM catalog_external_catalog_item_references AS source
  JOIN catalog_source_observations AS observation
    ON observation.provider_key = source.provider_key
    AND observation.external_key = source.external_key
    AND observation.promoted_catalog_item_id = source.catalog_item_id
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(observation.source_payload->'skus') = 'array'
      THEN observation.source_payload->'skus' ELSE '[]'::jsonb END) AS facts(sku)
  WHERE source.catalog_item_id = product.catalog_item_id
    AND source.provider_key = ref.provider_key
    AND source.external_key = 'product:' || (observation.source_payload->>'productId')
    AND observation.status = 'promoted'
    AND facts.sku->>'sku' = requested.sku
    AND source.provider_key = 'tcgplayer'
    AND ($2::jsonb->>lower(btrim(facts.sku->>'condition'))) = opt.code
) AS evidence ON true
WHERE dim.key = 'condition'
  AND btrim(opt.label) <> ''"#;

/// `readChannelItemSets`
const SETS: &str = "\
SELECT item.catalog_item_id, released.name AS set_name, card.number, english.aliases
FROM catalog_items AS item
LEFT JOIN LATERAL (
  SELECT nullif(btrim(field->>'value'), '') AS number
  FROM jsonb_array_elements(item.field_values) AS field
  WHERE field->>'fieldId' = 'fld_seed_card_number'
  LIMIT 1
) AS card ON true
LEFT JOIN LATERAL (
  SELECT reference.reference_record_id AS id, nullif(btrim(reference.name), '') AS name
  FROM jsonb_array_elements(item.field_values) AS field
  JOIN catalog_reference_records AS reference ON reference.reference_record_id =
    coalesce(field->'value'->>'referenceId', field->'value'->>'reference_record_id')
  WHERE field->>'fieldId' IN ('fld_seed_set', 'fld_seed_expansion')
  ORDER BY field->>'fieldId' = 'fld_seed_expansion'
  LIMIT 1
) AS released ON true
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object(
    'text', alias.alias_text,
    'normalized', alias.normalized_alias_text,
    'language', alias.alias_language_code,
    'type', alias.alias_type,
    'confidence', alias.confidence
  )) AS aliases
  FROM catalog_reference_record_aliases AS alias
  WHERE alias.reference_record_id = released.id
    AND alias.review_status IN ('accepted', 'auto-accepted')
) AS english ON true
WHERE item.catalog_item_id = ANY($1)";

/// `getStorageLocation`, of what is needed here.
const LOCATIONS: &str = "\
SELECT storage_location_id, name, ship_from_code
FROM inventory_storage_locations
WHERE storage_location_id = ANY($1)
  AND account_id = $2";

pub(crate) const TCGPLAYER: &str = "tcgplayer";

/// `conditionCodes`: what TCGplayer calls a condition, with what Catalog does.
pub(crate) const CONDITIONS: [(&str, &str); 16] = [
    ("pristine", "pristine"),
    ("mint", "mint"),
    ("near mint", "near-mint"),
    ("near-mint", "near-mint"),
    ("nm", "near-mint"),
    ("excellent", "excellent"),
    ("lightly played", "excellent"),
    ("lp", "excellent"),
    ("good", "good"),
    ("moderately played", "good"),
    ("mp", "good"),
    ("poor", "poor"),
    ("heavily played", "poor"),
    ("hp", "poor"),
    ("damaged", "damaged"),
    ("dmg", "damaged"),
];

/// `Intl.DisplayNames` of the API's Node release, for the languages Catalog's providers have.
const LANGUAGES: [(&str, &str); 26] = [
    ("en", "English"),
    ("en-US", "American English"),
    ("fr", "French"),
    ("es", "Spanish"),
    ("it", "Italian"),
    ("pt", "Portuguese"),
    ("pt-BR", "Brazilian Portuguese"),
    ("pt-PT", "European Portuguese"),
    ("de", "German"),
    ("nl", "Dutch"),
    ("pl", "Polish"),
    ("ru", "Russian"),
    ("he", "Hebrew"),
    ("ar", "Arabic"),
    ("la", "Latin"),
    ("grc", "Ancient Greek"),
    ("sa", "Sanskrit"),
    ("ja", "Japanese"),
    ("ko", "Korean"),
    ("id", "Indonesian"),
    ("th", "Thai"),
    ("zh", "Chinese"),
    ("zh-CN", "Chinese (China)"),
    ("zh-TW", "Chinese (Taiwan)"),
    ("zh-Hans", "Simplified Chinese"),
    ("zh-Hant", "Traditional Chinese"),
];

/// A column that is text in some rows.
pub(crate) fn maybe(row: &Row, column: &str) -> Option<String> {
    row.get(column).and_then(Value::as_str).map(str::to_owned)
}

/// `Number.isSafeInteger`
pub(crate) fn safe(value: &Value) -> Option<i64> {
    const MOST: f64 = 9_007_199_254_740_991.0;
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= MOST).then_some(number as i64)
}

/// An order as its channel names it.
#[derive(Debug, PartialEq)]
pub struct Named {
    pub connection: String,
    pub provider: String,
    pub order: String,
}

pub async fn ready(channels: &Pool, seller: &str) -> Result<Vec<Named>, Failed> {
    let orders = all(channels, READY, &[Bind::Text(seller)]).await?;
    let orders = orders.iter().map(|row| {
        Ok(Named {
            connection: text(row, "connection_id")?.to_owned(),
            provider: text(row, "provider_key")?.to_owned(),
            order: text(row, "order_reference")?.to_owned(),
        })
    });
    orders.collect()
}

/// The orders that wait for the seller, each with what it waits for.
pub async fn held(channels: &Pool, seller: &str) -> Result<Vec<(String, String)>, Failed> {
    let orders = all(channels, HELD, &[Bind::Text(seller)]).await?;
    let orders = orders.iter().map(|row| {
        let (order, reason) = (text(row, "order_reference")?, text(row, "reason")?);
        Ok((order.to_owned(), reason.to_owned()))
    });
    orders.collect()
}

/// What Channels has of where an order ships.
pub struct Kept {
    pub address: Value,
    /// When its read was received.
    pub received: String,
}

/// Where each of these orders of one connection ships: none for one that does not wait to be shipped, or whose
/// address takes no label here. Nothing at all where the channel keeps the addresses, and is asked for them
/// each time.
pub async fn addresses(
    channels: &Pool,
    seller: &str,
    connection: &str,
    orders: &[&str],
) -> Result<Option<Vec<Option<Kept>>>, Failed> {
    let binds = [
        Bind::Text(seller),
        Bind::Text(connection),
        Bind::Texts(orders),
    ];
    let found = all(channels, ADDRESSES, &binds).await?;
    if found.is_empty() {
        return Ok(None);
    }
    let kept = found.iter().map(|row| {
        let address = row.get("ship_to").filter(|kept| kept["country"] == "US");
        let (address, received) = address.cloned().zip(maybe(row, "received_at"))?;
        Some(Kept { address, received })
    });
    Ok(Some(kept.collect()))
}

/// A line of an order, as its sale is looked for.
pub fn request(order: &Value, line: &Value) -> Value {
    json!({
        "connectionId": order["connectionId"],
        "externalOrderReference": order["externalOrderReference"],
        "saleKey": line["saleKey"],
        "inventoryItemId": line["inventoryItemId"],
        "storageLocationId": line["storageLocationId"],
        "quantity": line["quantity"],
    })
}

/// `acceptedSku`: the SKU a line sold. Empty for a channel that has none, and None where the line does
/// not prove it.
pub fn sku<'a>(seller: &str, request: &'a Value) -> Option<&'a str> {
    let key = &request["saleKey"];
    if key["providerKey"] == "ebay" {
        return Some("");
    }
    let identity = key["orderLineIdentity"].as_str()?;
    let parts: Value = serde_json::from_str(identity).ok()?;
    let part = |at: usize| {
        let text = parts.get(at)?.as_str()?;
        let is_number = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
        is_number.then_some(text)
    };
    let (product, sku) = (part(2)?, part(3)?);
    let own = json!([
        "tcgplayer-order-line/v1",
        request["externalOrderReference"],
        product,
        sku
    ]);
    let lineage = json!(["tcgplayer-connector/v1", seller, request["connectionId"]]);
    let is_proven = key["providerKey"] == TCGPLAYER
        && key["version"] == "v1"
        && key["sellerEnvironmentLineage"] == js::stringify(&lineage)
        && identity == js::stringify(&own);
    // The last text of the identity, which is only digits, so that it is written as it is.
    let end = identity.len() - "\"]".len();
    is_proven.then(|| &identity[end - sku.len()..end])
}

#[derive(Clone, Debug, PartialEq)]
pub struct Sale {
    pub sku: String,
    pub refused: i64,
}

/// The sale of each line that is still to be shipped. None where the channel does not have it so.
pub async fn sales(
    channels: &Pool,
    seller: &str,
    lines: Vec<Value>,
) -> Result<Vec<Option<Sale>>, Failed> {
    let mut sales = vec![None; lines.len()];
    if lines.is_empty() {
        return Ok(sales);
    }
    let asked = Value::Array(lines);
    let written = asked.to_string();
    let rows = all(channels, SALES, &[Bind::Text(seller), Bind::Text(&written)]).await?;
    let mut seen = HashSet::new();
    for row in &rows {
        let position = row.get("position").and_then(Value::as_u64);
        let position = position.ok_or_else(unread)? as usize;
        let line = asked.get(position).ok_or_else(unread)?;
        let count = |column: &str| row.get(column).and_then(safe).filter(|count| *count >= 0);
        let sold = count("refused").zip(count("applied"));
        let sold =
            sold.filter(|(refused, applied)| Some(refused + applied) == safe(&line["quantity"]));
        // Two sales for one line say nothing.
        let is_first = seen.insert(position);
        sales[position] =
            sku(seller, line)
                .zip(sold)
                .filter(|_| is_first)
                .map(|(sku, (refused, _))| Sale {
                    sku: sku.to_owned(),
                    refused,
                });
    }
    Ok(sales)
}

/// The exact product a line sold, and the SKU it was sold by.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct Product {
    pub provider: String,
    pub sku: String,
    pub item: String,
    pub id: String,
}

impl Product {
    fn told(&self) -> Value {
        json!({
            "providerKey": self.provider,
            "sku": self.sku,
            "catalogItemId": self.item,
            "productId": self.id,
        })
    }

    fn of(row: &Row) -> Result<Self, Failed> {
        let of = |column| text(row, column).map(str::to_owned);
        Ok(Self {
            provider: of("providerKey")?,
            sku: of("sku")?,
            item: of("catalogItemId")?,
            id: of("productId")?,
        })
    }
}

/// `PickDetails`. A printing or language that is None is not confirmed yet.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Details {
    pub condition: String,
    pub printing: Option<String>,
    pub language: Option<String>,
    pub set: Option<String>,
    pub number: Option<String>,
    pub image: Option<String>,
    pub evidence: Option<String>,
}

/// `readChannelPickProducts`, with the seller's own links of what TCGplayer sold.
pub async fn details(
    sources: &Sources,
    seller: &str,
    products: &HashSet<Product>,
) -> Result<HashMap<Product, Details>, Failed> {
    if products.is_empty() {
        return Ok(HashMap::new());
    }
    let links = links(&sources.inventory, seller, products).await?;
    let link = |product: &Product| {
        let is_sold = product.provider == TCGPLAYER;
        links
            .get(&(product.sku.clone(), product.id.clone()))
            .filter(|_| is_sold)
    };
    // Only TCGplayer sells by a SKU of its own, so its product is confirmed by the seller's link or by
    // Catalog. Others sell exactly the product that was listed here.
    let (by_sku, by_product): (Vec<&Product>, Vec<&Product>) = products
        .iter()
        .partition(|product| product.provider == TCGPLAYER && link(product).is_none());
    let catalog = &sources.catalog;
    let mut found = HashMap::new();
    if !by_sku.is_empty() {
        let conditions: Value = CONDITIONS
            .iter()
            .map(|(told, code)| ((*told).to_owned(), Value::from(*code)))
            .collect::<Row>()
            .into();
        let (asked, conditions) = (written(&by_sku), conditions.to_string());
        for row in all(
            catalog,
            BY_SKU,
            &[Bind::Text(&asked), Bind::Text(&conditions)],
        )
        .await?
        {
            found.insert(Product::of(&row)?, of_row(&row)?);
        }
    }
    if !by_product.is_empty() {
        for row in all(catalog, BY_PRODUCT, &[Bind::Text(&written(&by_product))]).await? {
            let product = Product::of(&row)?;
            let mut details = of_row(&row)?;
            let (printing, language) = link(&product).cloned().unwrap_or_default();
            // A sealed product is given a printing too, but it says nothing about a box.
            details.printing = if details.condition.is_empty() {
                Some(String::new())
            } else {
                printing.or(details.printing)
            };
            let own = details.language.as_deref().ok_or_else(unread)?;
            details.language = language.or_else(|| Some(language_name(own).to_owned()));
            found.insert(product, details);
        }
    }
    let items: HashSet<&str> = found.keys().map(|product| product.item.as_str()).collect();
    let sets = sets(catalog, &items.into_iter().collect::<Vec<_>>()).await?;
    for (product, details) in &mut found {
        if let Some((set, number)) = sets.get(&product.item) {
            (details.set, details.number) = (set.clone(), number.clone());
        }
    }
    Ok(found)
}

fn written(products: &[&Product]) -> String {
    let products: Value = products.iter().map(|product| product.told()).collect();
    products.to_string()
}

fn of_row(row: &Row) -> Result<Details, Failed> {
    Ok(Details {
        condition: text(row, "condition")?.to_owned(),
        printing: maybe(row, "printing"),
        language: maybe(row, "language"),
        set: None,
        number: None,
        image: maybe(row, "imageUrl").filter(|url| is_ours(url)),
        evidence: maybe(row, "evidenceVersion"),
    })
}

/// Whether a picture is one Chase Sets serves.
fn is_ours(url: &str) -> bool {
    [
        "https://assets.chasesets.com/",
        "https://assets.staging.chasesets.com/",
        "https://assets.preview.chasesets.com/",
        "/fake-cdn/",
    ]
    .iter()
    .any(|start| url.starts_with(start))
}

type Links = HashMap<(String, String), (Option<String>, Option<String>)>;

/// The printing and the language TCGplayer gives each SKU, by the seller's link of it to a product.
async fn links(
    inventory: &Pool,
    seller: &str,
    products: &HashSet<Product>,
) -> Result<Links, Failed> {
    let sold = products
        .iter()
        .filter(|product| product.provider == TCGPLAYER);
    let skus: Vec<&str> = sold.map(|product| product.sku.as_str()).collect();
    if skus.is_empty() {
        return Ok(Links::new());
    }
    let rows = all(inventory, LINKS, &[Bind::Text(seller), Bind::Texts(&skus)]).await?;
    let links = rows.iter().map(|row| {
        let of = (
            text(row, "sku_id")?.to_owned(),
            text(row, "product_id")?.to_owned(),
        );
        Ok((of, (maybe(row, "printing"), maybe(row, "language"))))
    });
    links.collect()
}

/// A language Catalog has no name for is told by its code.
fn language_name(code: &str) -> &str {
    let mut known = LANGUAGES.iter();
    known
        .find(|(known, _)| known.eq_ignore_ascii_case(code))
        .map_or(code, |(_, name)| name)
}

pub type Sets = HashMap<String, (Option<String>, Option<String>)>;

/// The set each item came in and its number there. A set with an accepted English name leads with it.
pub async fn sets(catalog: &Pool, items: &[&str]) -> Result<Sets, Failed> {
    if items.is_empty() {
        return Ok(Sets::new());
    }
    let rows = all(catalog, SETS, &[Bind::Texts(items)]).await?;
    let sets = rows.iter().map(|row| {
        let aliases = row.get("aliases").and_then(Value::as_array);
        let set =
            maybe(row, "set_name").map(|name| match english(aliases.map_or(&[], Vec::as_slice)) {
                Some(alias) => beside(alias, &name),
                None => name,
            });
        let item = text(row, "catalog_item_id")?.to_owned();
        Ok((item, (set, maybe(row, "number"))))
    });
    sets.collect()
}

/// `selectDisplayAlias`
fn english(aliases: &[Value]) -> Option<&str> {
    let of = |alias: &'_ Value, name: &str| alias[name].as_str().unwrap_or_default().to_owned();
    let rank = |alias: &Value| match alias["confidence"].as_str() {
        Some("exact") => 3,
        Some("manual") => 2,
        Some("high") => 1,
        _ => 0,
    };
    let is_eligible = |alias: &&Value| {
        let language = of(alias, "language");
        let language = js::trim(&language).to_lowercase();
        let kind = of(alias, "type");
        (language == "en" || language.starts_with("en-"))
            && !["generated-translation", "species-name", "romanization"].contains(&kind.as_str())
            && rank(alias) > 0
            && !js::trim(&of(alias, "text")).is_empty()
    };
    let before = |left: &&Value, right: &&Value| -> Ordering {
        let first = |alias: &Value| {
            (
                Reverse(alias["type"] == "official-equivalent"),
                Reverse(rank(alias)),
            )
        };
        first(left)
            .cmp(&first(right))
            .then_with(|| compared(&of(left, "normalized"), &of(right, "normalized")))
            .then_with(|| compared(&of(left, "text"), &of(right, "text")))
    };
    let chosen = aliases.iter().filter(is_eligible).min_by(before)?;
    chosen["text"].as_str().map(js::trim)
}

/// `composeDisplayWithNativeSecondary`
fn beside(primary: &str, native: &str) -> String {
    let native = js::trim(native);
    if native.is_empty() || primary == native {
        primary.to_owned()
    } else {
        format!("{primary} ({native})")
    }
}

/// The name and the code of each storage location that has both.
pub async fn locations(
    inventory: &Pool,
    seller: &str,
    ids: &[&str],
) -> Result<HashMap<String, (String, String)>, Failed> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = all(
        inventory,
        LOCATIONS,
        &[Bind::Texts(ids), Bind::Text(seller)],
    )
    .await?;
    let known = rows.iter().filter_map(|row| {
        let of = |column| maybe(row, column).filter(|text| !text.is_empty());
        Some((
            of("storage_location_id")?,
            (of("name")?, of("ship_from_code")?),
        ))
    });
    Ok(known.collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(identity: &str) -> Value {
        json!({
            "connectionId": "con_1",
            "externalOrderReference": "A-\"1\"",
            "saleKey": {
                "version": "v1",
                "providerKey": "tcgplayer",
                "sellerEnvironmentLineage": r#"["tcgplayer-connector/v1","acc_1","con_1"]"#,
                "orderLineIdentity": identity,
            },
        })
    }

    #[test]
    fn a_line_proves_the_sku_it_sold() {
        let good = r#"["tcgplayer-order-line/v1","A-\"1\"","12","345"]"#;
        assert_eq!(sku("acc_1", &line(good)), Some("345"));
        assert_eq!(sku("acc_2", &line(good)), None);
        for other in [
            "",
            "{}",
            "[]",
            r#"["tcgplayer-order-line/v1","A-\"1\"","12",345]"#,
            r#"["tcgplayer-order-line/v1","A-\"1\"","12",""]"#,
            r#"["tcgplayer-order-line/v1","A-\"1\"","1x","345"]"#,
            r#"["tcgplayer-order-line/v1","A-\"1\"","12","345","6"]"#,
            r#"["tcgplayer-order-line/v1", "A-\"1\"","12","345"]"#,
            r#"["tcgplayer-order-line/v1","A-2","12","345"]"#,
        ] {
            assert_eq!(sku("acc_1", &line(other)), None, "{other}");
        }
        let ebay = json!({ "saleKey": { "providerKey": "ebay", "orderLineIdentity": 7 } });
        assert_eq!(sku("acc_1", &ebay), Some(""));
        assert_eq!(sku("acc_1", &json!({})), None);
    }

    #[test]
    fn a_count_is_a_whole_number() {
        for (given, count) in [
            (json!(0), Some(0)),
            (json!(-0.0), Some(0)),
            (json!(2.0), Some(2)),
            (json!(-3), Some(-3)),
            (
                json!(9_007_199_254_740_991_i64),
                Some(9_007_199_254_740_991),
            ),
            (json!(9_007_199_254_740_992_i64), None),
            (json!(0.5), None),
            (json!("1"), None),
            (json!(null), None),
        ] {
            assert_eq!(safe(&given), count, "{given}");
        }
    }

    #[test]
    fn a_language_has_a_name() {
        for (code, name) in [
            ("ja", "Japanese"),
            ("zh-tw", "Chinese (Taiwan)"),
            ("pt-BR", "Brazilian Portuguese"),
            ("grc", "Ancient Greek"),
            ("zhs", "zhs"),
            ("xx", "xx"),
        ] {
            assert_eq!(language_name(code), name);
        }
    }

    #[test]
    fn a_picture_is_one_that_is_served_here() {
        for (url, is_told) in [
            ("https://assets.chasesets.com/a.jpg", true),
            ("https://assets.staging.chasesets.com/a.jpg", true),
            ("/fake-cdn/a.jpg", true),
            ("https://assets.other.chasesets.com/a.jpg", false),
            ("http://assets.chasesets.com/a.jpg", false),
            ("x/fake-cdn/a.jpg", false),
        ] {
            assert_eq!(is_ours(url), is_told, "{url}");
        }
    }

    #[test]
    fn a_set_leads_with_its_accepted_english_name() {
        let alias = |text: &str, language: &str, kind: &str, confidence: &str| {
            json!({
                "text": text, "normalized": text.to_lowercase(), "language": language, "type": kind,
                "confidence": confidence,
            })
        };
        let weak = alias("Weak", "en", "set-equivalent", "candidate");
        let romanized = alias("Romanized", "en", "romanization", "exact");
        let french = alias("Autre", "fr", "official-equivalent", "exact");
        assert_eq!(english(&[weak.clone(), romanized, french]), None);
        let high = alias("B", " EN-us ", "set-equivalent", "high");
        let exact = alias("Z", "en", "set-equivalent", "exact");
        let earlier = alias(" Y ", "en", "set-equivalent", "exact");
        let official = alias("Official", "en", "official-equivalent", "high");
        assert_eq!(english(&[weak, high.clone()]), Some("B"));
        assert_eq!(english(&[high.clone(), exact.clone(), earlier]), Some("Y"));
        assert_eq!(english(&[high, exact, official]), Some("Official"));
        assert_eq!(beside("Base Set", " 拡張パック "), "Base Set (拡張パック)");
        assert_eq!(beside("Base Set", "Base Set"), "Base Set");
    }
}
