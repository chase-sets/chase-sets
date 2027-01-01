//! What an agent that shops reads of an order: `ordering/support/ucp-support/orders.ts`, and what Checkout
//! has to know to tell it of a checkout. Which agent asks, and whether its platform may, is the host's to know.

use crate::{
    NAME, Row,
    changes::Stop,
    checkout,
    orders::{self, Side},
    routes::{self, DEPLOYMENT, TAX_QUOTES, optional},
};
use chase_sets_agent_documents_api::envelope::{Message, error, success};
use chase_sets_api_mounts::{Caller, Failed, Hosted, Setting, rows::unread};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value, json};
use std::iter;
use url::Url;

const SIGNED_OUT: &str = "UCP order reads require a linked marketplace account.";
const FORBIDDEN: &str = "The linked marketplace account cannot view orders.";
const UNNAMED: &str = "Order id is required.";
const NOT_FOUND: &str = "Order not found for the linked marketplace account.";

/// What an agent is told of an address, with the name it has in ours. The street comes after the first.
const PLACE: [(&str, &str); 5] = [
    ("name", "name"),
    ("address_locality", "city"),
    ("address_region", "state"),
    ("address_country", "country"),
    ("postal_code", "postalCode"),
];

/// What the host may be told, for what a checkout would come to.
pub const SETTINGS: &[Setting] = &[optional(DEPLOYMENT), optional(TAX_QUOTES)];

pub struct AgentOrders {
    db: Pool,
    sources: checkout::Sources,
}

impl AgentOrders {
    /// Of a host that reads Checkout's and Commercial Terms' databases as well.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            sources: routes::sources(hosted),
        }
    }

    /// Those of the orders that the account bought, each with its lines: `createCheckoutUcpOrderFactsReader`.
    pub async fn purchases(
        &self,
        orders: &[&str],
        buyer: &str,
    ) -> Result<Vec<(Row, Vec<Row>)>, Failed> {
        let mut found = Vec::new();
        for id in orders {
            found.extend(orders::with_lines(&self.db, Side::Buyer, id, buyer).await?);
        }
        Ok(found)
    }

    /// What a checkout would come to now: `previewCheckoutFulfillment`. None for one that is refused.
    pub async fn preview(&self, body: &Value, buyer: &str) -> Result<Option<Value>, Failed> {
        match checkout::preview(&self.sources, body, buyer).await {
            Ok(preview) => Ok(Some(preview)),
            Err(Stop::Failed(failed)) => Err(failed),
            Err(_) => Ok(None),
        }
    }

    /// `get_order`. `id` is None for a tool that is asked for none. `own` is the origin the caller used.
    pub async fn order(
        &self,
        id: Option<&str>,
        caller: Option<&Caller>,
        own: &str,
    ) -> Result<Value, Failed> {
        let Some(caller) = caller else {
            return Ok(error(Message::error("authentication_required", SIGNED_OUT)));
        };
        if !caller.permissions.contains(&"orders.view") {
            return Ok(error(Message::error("authorization_forbidden", FORBIDDEN)));
        }
        let Some(id) = id else {
            let unnamed = Message::error("validation_failed", UNNAMED).at("$.id");
            return Ok(error(unnamed));
        };
        let own = Url::parse(own).map_err(|_| unread())?;
        for side in [Side::Buyer, Side::Seller] {
            let found = orders::with_lines(&self.db, side, id, &caller.account_id).await?;
            if let Some((order, lines)) = found {
                return Ok(success(told(&order, &lines, side, &own)?, vec![]));
            }
        }
        let missing = Message::error("not_found", NOT_FOUND).at("$.id");
        Ok(error(missing))
    }
}

fn of(row: &Row, field: &str) -> Value {
    row.get(field).cloned().unwrap_or_default()
}

/// `usdMinorUnits`: what is past the cents is cut off.
fn cents(row: &Row, field: &str) -> Result<Value, Failed> {
    let amount = row.get(field).and_then(Value::as_str);
    let mut parts = amount.ok_or_else(unread)?.trim().split('.');
    let [whole, rest] = [(); 2].map(|()| parts.next().unwrap_or_default());
    let rest = rest.chars().chain(iter::repeat('0')).take(2);
    let digits: String = whole.chars().chain(rest).collect();
    let cents: i64 = digits.parse().map_err(|_| unread())?;
    Ok(cents.into())
}

