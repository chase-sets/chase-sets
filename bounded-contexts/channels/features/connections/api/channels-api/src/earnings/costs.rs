//! What the stock a sale took had cost: Inventory's `read-model/sold-stock-costs.ts` and
//! `domain/sold-stock-cost.ts`.

use super::Sold;
use crate::{Row, column, text, whole};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub const MOVED: &str = "WITH item AS (SELECT unnest($1::text[]) AS id
       UNION SELECT payload->>'itemId' FROM event_store_events WHERE event_id = ANY($2::text[]))
     SELECT event_id, event_type, payload->>'itemId' AS item_id, payload->>'accountId' AS account_id,
            COALESCE(payload->>'quantityDelta', payload->>'totalQuantity')::int AS quantity,
            payload->>'receiptId' AS receipt_id, payload->'receipt' AS receipt
       FROM event_store_events
      WHERE stream_id = ANY(ARRAY(SELECT prefix || item.id FROM item CROSS JOIN unnest($3::text[]) AS prefix))
        AND event_type IN ('inventory.item.created', 'inventory.item.adjusted', 'inventory.receipt.cost-corrected')
      ORDER BY stream_id, stream_version";

const CREATED: &str = "inventory.item.created";
const CORRECTED: &str = "inventory.receipt.cost-corrected";

/// `SoldStockCost`
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Paid {
    pub cents: Option<i128>,
    pub is_estimated: bool,
}

/// What each reduction of stock cost, by its event.
pub type Costs = HashMap<String, Paid>;

/// The streams of an item: its stock, and what its receipts cost.
const PREFIXES: [&str; 2] = ["inventory.item-", "inventory.receipt-cost-"];

/// `readSoldStockCosts`. A reduction counts for the item it is of, which is a later one than the sale names
/// where the card's details were corrected before the sale was read.
pub async fn read(db: &Pool, account: &str, sales: &[Sold]) -> Result<Costs, Failed> {
    let lines = sales.iter().flat_map(|sale| sale.lines.iter().flatten());
    let (mut items, events): (Vec<&str>, Vec<&str>) = lines
        .map(|line| (line.item.as_str(), line.event.as_str()))
        .unzip();
    items.sort_unstable();
    items.dedup();
    if items.is_empty() {
        return Ok(Costs::new());
    }
    let binds = [items.as_slice(), &events, &PREFIXES].map(Bind::Texts);
    let moved = rows::all(db, MOVED, &binds).await?;
    let asked: HashSet<&str> = events.into_iter().collect();
    costs(&moved, account, |event| asked.contains(event))
}

/// A part of a receipt, and what each unit of it cost.
struct Layer {
    quantity: i64,
    unit: Option<i128>,
    is_estimated: bool,
}

/// `layersOf`
fn layers(quantity: i64, receipt: &Value) -> Result<Vec<Layer>, Failed> {
    let named = |name: &str| receipt.get(name).and_then(Value::as_str);
    let status = named("status");
    if receipt.is_null() || status == Some("unknown") || named("currencyCode") != Some("USD") {
        return Ok(vec![Layer {
            quantity,
            unit: None,
            is_estimated: false,
        }]);
    }
    let parts = receipt.get("allocation").and_then(Value::as_array);
    let parts = parts.ok_or_else(rows::unread)?.iter().map(|part| {
        let unit = part.get("unitCents").and_then(Value::as_str);
        let unit = unit.and_then(|unit| unit.parse().ok());
        Ok(Layer {
            quantity: whole(Some(part.get("quantity").ok_or_else(rows::unread)?))?,
            unit: Some(unit.ok_or_else(rows::unread)?),
            is_estimated: status == Some("estimated"),
        })
    });
    parts.collect()
}

/// The stock of one item, of which the oldest goes first.
#[derive(Default)]
struct Stock {
    layers: Vec<Layer>,
    oldest: usize,
}

impl Stock {
    /// Every reduction uses up stock, whatever its reason.
    fn take(&mut self, mut left: i64) -> Paid {
        let mut paid = Paid {
            cents: Some(0),
            is_estimated: false,
        };
        while left > 0 {
            let Some(layer) = self.layers.get_mut(self.oldest) else {
                paid.cents = None;
                break;
            };
            let taken = left.min(layer.quantity);
            let cents = paid.cents.zip(layer.unit);
            paid.cents = cents.map(|(cents, unit)| cents + unit * i128::from(taken));
            paid.is_estimated |= layer.is_estimated;
            layer.quantity -= taken;
            left -= taken;
            if layer.quantity == 0 {
                self.oldest += 1;
            }
        }
        paid.is_estimated &= paid.cents.is_some();
        paid
    }
}

/// `soldStockCosts` of every item of the seller's own that moved.
pub fn costs(
    moved: &[Row],
    account: &str,
    is_asked: impl Fn(&str) -> bool,
) -> Result<Costs, Failed> {
    let mut owned = HashSet::new();
    let mut corrected = HashMap::new();
    for row in moved {
        let kind = text(row, "event_type")?;
        if kind == CREATED && column(row, "account_id")? == account {
            owned.insert(text(row, "item_id")?);
        }
        if let (CORRECTED, Some(receipt)) = (kind, column(row, "receipt_id")?.as_str()) {
            // Each correction names the entry before it, so the last one stands.
            corrected.insert(receipt, column(row, "receipt")?);
        }
    }
    let mut stocks: HashMap<&str, Stock> = HashMap::new();
    let mut costs = Costs::new();
    for row in moved {
        let quantity = whole(Some(column(row, "quantity")?))?;
        if text(row, "event_type")? == CORRECTED || quantity == 0 {
            continue;
        }
        let (item, event) = (text(row, "item_id")?, text(row, "event_id")?);
        if !owned.contains(item) {
            continue;
        }
        let stock = stocks.entry(item).or_default();
        if quantity > 0 {
            let receipt = corrected.get(event).filter(|receipt| !receipt.is_null());
            let receipt = receipt
                .copied()
                .map_or_else(|| column(row, "receipt"), Ok)?;
            stock.layers.extend(layers(quantity, receipt)?);
            continue;
        }
        let paid = stock.take(-quantity);
        if is_asked(event) {
            costs.insert(event.to_owned(), paid);
        }
    }
    Ok(costs)
}
