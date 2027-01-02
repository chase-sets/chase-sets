//! What eBay sold for a seller, and their answer about one line of an order
//! (`readEbaySalesStatus` and `answerEbayOrderLine` of `ebay-orders/read-model/store.ts`).

use crate::{INVALID, Of, Sellers, Stop, closed, now, within};
use chase_sets_api_mounts::Failed;
use chase_sets_channels_ebay_orders_runner::postgres::SOON;
use chase_sets_channels_observation_retry_runner::postgres::{Scope, reconcile_attention};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{
    postgres::{Error, Handler, row::node_row},
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};

pub const VIEW: &str = "orders.view";
pub const MANAGE: &str = "orders.manage";

/// `ebayOrderCheckReasonSql("line")`: why the seller should look at a line.
macro_rules! reason {
    () => {
        "CASE
  WHEN line.checked_at IS NOT NULL THEN NULL
  WHEN line.state IN ('unmapped','refused','in-check') THEN line.state
  WHEN line.state='recorded' AND line.detail='refunded' THEN 'refunded'
  WHEN line.state='recorded' AND line.cancelled THEN 'cancelled'
  WHEN line.state='recorded' AND line.detail='quantity-changed' THEN 'quantity-changed' END"
    };
}
pub(crate) use reason;
macro_rules! line {
    () => {
        "connection_id=$1 AND account_id=$2 AND order_id=$3 AND line_item_id=$4 AND checked_at IS NULL"
    };
}

pub const STATUS: &str = concat!(
    "WITH open AS (
       SELECT line.*,",
    reason!(),
    " AS reason FROM channels_ebay_order_lines line
       WHERE line.connection_id=$1 AND line.checked_at IS NULL
         AND (line.state<>'recorded' OR line.cancelled OR line.detail IS NOT NULL)
     ), shown AS (
       SELECT open.*,link.inventory_item_id,listing.item_title FROM open LEFT JOIN channels_ebay_sale_links link
         ON link.connection_id=open.connection_id AND link.external_listing_id=open.external_listing_id
         AND link.variation=open.variation
       LEFT JOIN channels_listing_publication_facts listing ON listing.listing_id=link.listing_id
         AND listing.account_id=open.account_id
       WHERE open.reason IS NOT NULL ORDER BY open.sold_at DESC,open.order_id,open.line_item_id LIMIT 20
     )
     SELECT binding.capabilities ? 'orders' AS access,
       (SELECT count(*)::int FROM channels_ebay_sale_links link
         WHERE link.connection_id=$1 AND link.ended_at IS NULL) AS listings,
       reads.read_through,CASE WHEN EXISTS (SELECT 1 FROM channels_ebay_sale_links link WHERE link.connection_id=$1
         AND (ended_at IS NULL OR ended_at>now()-interval '2592000 seconds')) OR (SELECT min(stock.updated_at)-interval '86400 seconds'
  FROM channels_ebay_listing_stock stock WHERE stock.connection_id=$1 AND stock.status='added') IS NOT NULL THEN reads.problem END AS problem,(SELECT count(*)::int FROM open WHERE reason IS NOT NULL) AS to_check,
       (SELECT jsonb_agg(jsonb_build_object('orderId',order_id,'lineItemId',line_item_id,'title',item_title,
         'inventoryItemId',inventory_item_id,'quantity',quantity,'soldAt',sold_at,'reason',reason,'detail',detail)
         ORDER BY sold_at DESC,order_id,line_item_id) FROM shown) AS orders
     FROM channels_ebay_seller_bindings binding
     LEFT JOIN channels_ebay_order_reads reads ON reads.connection_id=binding.current_connection_id
     WHERE binding.current_connection_id=$1 AND binding.account_id=$2"
);
pub const LOCK: &str =
    "SELECT 1 FROM channels_ebay_order_reads WHERE connection_id=$1 AND account_id=$2 FOR UPDATE";
pub const HANDLED: &str = concat!(
    "UPDATE channels_ebay_order_lines line SET checked_at=now()
         WHERE ",
    line!(),
    " AND ",
    reason!(),
    " IS NOT NULL RETURNING order_id"
);
pub const RECORDED: &str = concat!(
    "UPDATE channels_ebay_order_lines SET
         state=CASE WHEN quantity IS NULL OR unit_price_amount IS NULL THEN 'refused' ELSE 'pending' END,
         detail=CASE WHEN quantity IS NULL OR unit_price_amount IS NULL THEN 'amount-unreadable' END
         WHERE ",
    line!(),
    " AND state='in-check' RETURNING order_id"
);
pub const DUE: &str =
    "UPDATE channels_ebay_order_reads SET due_at=least(due_at,now()) WHERE connection_id=$1";