/// `orderUcpResource`
fn told(order: &Row, lines: &[Row], side: Side, own: &Url) -> Result<Map<String, Value>, Failed> {
    let id = order.get("order_id").and_then(Value::as_str);
    let id = id.ok_or_else(unread)?;
    let (name, label, page) = match side {
        Side::Buyer => ("purchase", "Purchase", "purchases"),
        Side::Seller => ("sale", "Sale", "sales"),
    };
    let reference = order.get("display_reference").and_then(Value::as_str);
    let page = own.join(&format!("/account/{page}/{id}"));
    let is_ready = !of(order, "ready_for_fulfillment_at").is_null();
    let parts: Vec<Value> = lines
        .iter()
        .map(|line| json!({ "id": of(line, "line_id"), "quantity": of(line, "quantity") }))
        .collect();
    let lines: Result<Vec<Value>, Failed> = lines
        .iter()
        .map(|row| line(row, side, order["status"] == "cancelled", is_ready))
        .collect();
    let mut expected = json!({
        "id": format!("fulfillment_{id}"),
        "line_items": parts,
        "method_type": "shipping",
        "destination": place(order.get("shipping_destination_snapshot"))?,
    });
    expected["description"] = if is_ready {
        "Order is ready for fulfillment."
    } else {
        "Fulfillment will begin after payment and reservation complete."
    }
    .into();
    let events = is_ready.then(|| {
        json!({
            "id": format!("ready_{id}"),
            "occurred_at": of(order, "ready_for_fulfillment_at"),
            "type": "ready_for_fulfillment",
            "line_items": parts,
            "description": "Order is ready for fulfillment.",
        })
    });
    let adjusted = match of(order, "cancelled_at") {
        Value::Null => None,
        at => {
            let why = match of(order, "cancellation_reason") {
                Value::Null => "Order cancelled.".into(),
                why => why,
            };
            Some(json!({
                "id": format!("cancellation_{id}"),
                "type": "cancellation",
                "occurred_at": at,
                "description": why,
                "status": "completed",
            }))
        }
    };
    let told = json!({
        "id": id,
        "label": format!("{label} {}", reference.ok_or_else(unread)?),
        "checkout_id": match of(order, "source_reference_id") {
            Value::Null => id.into(),
            source => source,
        },
        "permalink_url": page.map_err(|_| unread())?.as_str(),
        "currency": "USD",
        "status": of(order, "status"),
        "line_items": lines?,
        "fulfillment": {
            "expectations": [expected],
            "events": events.into_iter().collect::<Vec<_>>(),
        },
        "adjustments": adjusted.into_iter().collect::<Vec<_>>(),
        "totals": [
            { "type": "subtotal", "amount": cents(order, "item_subtotal_amount")? },
            { "type": "fulfillment", "amount": cents(order, "shipping_charge_amount")? },
            { "type": "tax", "amount": cents(order, "sales_tax_amount")? },
            { "type": "total", "amount": cents(order, "total_amount")? },
        ],
        "extensions": { "chase_sets": extension(order, name, side) },
    });
    match told {
        Value::Object(told) => Ok(told),
        _ => Err(unread()),
    }
}

/// `listOrderExtension`. What a sale earns is the seller's to read.
fn extension(order: &Row, name: &str, side: Side) -> Value {
    let earned: &[&str] = match side {
        Side::Buyer => &[],
        Side::Seller => &["seller_net_amount", "marketplace_sales_fee_amount"],
    };
    let fields = [
        "source_type",
        "source_reference_id",
        "buyer_account_id",
        "seller_account_id",
    ]
    .iter()
    .chain(earned)
    .chain(&["created_at", "updated_at"]);
    let fields = fields.map(|field| ((*field).to_owned(), of(order, field)));
    iter::once(("perspective".to_owned(), name.into()))
        .chain(fields)
        .collect()
}

