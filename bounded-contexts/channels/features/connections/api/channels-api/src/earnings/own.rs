//! What a seller was paid for on Chase Sets itself: the platform API's `chase-sets-sales.ts` over the
//! read models of Ordering, Settlement and Inventory.

use super::{Books, Sold, Taken, cents};
use crate::{Row, column, count, millis, text};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use std::collections::HashMap;

/// Ordering's `readPaidSales`
pub const PAID: &str = "SELECT page.order_id, COALESCE(NULLIF(page.display_reference, ''), page.order_id) AS order_number,
            page.ready_for_fulfillment_at AS paid_at, sold.quantity,
            (100 * (page.seller_payout_amount + page.marketplace_sales_fee_amount
              + page.protection_allowance_amount))::int AS gross,
            (100 * (page.marketplace_sales_fee_amount + page.protection_allowance_amount))::int AS fees
       FROM ordering_order_pages page
       CROSS JOIN LATERAL (SELECT COALESCE(sum(line.quantity), 0)::int AS quantity
         FROM ordering_order_line_pages line WHERE line.order_id = page.order_id) sold
      WHERE page.seller_account_id = $1 AND page.status = 'ready-for-fulfillment'
        AND page.ready_for_fulfillment_at >= now() - make_interval(days => $2::int)
      ORDER BY page.ready_for_fulfillment_at DESC, page.order_id
      LIMIT $3";

/// Settlement's `readSaleCharges`
pub const REFUNDS: &str = "SELECT order_id, (100 * sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END))::int AS cents
         FROM settlement_ledger_entry_pages
        WHERE account_id = $1 AND order_id = ANY($2::text[]) AND kind IN ('refund', 'adjustment')
        GROUP BY order_id";

pub const POSTAGE: &str = "SELECT order_id, CASE WHEN bool_and(settled) THEN sum(cents)::int END AS cents
         FROM (SELECT source.order_id, source.shipment_id,
                      bool_and(label.outcome = 'debit-posted') AND bool_or(label.refund_ledger_entry_id IS NULL)
                        AND count(*) FILTER (
                          WHERE label.refund_ledger_entry_id IS NULL AND label.refund_status IS NULL) <= 1 AS settled,
                      sum(label.postage_amount_cents) FILTER (WHERE label.refund_ledger_entry_id IS NULL) AS cents
                 FROM settlement_order_fulfillment_sources source
                 JOIN settlement_marketplace_label_postage label USING (shipment_id)
                WHERE source.seller_account_id = $1 AND source.order_id = ANY($2::text[])
                GROUP BY source.order_id, source.shipment_id) shipment
        GROUP BY order_id";

/// Inventory's `readShippedOrderStock`
pub const SHIPPED: &str = "SELECT held.source_ref->>'orderId' AS order_id, held.item_id, taken.event_id,
            -(taken.payload->>'quantityDelta')::int AS quantity
       FROM inventory_holds held
       JOIN event_store_events consumed
         ON consumed.stream_id = 'inventory.hold-' || held.hold_id AND consumed.event_type = 'inventory.hold.consumed'
       JOIN event_store_events taken
         ON taken.stream_id = consumed.metadata->'inventoryConsumptionPair'->>'pairedStreamId'
        AND taken.stream_version = (consumed.metadata->'inventoryConsumptionPair'->>'pairedStreamVersion')::bigint
      WHERE held.account_id = $1 AND held.status = 'consumed' AND held.source_ref->>'orderId' = ANY($2::text[])
      ORDER BY order_id, held.item_id, taken.stream_version";

/// `createChaseSetsSalesReader`
pub async fn paid(books: &Books, account: &str, days: i64, most: i64) -> Result<Vec<Sold>, Failed> {
    let whose = Bind::Text(account);
    let binds = [whose, Bind::Whole(days), Bind::Whole(most)];
    let orders = rows::all(&books.ordering, PAID, &binds).await?;
    if orders.is_empty() {
        return Ok(Vec::new());
    }
    let ids = orders.iter().map(|order| text(order, "order_id"));
    let ids: Vec<&str> = ids.collect::<Result<_, _>>()?;
    let of = [whose, Bind::Texts(&ids)];
    let refunds = rows::all(&books.settlement, REFUNDS, &of).await?;
    let postage = rows::all(&books.settlement, POSTAGE, &of).await?;
    let stock = rows::all(&books.inventory, SHIPPED, &of).await?;
    sales(&orders, &refunds, &postage, &stock)
}

fn by_order(charges: &[Row]) -> Result<HashMap<&str, Option<f64>>, Failed> {
    let charges = charges.iter();
    charges
        .map(|row| Ok((text(row, "order_id")?, cents(row.get("cents"))?)))
        .collect()
}

pub fn sales(
    orders: &[Row],
    refunds: &[Row],
    postage: &[Row],
    stock: &[Row],
) -> Result<Vec<Sold>, Failed> {
    let (refunds, postage) = (by_order(refunds)?, by_order(postage)?);
    let mut reduced: HashMap<&str, Vec<&Row>> = HashMap::new();
    for row in stock {
        reduced.entry(text(row, "order_id")?).or_default().push(row);
    }
    let sale = |order: &Row| {
        let id = text(order, "order_id")?;
        let quantity = count(order, "quantity")?;
        let mut units = 0;
        let mut lines = Vec::new();
        for row in reduced.get(id).into_iter().flatten() {
            units += count(row, "quantity")?;
            lines.push(Some(Taken {
                item: text(row, "item_id")?.to_owned(),
                event: text(row, "event_id")?.to_owned(),
                is_complete: true,
            }));
        }
        // Stock is taken when the order ships. Until all of it is, the cost is not known.
        if units != quantity {
            lines.push(None);
        }
        let paid_at = text(order, "paid_at")?;
        Ok(Sold {
            channel: "chase-sets",
            number: text(order, "order_number")?.to_owned(),
            sold_at: paid_at.to_owned(),
            at: millis(paid_at)?,
            quantity,
            gross: cents(Some(column(order, "gross")?))?,
            fees: cents(Some(column(order, "fees")?))?,
            refund: Some(refunds.get(id).copied().flatten().unwrap_or(0.0)),
            lines,
            is_shipped: false,
            postage: Some(postage.get(id).copied().flatten()),
        })
    };
    orders.iter().map(sale).collect()
}