/// `readEbaySalesStatus`: null for a connection that is not the seller's current one.
pub async fn status(db: &Pool, of: &Of) -> Result<Value, Stop> {
    let Of {
        account,
        connection,
    } = of.clone();
    let row = within(db, async move |handler| {
        let rows = handler.rows(STATUS, &[&connection, &account]).await?;
        Ok(Ok(rows.first().map(node_row).transpose()?))
    });
    match row.await? {
        None => Ok(Value::Null),
        Some(row) => {
            told(row).ok_or_else(|| Stop::Failed(Failed("an order's time cannot be read".into())))
        }
    }
}

/// The row as its seller is told it. None for a time nobody can write.
fn told(mut row: Map<String, Value>) -> Option<Value> {
    let mut take = |name: &str| row.get_mut(name).map_or(Value::Null, Value::take);
    let mut orders = match take("orders") {
        Value::Array(orders) => orders,
        _ => Vec::new(),
    };
    for order in &mut orders {
        let sold = order.get_mut("soldAt")?;
        let at = match time::parse(sold.as_str()?) {
            Parsed::Ms(at) => time::iso(at)?,
            _ => return None,
        };
        *sold = at.into();
    }
    Some(json!({
        "access": take("access"),
        "listings": take("listings"),
        "readThrough": take("read_through"),
        "problem": take("problem"),
        "toCheck": { "count": take("to_check"), "orders": orders },
    }))
}

/// What the seller says about one line.
#[derive(Debug, PartialEq)]
struct Said {
    order: String,
    line: String,
    /// They saw to it. Otherwise it is to be recorded like any other sale.
    is_handled: bool,
}

/// `parseAnswer`
fn said(sent: &Value) -> Option<Said> {
    let [order, line, outcome] = closed(sent, ["orderId", "lineItemId", "outcome"])?;
    let name = |value: &Value| {
        let value = value.as_str()?;
        (value.encode_utf16().count() <= 128).then(|| value.to_owned())
    };
    Some(Said {
        order: name(order)?,
        line: name(line)?,
        is_handled: match outcome.as_str()? {
            "handled" => true,
            "record" => false,
            _ => return None,
        },
    })
}

/// `POST /connections/{id}/orders/checked`
pub async fn checked(of: &Sellers, which: Of, sent: &Value) -> Result<Value, Stop> {
    let said = said(sent).ok_or(INVALID)?;
    let whose = which.clone();
    within(&of.channels, async move |handler| {
        answer(handler, &whose, &said).await?;
        Ok(Ok(()))
    })
    .await?;
    let sales = status(&of.channels, &which).await?;
    Ok(json!({ "authorizationAvailable": of.is_enabled(), "sales": sales }))
}

/// `answerEbayOrderLine`
async fn answer(handler: &Handler<'_>, of: &Of, said: &Said) -> Result<(), Error> {
    let Of {
        account,
        connection,
    } = of;
    let now = now();
    handler.rows(LOCK, &[connection, account]).await?;
    let change = if said.is_handled { HANDLED } else { RECORDED };
    let lines = handler
        .rows(change, &[connection, account, &said.order, &said.line])
        .await?;
    if lines.is_empty() {
        return Ok(());
    }
    if said.is_handled {
        handler
            .rows(SOON, &[connection, &said.order, &said.line])
            .await?;
    } else {
        handler.rows(DUE, &[connection]).await?;
    }
    let scope = Scope {
        account,
        connection,
        now,
    };
    reconcile_attention(handler, &scope, &said.order).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_is_about_one_line() {
        let long = "é".repeat(128);
        let good = json!({ "orderId": long, "lineItemId": "", "outcome": "handled" });
        assert_eq!(
            said(&good),
            Some(Said {
                order: long.clone(),
                line: String::new(),
                is_handled: true
            })
        );
        for (member, value) in [
            ("orderId", json!(format!("{long}a"))),
            // Each counts as two.
            ("orderId", json!("🂡".repeat(65))),
            ("orderId", json!(1)),
            ("lineItemId", Value::Null),
            ("outcome", json!("recorded")),
            ("outcome", json!(["record"])),
            ("more", json!(1)),
        ] {
            let mut sent = good.clone();
            sent[member] = value;
            assert_eq!(said(&sent), None, "{sent}");
        }
    }

    #[test]
    fn a_sale_is_told_with_its_time() {
        let row = |at: &str| {
            let row = json!({
                "access": true, "listings": 2, "read_through": "2027-01-01T00:00:00.000Z", "problem": null, "to_check": 1,
                "orders": [{ "title": null, "soldAt": at, "detail": "refunded" }],
            });
            row.as_object().cloned().unwrap()
        };
        assert_eq!(
            told(row("2026-12-31T10:00:00.123456+00:00"))
                .unwrap()
                .to_string(),
            r#"{"access":true,"listings":2,"readThrough":"2027-01-01T00:00:00.000Z","problem":null,"toCheck":{"count":1,"orders":[{"title":null,"soldAt":"2026-12-31T10:00:00.123Z","detail":"refunded"}]}}"#
        );
        assert_eq!(told(row("infinity")), None);
        let mut none = row("");
        none["orders"] = Value::Null;
        assert_eq!(told(none).unwrap()["toCheck"]["orders"], json!([]));
    }
}