fn line(row: &Row, side: Side, is_cancelled: bool, is_ready: bool) -> Result<Value, Failed> {
    let mut own = json!({ "listing_id": of(row, "listing_id") });
    if side == Side::Seller {
        own["inventory_item_id"] = of(row, "inventory_item_id");
    }
    own["catalog_item_id"] = of(row, "catalog_catalog_item_id");
    own["product_id"] = of(row, "product_id");
    own["card_variant"] = of(row, "card_variant");
    let quantity = of(row, "quantity");
    let (quantity, status) = if is_cancelled {
        let none = json!({ "original": quantity, "total": 0, "fulfilled": 0 });
        (none, "removed")
    } else if is_ready {
        let all = json!({ "total": quantity, "fulfilled": quantity });
        (all, "fulfilled")
    } else {
        let all = json!({ "total": quantity, "fulfilled": 0 });
        (all, "processing")
    };
    let total = cents(row, "line_total_amount")?;
    Ok(json!({
        "id": of(row, "line_id"),
        "item": {
            "id": of(row, "product_id"),
            "title": of(row, "item_title"),
            "subtitle": of(row, "item_subtitle"),
            "price": cents(row, "unit_price_amount")?,
            "extensions": { "chase_sets": own },
        },
        "quantity": quantity,
        "totals": [
            { "type": "subtotal", "amount": total },
            { "type": "total", "amount": total },
        ],
        "status": status,
    }))
}

