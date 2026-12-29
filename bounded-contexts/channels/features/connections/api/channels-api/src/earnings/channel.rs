//! What the connected channels sold: `sale-earnings/read-model/sales.ts`.

use super::{Sold, Taken, cents};
use crate::{Row, column, count, millis, text, whole};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashMap;

pub const CONNECTIONS: &str = "SELECT connection_id,provider_key FROM channel_connections
      WHERE account_id=$1 AND provider_key IN ('tcgplayer','ebay') ORDER BY connection_id";

pub const HISTORY: &str = "SELECT facts FROM channel_order_history
      WHERE account_id=$1 AND sold_at >= now() - make_interval(days => $2::int) AND facts->>'status' <> 'cancelled'
      ORDER BY sold_at DESC, order_number LIMIT $3";

pub const LINES: &str = "SELECT committed_sale->'saleKey'->>'orderLineIdentity' AS identity,
                  committed_sale->>'inventoryItemId' AS item_id,
                  committed_sale->>'inventoryAdjustmentEventId' AS event_id,
                  committed_sale->'appliedQuantity' = committed_sale->'requestedQuantity' AS complete
             FROM channel_order_lines
            WHERE connection_id=ANY($1::text[]) AND committed_sale->'saleKey'->>'providerKey'='tcgplayer'
              AND committed_sale->'saleKey'->>'orderLineIdentity'=ANY($2::text[])
              AND committed_sale->>'inventoryAdjustmentEventId' IS NOT NULL";

pub const EBAY: &str = "SELECT order_id,min(sold_at) AS sold_at,coalesce(sum(quantity),0)::int AS quantity,
            (array_agg(order_totals) FILTER (WHERE order_totals IS NOT NULL))[1] AS totals,
            jsonb_agg(CASE WHEN committed_sale->>'inventoryAdjustmentEventId' IS NOT NULL THEN jsonb_build_object(
              'itemId',committed_sale->>'inventoryItemId',
              'eventId',committed_sale->>'inventoryAdjustmentEventId',
              'complete',committed_sale->'appliedQuantity' = committed_sale->'requestedQuantity'
                AND detail IS DISTINCT FROM 'quantity-changed') END ORDER BY line_item_id) AS lines,
            EXISTS (SELECT 1 FROM channel_fulfillment_orders listed
              WHERE listed.connection_id=channels_ebay_order_lines.connection_id AND listed.order_reference=order_id
                AND listed.status='active' AND listed.provider_order_status->>'value'='closed') AS left_open_list
       FROM channels_ebay_order_lines
      WHERE connection_id=ANY($4::text[]) AND account_id=$1 AND sold_at >= now() - make_interval(days => $2::int)
      GROUP BY connection_id,order_id HAVING NOT bool_or(cancelled)
      ORDER BY min(sold_at) DESC,order_id LIMIT $3";

/// `shippedStatuses`
const SHIPPED: [&str; 3] = ["shipped", "delivered", "completed"];

/// `readSaleConnections`: every one the account ever had, because an old one still holds its sales.
pub struct Connections {
    tcgplayer: Vec<String>,
    ebay: Vec<String>,
}

impl Connections {
    pub async fn of(db: &Pool, account: &str) -> Result<Self, Failed> {
        let found = rows::all(db, CONNECTIONS, &[Bind::Text(account)]).await?;
        let mut all = Self {
            tcgplayer: Vec::new(),
            ebay: Vec::new(),
        };
        for row in &found {
            let own = match text(row, "provider_key")? {
                "ebay" => &mut all.ebay,
                _ => &mut all.tcgplayer,
            };
            own.push(text(row, "connection_id")?.to_owned());
        }
        Ok(all)
    }

    /// Those of one channel. Chase Sets itself has none.
    pub fn of_channel(&self, channel: &str) -> &[String] {
        match channel {
            "tcgplayer" => &self.tcgplayer,
            "ebay" => &self.ebay,
            _ => &[],
        }
    }
}

fn borrowed(texts: &[String]) -> Vec<&str> {
    texts.iter().map(String::as_str).collect()
}

/// `readTcgplayerOrders` and `readSoldLines`
pub async fn tcgplayer(
    db: &Pool,
    account: &str,
    connections: &Connections,
    days: i64,
    most: i64,
) -> Result<Vec<Sold>, Failed> {
    let binds = [Bind::Text(account), Bind::Whole(days), Bind::Whole(most)];
    let found = rows::all(db, HISTORY, &binds).await?;
    let orders = found.iter().map(|row| order(column(row, "facts")?));
    let orders: Vec<(Sold, Vec<Option<String>>)> = orders.collect::<Result<_, Failed>>()?;
    let asked = orders.iter().flat_map(|(_, lines)| lines.iter().flatten());
    let asked: Vec<&str> = asked.map(String::as_str).collect();
    let recorded = if connections.tcgplayer.is_empty() || asked.is_empty() {
        Vec::new()
    } else {
        let own = borrowed(&connections.tcgplayer);
        rows::all(db, LINES, &[Bind::Texts(&own), Bind::Texts(&asked)]).await?
    };
    let known = taken(&recorded)?;
    let sales = orders.into_iter().map(|(mut sale, lines)| {
        let of = |line: Option<String>| known.get(&line?).cloned().flatten();
        sale.lines = lines.into_iter().map(of).collect();
        sale
    });
    Ok(sales.collect())
}

