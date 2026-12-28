//! Keeping which orders eBay still waits for, and handing Fulfillment those that can be
//! prepared here (`read-model/shipping.ts`).
use super::{
    column, date,
    reads::{Job, hold, state},
    status,
};
use crate::{
    money,
    orders::REFUNDED,
    shipping::{Open, Readiness, Sale, Status, readiness},
};
use chase_sets_channels_ebay::PROVIDER;
use chase_sets_channels_observation_retry_runner::postgres::{ACCEPTED, STATUS_CHANGED, publish};
use chase_sets_inventory_channel_sale_recorder::postgres::Stop;
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler},
    time as clock,
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(crate) const KNOWN: &str = "SELECT order_reference,status,accepted_at IS NOT NULL AS accepted,provider_order_status->>'value' AS readiness
         FROM channel_fulfillment_orders WHERE connection_id=$1 AND order_reference=ANY($2::text[])
         UNION SELECT order_reference,status,accepted_at IS NOT NULL,provider_order_status->>'value'
         FROM channel_fulfillment_orders WHERE connection_id=$1 AND provider_order_status->>'surface'='ebay' AND provider_order_status->>'value'<>'closed'";
pub(crate) const SOLD: &str = r#"SELECT line.order_id AS "orderId",line.line_item_id AS "lineItemId",line.state,line.detail,line.quantity,
       line.cancelled,line.checked_at IS NOT NULL AS checked,line.committed_sale AS sale,item.product_id AS "productId",
       listing.catalog_item_id AS "catalogItemId",listing.item_title AS title
     FROM channels_ebay_order_lines line
     LEFT JOIN channel_fulfillment_item_facts item ON item.item_id=line.committed_sale->>'inventoryItemId'
       AND item.account_id=line.account_id
     LEFT JOIN LATERAL (SELECT catalog_item_id,item_title FROM channels_listing_publication_facts facts
       WHERE facts.inventory_item_id=line.committed_sale->>'inventoryItemId' AND facts.account_id=line.account_id
         AND facts.item_title IS NOT NULL ORDER BY facts.listing_id LIMIT 1) listing ON true
     WHERE line.connection_id=$1 AND line.order_id=ANY($2::text[])"#;
pub(crate) const KEEP: &str = "INSERT INTO channel_fulfillment_orders
       (connection_id,order_reference,account_id,status,last_sequence,accepted_at,provider_order_status)
       VALUES($1,$2,$3,$4,0,$5,$6::text::jsonb) ON CONFLICT(connection_id,order_reference) DO UPDATE
       SET status=$4,accepted_at=coalesce(channel_fulfillment_orders.accepted_at,$5),provider_order_status=$6::text::jsonb,
         revision=channel_fulfillment_orders.revision+1";
/// The members of a recorded sale that Fulfillment is told.
const PLACE: [&str; 3] = ["saleKey", "inventoryItemId", "storageLocationId"];

/// An order as it is kept here.
struct Known {
    status: Status,
    accepted: bool,
    readiness: Option<String>,
}

/// One line that sold managed stock, with what Inventory recorded and what is known of the
/// stock.
struct Sold {
    line: Sale,
    kept: Option<Value>,
    product: Option<String>,
    catalog: Option<String>,
    title: Option<String>,
}

/// Applies the list of orders eBay still waits for. Orders that can be prepared here are
/// handed to Fulfillment once, and an order that left the list is shipped, cancelled or
/// refunded (`saveEbayOpenOrders`).
pub(super) async fn save(
    handler: &mut Handler<'_>,
    job: &Job,
    orders: &[Open],
) -> Result<(), Stop> {
    hold(handler, job).await?;
    let connection = &job.connection;
    let open: HashMap<&str, &Open> = orders.iter().map(|o| (o.order.as_str(), o)).collect();
    let known = known(handler, connection, &open).await?;
    let named: HashSet<&str> = open
        .keys()
        .copied()
        .chain(known.keys().map(String::as_str))
        .collect();
    let mut named: Vec<String> = named.into_iter().map(str::to_owned).collect();
    if named.is_empty() {
        return Ok(());
    }
    js::sort(&mut named);
    let sold = sold(handler, connection, &named).await?;
    for id in &named {
        let (order, prior) = (open.get(id.as_str()).copied(), known.get(id));
        let lines = sold.get(id).map(Vec::as_slice).unwrap_or_default();
        // Nothing in it was sold from stock managed here.
        if lines.is_empty() && prior.is_none() {
            continue;
        }
        let status = match (prior, order) {
            (Some(prior), _) if prior.status != Status::Active => prior.status,
            (_, Some(order)) => order.status,
            _ => ended(lines),
        };
        let mut standing = match order {
            Some(order) if status == Status::Active => {
                let sales: Vec<_> = lines.iter().map(|sold| sold.line.clone()).collect();
                readiness(order, &sales)
            }
            _ => Readiness::Closed,
        };
        let accepted = prior.is_some_and(|prior| prior.accepted);
        let mut accept = None;
        if standing == Readiness::Ready && !accepted {
            if let Some(order) = order {
                accept = acceptance(job, order, lines)?;
            }
            // The item's name or product has not arrived from Marketplace or Inventory yet.
            if accept.is_none() {
                standing = Readiness::Waiting;
            }
        }
        let same = |prior: &Known| {
            prior.readiness.as_deref() == Some(standing.as_str()) && prior.status == status
        };
        if accept.is_none() && prior.is_some_and(same) {
            continue;
        }
        let at = accept.is_some().then(|| date(job.now)).transpose()?;
        let surface = json!({ "surface": PROVIDER, "value": standing.as_str() }).to_string();
        handler
            .run(
                KEEP,
                &[
                    connection,
                    id,
                    &job.account,
                    &status.as_str(),
                    &at,
                    &surface,
                ],
            )
            .await?;
        let scope = job.scope()?;
        if let Some(says) = accept {
            publish(handler, &scope, PROVIDER, id, ACCEPTED, says).await?;
        } else if prior.is_some_and(|prior| prior.accepted && prior.status != status) {
            let says = json!({ "status": status.as_str() });
            publish(handler, &scope, PROVIDER, id, STATUS_CHANGED, says).await?;
        }
    }
    Ok(())
}