/// `addressToUcp`. A part that was never given is left out.
fn place(address: Option<&Value>) -> Result<Value, Failed> {
    let address = address.filter(|address| !address.is_null());
    let address = address.ok_or_else(unread)?;
    let mut told = Map::new();
    for (name, ours) in PLACE {
        if let Some(value) = address.get(ours) {
            told.insert(name.into(), value.clone());
        }
        if name == "name" {
            let street = ["line1", "line2"].map(|line| address.get(line).and_then(Value::as_str));
            let street = street.into_iter().flatten().filter(|line| !line.is_empty());
            let street: Vec<&str> = street.collect();
            told.insert("street_address".into(), street.join("\n").into());
        }
    }
    Ok(told.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(value: Value) -> Row {
        match value {
            Value::Object(row) => row,
            _ => unreachable!(),
        }
    }

    fn order(more: Value) -> Row {
        let mut order = row(json!({
            "order_id": "ord_1", "display_reference": "CS-1", "source_type": "checkout",
            "source_reference_id": null, "buyer_account_id": "acct_b", "seller_account_id": "acct_s",
            "status": "pending-payment", "item_subtotal_amount": "7.50", "shipping_charge_amount": "1",
            "sales_tax_amount": "0.519", "total_amount": "9.019", "marketplace_sales_fee_amount": "0.75",
            "seller_net_amount": "6.75", "created_at": "2026-01-01T00:00:00.000Z",
            "updated_at": "2026-01-02T00:00:00.000Z", "ready_for_fulfillment_at": null,
            "cancelled_at": null, "cancellation_reason": null,
            "shipping_destination_snapshot": { "name": "A", "line1": "1 Road", "line2": "", "city": "B",
                "country": "US", "postalCode": null },
        }));
        order.extend(row(more));
        order
    }

    fn lines() -> [Row; 1] {
        [row(json!({
            "line_id": "line_1", "listing_id": "lst_1", "inventory_item_id": "inv_1",
            "catalog_catalog_item_id": "cat_1", "product_id": "prd_1", "item_title": "Card",
            "item_subtitle": null, "card_variant": null, "unit_price_amount": "3.75", "quantity": 2,
            "line_total_amount": "7.50",
        }))]
    }

    fn told_to(side: Side, more: Value) -> Value {
        let own = Url::parse("https://shop.example").unwrap();
        told(&order(more), &lines(), side, &own).unwrap().into()
    }

    #[test]
    fn money_is_told_in_cents_and_the_rest_is_cut_off() {
        for (amount, told) in [
            ("0", 0),
            ("0.00", 0),
            ("12", 1200),
            ("12.5", 1250),
            ("12.349", 1234),
            ("-0.50", -50),
            (" 7.01 ", 701),
        ] {
            let row = row(json!({ "amount": amount }));
            assert_eq!(cents(&row, "amount").unwrap(), told, "{amount}");
        }
        for unread in [
            json!({}),
            json!({ "amount": null }),
            json!({ "amount": "NaN" }),
        ] {
            assert!(cents(&row(unread), "amount").is_err());
        }
    }

    #[test]
    fn a_buyer_is_told_what_an_order_is_and_not_what_it_earns() {
        assert_eq!(
            told_to(Side::Buyer, json!({})).to_string(),
            concat!(
                r#"{"id":"ord_1","label":"Purchase CS-1","checkout_id":"ord_1","#,
                r#""permalink_url":"https://shop.example/account/purchases/ord_1","currency":"USD","#,
                r#""status":"pending-payment","line_items":[{"id":"line_1","item":{"id":"prd_1","title":"Card","#,
                r#""subtitle":null,"price":375,"extensions":{"chase_sets":{"listing_id":"lst_1","#,
                r#""catalog_item_id":"cat_1","product_id":"prd_1","card_variant":null}}},"#,
                r#""quantity":{"total":2,"fulfilled":0},"totals":[{"type":"subtotal","amount":750},"#,
                r#"{"type":"total","amount":750}],"status":"processing"}],"fulfillment":{"expectations":["#,
                r#"{"id":"fulfillment_ord_1","line_items":[{"id":"line_1","quantity":2}],"#,
                r#""method_type":"shipping","destination":{"name":"A","street_address":"1 Road","#,
                r#""address_locality":"B","address_country":"US","postal_code":null},"#,
                r#""description":"Fulfillment will begin after payment and reservation complete."}],"events":[]},"#,
                r#""adjustments":[],"totals":[{"type":"subtotal","amount":750},{"type":"fulfillment","amount":100},"#,
                r#"{"type":"tax","amount":51},{"type":"total","amount":901}],"extensions":{"chase_sets":{"#,
                r#""perspective":"purchase","source_type":"checkout","source_reference_id":null,"#,
                r#""buyer_account_id":"acct_b","seller_account_id":"acct_s","#,
                r#""created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-02T00:00:00.000Z"}}}"#
            )
        );
    }

    #[test]
    fn a_seller_is_told_what_it_earns_and_from_which_stock() {
        let ready = json!({
            "status": "ready-for-fulfillment", "ready_for_fulfillment_at": "2026-01-03T00:00:00.000Z",
            "source_reference_id": "chk_1",
        });
        let told = told_to(Side::Seller, ready);
        assert_eq!(told["label"], "Sale CS-1");
        assert_eq!(told["checkout_id"], "chk_1");
        assert_eq!(
            told["permalink_url"],
            "https://shop.example/account/sales/ord_1"
        );
        let own = &told["extensions"]["chase_sets"];
        assert_eq!(own["seller_net_amount"], "6.75");
        assert_eq!(own["marketplace_sales_fee_amount"], "0.75");
        let line = &told["line_items"][0];
        let stock = &line["item"]["extensions"]["chase_sets"]["inventory_item_id"];
        assert_eq!(stock, "inv_1");
        assert_eq!(line["quantity"], json!({ "total": 2, "fulfilled": 2 }));
        assert_eq!(line["status"], "fulfilled");
        let events = &told["fulfillment"]["events"];
        assert_eq!(events[0]["id"], "ready_ord_1");
        assert_eq!(events[0]["occurred_at"], "2026-01-03T00:00:00.000Z");
    }

    #[test]
    fn a_cancelled_order_has_nothing_left_in_it() {
        let at = "2026-01-04T00:00:00.000Z";
        for (reason, words) in [
            (Value::Null, "Order cancelled."),
            ("Sold out.".into(), "Sold out."),
        ] {
            // One that was ready before keeps that it was.
            let cancelled = json!({
                "status": "cancelled", "cancelled_at": at, "cancellation_reason": reason,
                "ready_for_fulfillment_at": at,
            });
            let told = told_to(Side::Buyer, cancelled);
            let line = &told["line_items"][0];
            let none = json!({ "original": 2, "total": 0, "fulfilled": 0 });
            assert_eq!(line["quantity"], none);
            assert_eq!(line["status"], "removed");
            assert_eq!(
                told["adjustments"].to_string(),
                format!(
                    r#"[{{"id":"cancellation_ord_1","type":"cancellation","occurred_at":"{at}","description":"{words}","status":"completed"}}]"#
                )
            );
        }
    }
}