/// An order of the history, and what each of its lines is recorded under.
pub fn order(facts: &Value) -> Result<(Sold, Vec<Option<String>>), Failed> {
    let named = |name: &str| facts.get(name).and_then(Value::as_str);
    let number = named("orderNumber").ok_or_else(rows::unread)?;
    let sold_at = named("soldAt").ok_or_else(rows::unread)?;
    let lines = facts.get("lines").and_then(Value::as_array);
    let lines = lines.ok_or_else(rows::unread)?;
    let mut quantity = 0;
    for line in lines {
        quantity += whole(Some(line.get("quantity").ok_or_else(rows::unread)?))?;
    }
    let sale = Sold {
        channel: "tcgplayer",
        number: number.to_owned(),
        sold_at: sold_at.to_owned(),
        at: millis(sold_at)?,
        quantity,
        gross: cents(facts.get("gross"))?,
        fees: cents(facts.get("fees"))?,
        refund: Some(cents(facts.get("refund"))?.unwrap_or(0.0)),
        lines: Vec::new(),
        is_shipped: named("status").is_some_and(|status| SHIPPED.contains(&status)),
        postage: None,
    };
    Ok((sale, identities(number, lines)))
}

/// `tcgplayerOrderLineIdentity` of each line that no other line of the order can be taken for.
pub fn identities(number: &str, lines: &[Value]) -> Vec<Option<String>> {
    let key = |line: &Value| ["productId", "skuId"].map(|name| line.get(name).cloned());
    let keys: Vec<_> = lines.iter().map(key).collect();
    let named = |own: &[Option<Value>; 2]| {
        let [Some(product), Some(sku)] = own else {
            return None;
        };
        let is_one = keys.iter().filter(|key| *key == own).count() == 1;
        (is_one && !product.is_null() && !sku.is_null())
            .then(|| js::stringify(&json!(["tcgplayer-order-line/v1", number, product, sku])))
    };
    keys.iter().map(named).collect()
}

/// The stock each recorded line took. One that two connections recorded against different stock is not
/// known to have taken either.
pub fn taken(recorded: &[Row]) -> Result<HashMap<String, Option<Taken>>, Failed> {
    let mut known: HashMap<String, Option<Taken>> = HashMap::new();
    for row in recorded {
        let line = Taken {
            item: text(row, "item_id")?.to_owned(),
            event: text(row, "event_id")?.to_owned(),
            is_complete: column(row, "complete")? == true,
        };
        let identity = text(row, "identity")?;
        let is_same = |known: &Option<Taken>| {
            let known = known.as_ref();
            known.is_some_and(|known| known.event == line.event)
        };
        let line = known.get(identity).is_none_or(is_same).then_some(line);
        known.insert(identity.to_owned(), line);
    }
    Ok(known)
}

/// `readEbayOrders`
pub async fn ebay(
    db: &Pool,
    account: &str,
    connections: &Connections,
    days: i64,
    most: i64,
) -> Result<Vec<Sold>, Failed> {
    if connections.ebay.is_empty() {
        return Ok(Vec::new());
    }
    let own = borrowed(&connections.ebay);
    let binds = [
        Bind::Text(account),
        Bind::Whole(days),
        Bind::Whole(most),
        Bind::Texts(&own),
    ];
    let found = rows::all(db, EBAY, &binds).await?;
    found.iter().map(ebay_order).collect()
}

pub fn ebay_order(row: &Row) -> Result<Sold, Failed> {
    let totals = column(row, "totals")?;
    let counted = totals.get("quantity").filter(|count| !count.is_null());
    let counted = counted.map(|count| whole(Some(count))).transpose()?;
    let quantity = count(row, "quantity")?;
    let [gross, fees, refund] = ["gross", "fees", "refund"].map(|name| cents(totals.get(name)));
    let (gross, fees, refund) = (gross?, fees?, refund?);
    let lines = column(row, "lines")?.as_array().ok_or_else(rows::unread)?;
    let lines = lines.iter().map(|line| {
        if line.is_null() {
            return Ok(None);
        }
        let named = |name: &str| line.get(name).and_then(Value::as_str).map(str::to_owned);
        let is_complete = line
            .get("complete")
            .is_some_and(|complete| complete == true);
        let (item, event) = named("itemId")
            .zip(named("eventId"))
            .ok_or_else(rows::unread)?;
        Ok(Some(Taken {
            item,
            event,
            is_complete,
        }))
    });
    let mut lines: Vec<Option<Taken>> = lines.collect::<Result<_, Failed>>()?;
    // It sold units that these lines do not hold, so its whole cost is not known.
    if counted != Some(quantity) {
        lines.push(None);
    }
    let sold_at = text(row, "sold_at")?;
    let has_left = column(row, "left_open_list")? == true;
    Ok(Sold {
        channel: "ebay",
        number: text(row, "order_id")?.to_owned(),
        sold_at: sold_at.to_owned(),
        at: millis(sold_at)?,
        quantity: counted.unwrap_or(quantity),
        gross,
        fees,
        refund,
        lines,
        // One that is refunded in full before it ships leaves eBay's open list too.
        is_shipped: has_left && refund.unwrap_or(0.0) < gross.unwrap_or(0.0),
        postage: None,
    })
}