/// How an order that left eBay's list ended, by its sales. It shipped unless they say
/// otherwise (`endedAs`).
fn ended(lines: &[Sold]) -> Status {
    let refunded = |sold: &Sold| sold.line.detail.as_deref() == Some(REFUNDED);
    if lines.iter().any(|sold| sold.line.cancelled) {
        Status::Cancelled
    } else if !lines.is_empty() && lines.iter().all(refunded) {
        Status::Refunded
    } else {
        Status::Active
    }
}

/// The orders kept here that eBay lists, or listed and has not closed.
async fn known(
    handler: &Handler<'_>,
    connection: &str,
    open: &HashMap<&str, &Open>,
) -> Result<HashMap<String, Known>, Error> {
    let listed: Vec<_> = open.keys().collect();
    let rows = handler.rows(KNOWN, &[&connection, &listed]).await?;
    let order = |row| {
        let known = Known {
            status: status(column(row, 1)?)?,
            accepted: column(row, 2)?,
            readiness: column(row, 3)?,
        };
        Ok((column(row, 0)?, known))
    };
    rows.iter().map(order).collect()
}

async fn sold(
    handler: &Handler<'_>,
    connection: &str,
    orders: &[String],
) -> Result<HashMap<String, Vec<Sold>>, Error> {
    let mut sold: HashMap<_, Vec<_>> = HashMap::new();
    for row in &handler.rows(SOLD, &[&connection, &orders]).await? {
        let kept = column::<Option<Value>>(row, 7)?.filter(|kept| !kept.is_null());
        let line = Sale {
            item: column(row, 1)?,
            state: state(row, 2)?,
            detail: column(row, 3)?,
            quantity: column(row, 4)?,
            cancelled: column(row, 5)?,
            checked: column(row, 6)?,
            committed: kept.is_some(),
        };
        sold.entry(column(row, 0)?).or_default().push(Sold {
            line,
            kept,
            product: column(row, 8)?,
            catalog: column(row, 9)?,
            title: column(row, 10)?,
        });
    }
    Ok(sold)
}

/// What Fulfillment is told of an order it is to prepare, or None while something about one
/// of its lines is not known yet.
fn acceptance(job: &Job, order: &Open, sold: &[Sold]) -> Result<Option<Value>, Error> {
    let some = |text: &Option<String>| text.clone().filter(|text| !text.is_empty());
    let mut lines = Vec::with_capacity(order.lines.len());
    let mut product: i64 = 0;
    for line in &order.lines {
        let Some(found) = sold.iter().find(|sold| sold.line.item == line.item) else {
            return Ok(None);
        };
        let (Some(kept), Some(id), Some(catalog), Some(title), Some(quantity), Some(price)) = (
            &found.kept,
            some(&found.product),
            some(&found.catalog),
            some(&found.title),
            line.quantity,
            some(&line.unit_price),
        ) else {
            return Ok(None);
        };
        let cents = money::cents(&price).ok_or(Error::State)?;
        product = cents
            .checked_mul(quantity.into())
            .and_then(|cents| product.checked_add(cents))
            .filter(|cents| *cents <= money::MOST)
            .ok_or(Error::State)?;
        let mut says = json!({
            "catalogItemId": catalog,
            "productId": id,
            "itemTitle": title,
            "quantity": quantity,
            "unitPriceAmount": price,
        });
        // One the stored sale does not have stays out of the JSON.
        for name in PLACE {
            if let Some(kept) = kept.get(name) {
                says[name] = kept.clone();
            }
        }
        lines.push(says);
    }
    Ok(Some(json!({
        "status": Status::Active.as_str(),
        "orderedAt": clock::iso(order.ordered_at).ok_or(Error::State)?,
        "acceptedAt": clock::iso(job.now).ok_or(Error::State)?,
        "shippingOption": order.shipping,
        // eBay keeps the buyer's address. It is read there each time a label or slip is made.
        "shipTo": null,
        "label": order.label,
        "lines": lines,
        "productAmount": money::amount(product),
        "shippingAmount": order.shipping_amount,
        "currencyCode": "USD",
    })))
}
