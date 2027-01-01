//! What the recommendations for one card were made of, as an agent is told: `explainAccountPricingSignals` of
//! `recommendations/read-model/queries.ts`.

use crate::{Row, counted, recommendations};
use chase_sets_api_mounts::{
    Failed, Query,
    agent_tools::Stopped,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

const STOCK: &str = "SELECT COALESCE(SUM(item.total_quantity), 0)::integer AS stock, \
        COALESCE(SUM(holds.quantity), 0)::integer AS held \
    FROM pricing_inventory_item_inputs item \
    LEFT JOIN (SELECT item_id, SUM(quantity)::integer AS quantity FROM pricing_inventory_hold_inputs \
        WHERE status = 'active' GROUP BY item_id) holds ON holds.item_id = item.item_id \
    WHERE item.seller_account_id = $1 AND item.catalog_catalog_item_id = $2 \
        AND ($3::text IS NULL OR item.product_id = $3)";

/// Of every seller and buyer. A price is told only where all that count have one currency. One without a currency,
/// or from before versions were kept, counts as being there and not for its price.
const MARKET: &str = "SELECT \
        COUNT(*) FILTER (WHERE is_listing AND status = 'active')::integer AS listings, \
        to_jsonb(CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE is_listing) = 1 \
            THEN MIN(price) FILTER (WHERE is_listing AND currency IS NOT NULL) END) AS lowest, \
        CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE is_listing) = 1 \
            THEN MIN(currency) FILTER (WHERE is_listing) END AS lowest_currency, \
        COUNT(*) FILTER (WHERE NOT is_listing AND status = 'submitted')::integer AS offers, \
        to_jsonb(CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE NOT is_listing) = 1 \
            THEN MAX(price) FILTER (WHERE NOT is_listing AND currency IS NOT NULL) END) AS highest, \
        CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE NOT is_listing) = 1 \
            THEN MIN(currency) FILTER (WHERE NOT is_listing) END AS highest_currency \
    FROM (SELECT true AS is_listing, status, price_amount AS price, product_id, \
            CASE WHEN status = 'active' AND last_stream_version > 0 THEN price_currency_code END AS currency \
        FROM pricing_market_listing_inputs WHERE catalog_catalog_item_id = $1 \
        UNION ALL SELECT false, status, price_amount, product_id, \
            CASE WHEN status = 'submitted' AND last_stream_version > 0 THEN price_currency_code END \
        FROM pricing_buyer_offer_inputs WHERE catalog_catalog_item_id = $1) inputs \
    WHERE $2::text IS NULL OR product_id = $2";

const ORDERED: &str = "SELECT COALESCE(SUM(quantity) FILTER (WHERE status = 'ready-for-fulfillment'), 0)::integer \
        AS ordered \
    FROM pricing_order_signal_lines \
    WHERE seller_account_id = $1 AND catalog_catalog_item_id = $2 AND ($3::text IS NULL OR product_id = $3)";

const SENT: &str = "SELECT COALESCE(SUM(sent.quantity) FILTER (WHERE sent.status = 'delivered'), 0)::integer \
        AS delivered, \
        COALESCE(SUM(sent.quantity) FILTER (WHERE sent.status = 'returned'), 0)::integer AS returned \
    FROM pricing_fulfillment_signal_lines sent \
    JOIN pricing_order_signal_lines ordered ON ordered.order_id = sent.order_id \
    WHERE ordered.seller_account_id = $1 AND sent.catalog_catalog_item_id = $2 \
        AND ($3::text IS NULL OR sent.product_id = $3)";

/// How many recommendations it names.
const NAMED: &str = "limit=5";

/// Of one card of the account, or of one product of it. What is recommended is always the whole card's.
pub async fn explained(
    db: &Pool,
    account: &str,
    card: &str,
    product: Option<&str>,
) -> Result<Value, Stopped> {
    let its = [Bind::Text(account), Bind::Text(card), Bind::Maybe(product)];
    let stock = one(db, STOCK, &its).await?;
    let market = one(db, MARKET, &its[1..]).await?;
    let ordered = one(db, ORDERED, &its).await?;
    let sent = one(db, SENT, &its).await?;
    let first = Query::parse(Some(NAMED));
    let found = recommendations::of_a_card(db, account, card, &first).await?;
    let found = Stopped::of(found)?;
    let (on_hand, held) = (counted(&stock, "stock")?, counted(&stock, "held")?);
    Ok(json!({
        "accountId": account,
        "catalogItemId": card,
        "productId": product,
        "inventory": {
            "stockOnHandQuantity": on_hand,
            "stockReservedQuantity": held,
            "availableQuantity": (on_hand - held).max(0),
        },
        "market": {
            "activeListingCount": market["listings"],
            "lowestListingPriceAmount": market["lowest"],
            "lowestListingPriceCurrencyCode": market["lowest_currency"],
            "activeOfferCount": market["offers"],
            "highestOfferPriceAmount": market["highest"],
            "highestOfferPriceCurrencyCode": market["highest_currency"],
        },
        "orders": { "committedOrderQuantity": ordered["ordered"] },
        "fulfillment": {
            "deliveredQuantity": sent["delivered"],
            "returnedQuantity": sent["returned"],
        },
        "recommendations": found["items"],
    }))
}

/// The one row of a statement that only counts.
async fn one(db: &Pool, sql: &str, of: &[Bind<'_>]) -> Result<Row, Failed> {
    let found = rows::all(db, sql, of).await?.pop();
    found.ok_or_else(rows::unread)
}
