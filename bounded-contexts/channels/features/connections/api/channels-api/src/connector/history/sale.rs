//! What an order that was read has sold, and what is to be packed of it: `absorption.ts` and `handover.ts` of the
//! orders. A worker records the sale and makes the package afterwards.

use super::{Detail, MOST_CENTS};
use crate::{
    connector::{
        Refusal,
        ingest::{Inbound, SHIPPING, keep},
        skus::Scope,
    },
    count,
    manual::bind::Said,
    millis, read_on,
};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_desired_state_runner::compose::cents;
use chase_sets_channels_observation_retry_runner::observation::{
    self, canonical, composed_reference, hash, sha256,
};
use chase_sets_channels_tcgplayer_order_runner::{
    absorption::{Absorbed, absorbed, merged},
    record::{HISTORY_PULL, Line, Order, Record},
};
use chase_sets_event_store::Session;
use chase_sets_projection_runner::{js, time};
use serde_json::{Value, json};

/// From when on an order is a sale, and from when on it may be one.
pub const ABSORBS: &str = "SELECT absorb_from,interval_from,snapshot_captured_at,revision::text
       FROM channel_order_absorption WHERE connection_id=$1";
/// What was last made of the same order.
pub const LAST: &str = "SELECT record FROM channel_order_observations
       WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND record->>'kind'='order'
       ORDER BY (pull_id=$4) DESC NULLS LAST,sequence DESC,received_at DESC LIMIT 1";
pub const COUNT: &str = "SELECT count(*)::integer AS ordinal FROM channel_order_observations
       WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND pull_id=$4";
pub const KEEP: &str = "INSERT INTO channel_order_observations
       (provider_event_id,connection_id,account_id,sequence,pull_id,order_reference,record,state,received_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'pending',$8) ON CONFLICT DO NOTHING RETURNING provider_event_id";
/// Whether an order is a sale of the connection's, and what is known of it now.
pub const SOLD: &str = "SELECT revision FROM channel_order_history WHERE account_id=$1 AND order_number=$2 AND EXISTS (
         SELECT 1 FROM channel_order_observations WHERE account_id=$1 AND connection_id=$3 AND order_reference=$2)";

/// `composeAbsorbedOrder`
fn composed(detail: &Detail) -> Result<Value, Failed> {
    let record = json!({
        "version": 1,
        "kind": "order",
        "pullId": HISTORY_PULL,
        "orderNumber": detail.number,
        "soldAt": detail.sold_at,
        "cancelled": detail.status == "cancelled",
        "lines": detail.order["lines"],
    });
    let lines: Vec<_> = merged(&read(&record)?.lines).iter().map(line).collect();
    let mut record = record;
    record["lines"] = lines.into();
    Ok(record)
}

fn line(line: &Line<'_>) -> Value {
    json!({
        "productId": line.product,
        "skuId": line.sku,
        "quantity": line.quantity,
        "unitPriceAmount": line.unit_price,
    })
}

fn read(record: &Value) -> Result<Order<'_>, Failed> {
    match Record::read(record) {
        Some(Record::Order(order)) => Ok(order),
        _ => Err(rows::unread()),
    }
}

/// `absorbedSaleFacts`
fn facts(order: &Order<'_>) -> Result<String, Failed> {
    let sold_at = time::iso(order.sold).ok_or_else(rows::unread)?;
    let lines = merged(&order.lines);
    let mut lines: Vec<_> = lines.iter().map(|of| canonical(&line(of))).collect();
    lines.sort_unstable();
    let sold = canonical(&json!({ "soldAt": sold_at, "lines": lines }));
    Ok(canonical(
        &json!({ "cancelled": order.cancelled, "sold": sold }),
    ))
}

/// `absorbHistoricalOrder`. The order as a sale would have it is told, whatever became of it.
pub async fn absorb(
    db: &mut Session,
    of: Scope<'_>,
    detail: &Detail,
    at: &str,
) -> Result<Value, Refusal> {
    let record = composed(detail)?;
    let absorbs = read_on(db, ABSORBS, &Said::all(&[of.connection.into()])).await?;
    let Some(absorbs) = absorbs.first() else {
        return Ok(record);
    };
    let order = read(&record)?;
    let facts = facts(&order)?;
    let key = [of.account, of.connection, order.number, HISTORY_PULL].map(Said::from);
    let last = read_on(db, LAST, &Said::all(&key)).await?;
    let is_told = match last.first() {
        // What was made of it before stands until something it sold is another.
        Some(last) => self::facts(&read(&last["record"])?)? != facts,
        None => {
            let from = |name: &str| absorbs[name].as_str().map(millis).transpose();
            let of = absorbed(from("absorb_from")?, from("interval_from")?, order.sold);
            !order.cancelled && matches!(of, Absorbed::Sale | Absorbed::Interval)
        }
    };
    if !is_told {
        return Ok(record);
    }
    let before = read_on(db, COUNT, &Said::all(&key)).await?;
    let ordinal = before.first().map_or(Ok(0), |row| count(row, "ordinal"))?;
    let basis = json!([
        "tcgplayer-history-absorption/v1",
        of.connection,
        order.number,
        ordinal,
        facts,
    ]);
    let id = format!("tcgh.v1:{}", sha256(&canonical(&basis)));
    let (ordinal, kept) = (ordinal.to_string(), js::stringify(&record));
    let kept = [
        &id,
        of.connection,
        of.account,
        &ordinal,
        HISTORY_PULL,
        order.number,
        &kept,
        at,
    ]
    .map(Said::from);
    db.execute(KEEP, &Said::all(&kept)).await?;
    Ok(record)
}

/// `statusValues`, in the order of `STATES`.
pub const STATUSES: [&str; 7] = [
    "Canceled",
    "Shipped - In Transit",
    "Shipped - Delivered",
    "Completed - Paid",
    "Processing",
    "Ready to Ship",
    "Unrecognized",
];

/// `handOverOrder`: the whole order while it waits to ship, and only how it stands once that was asked before. One that
/// cannot be packed here holds up no other.
pub async fn hand_over(
    db: &mut Session,
    of: Scope<'_>,
    (detail, record): (&Detail, &Value),
    is_known: bool,
    at: &str,
) -> Result<(), Refusal> {
    let sold = [of.account, &detail.number, of.connection].map(Said::from);
    let sold = read_on(db, SOLD, &Said::all(&sold)).await?;
    let Some(sold) = sold.first() else {
        return Ok(());
    };
    if let Some(whole) = whole(detail, record)?
        && admit(db, of, &detail.number, &whole, at).await?
    {
        return Ok(());
    }
    if is_known {
        let mut status = named(detail);
        status["variant"] = "status-only".into();
        status["revision"] = count(sold, "revision")?.to_string().into();
        admit(db, of, &detail.number, &status, at).await?;
    }
    Ok(())
}

/// What every observation of an order says.
fn named(detail: &Detail) -> Value {
    let status = super::STATES.iter().zip(STATUSES);
    let mut status = status
        .filter(|(state, _)| **state == detail.status)
        .map(|(_, status)| status);
    json!({
        "version": 1,
        "providerKey": "tcgplayer",
        "externalOrderReference": detail.number,
        "providerOrderStatus": { "surface": "detail", "value": status.next_back() },
    })
}

/// The whole of an order that waits to ship. None where TCGplayer does not say what a line sold or where it goes to, and
/// where no amount holds the total.
fn whole(detail: &Detail, record: &Value) -> Result<Option<Value>, Failed> {
    let Some(shipping) = detail
        .shipping
        .as_ref()
        .filter(|_| detail.status == "ready")
    else {
        return Ok(None);
    };
    let (order, mut lines, mut product) = (read(record)?, Vec::new(), 0_i128);
    for sold in &order.lines {
        let (Some(product_id), Some(sku)) = (sold.product, sold.sku) else {
            return Ok(None);
        };
        let price = cents(sold.unit_price).ok_or_else(rows::unread)?;
        product += i128::from(price) * i128::from(sold.quantity);
        let identity = json!(["tcgplayer-order-line/v1", order.number, product_id, sku]);
        let mut line = line(sold);
        line["providerOrderLineIdentity"] = js::stringify(&identity).into();
        lines.push(line);
    }
    if product > i128::from(MOST_CENTS) {
        return Ok(None);
    }
    let amount = |cents: i128| format!("{}.{:02}", cents / 100, cents % 100);
    let mut whole = named(detail);
    for (name, is) in [
        ("variant", json!("full")),
        ("orderedAt", json!(detail.sold_at)),
        (
            "providerShippingType",
            json!({ "surface": "detail", "value": shipping["type"] }),
        ),
        ("shipTo", shipping["shipTo"].clone()),
        ("lines", lines.into()),
        ("productAmount", amount(product).into()),
        ("shippingAmount", amount(detail.shipping_cost.into()).into()),
        (
            "currency",
            json!({ "code": "USD", "provenance": "tcgplayer-constant" }),
        ),
    ] {
        whole[name] = is;
    }
    let is_whole = observation::observation(&whole).map_err(|_| rows::unread())?;
    let is_whole = is_whole.is_some();
    Ok(is_whole.then_some(whole))
}

/// `admitConnectorInbound` of what is to be packed. Whether it is new is told.
async fn admit(
    db: &mut Session,
    of: Scope<'_>,
    number: &str,
    observed: &Value,
    at: &str,
) -> Result<bool, Refusal> {
    let payload = json!({ "version": 1, "records": [observed] });
    let inbound = Inbound {
        kind: SHIPPING,
        reference: &composed_reference(number, &hash(observed)),
        payload: &js::stringify(&payload),
    };
    Ok(keep(db, of.connection, inbound, at).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connector::history::{Told, tests::detail};
    use chase_sets_channels_observation_retry_runner::observation::quoted;

    fn order(change: impl FnOnce(&mut Value)) -> Detail {
        let mut sent = detail();
        change(&mut sent);
        let Some(Told::Detail(detail)) = Told::of(&sent) else {
            panic!("an order: {sent}");
        };
        *detail
    }

    fn line(product: &str, quantity: i64, price: &str) -> Value {
        json!({ "productId": product, "skuId": "70", "quantity": quantity, "unitPriceAmount": price })
    }

    #[test]
    fn what_was_sold_is_told_in_one_way() {
        let of = |detail: &Detail| {
            let record = composed(detail).unwrap();
            let facts = facts(&read(&record).unwrap()).unwrap();
            (record["lines"].clone(), facts)
        };
        let (lines, facts) = of(&order(|_| ()));
        assert_eq!(lines, json!([line("7", 3, "1.50")]));
        let line = r#"{"productId":"7","quantity":3,"skuId":"70","unitPriceAmount":"1.50"}"#;
        let sold = format!(
            r#"{{"lines":[{}],"soldAt":"2026-12-30T15:00:00.500Z"}}"#,
            quoted(line)
        );
        assert_eq!(
            facts,
            format!(r#"{{"cancelled":false,"sold":{}}}"#, quoted(&sold))
        );
        // How it stands and what it cost is no part of it.
        let shipped = order(|sent| {
            sent["order"]["status"] = "shipped".into();
            sent["order"]["soldAt"] = "2026-12-30T15:00:00.500Z".into();
            sent["order"]["refund"] = 9.into();
            sent["shipping"] = Value::Null;
        });
        assert_eq!(of(&shipped).1, facts);
    }

    #[test]
    fn an_order_is_packed_as_it_was_sold() {
        let whole = |change: fn(&mut Value)| {
            let detail = order(change);
            let record = composed(&detail).unwrap();
            super::whole(&detail, &record).unwrap()
        };
        let plain = whole(|_| ()).unwrap();
        assert_eq!(
            plain["lines"][0]["providerOrderLineIdentity"],
            r#"["tcgplayer-order-line/v1","A-1","7","70"]"#
        );
        for (name, is) in [
            ("variant", "full"),
            ("productAmount", "4.50"),
            ("shippingAmount", "1.31"),
            ("orderedAt", "2026-12-30T10:00:00.5-05:00"),
        ] {
            assert_eq!(plain[name], is, "{name}");
        }
        assert_eq!(plain["providerOrderStatus"]["value"], "Ready to Ship");
        let free = whole(|sent| sent["order"]["shipping"] = Value::Null);
        assert_eq!(free.unwrap()["shippingAmount"], "0.00");

        let nothing: [fn(&mut Value); 6] = [
            |sent| sent["shipping"] = Value::Null,
            |sent| {
                sent["order"]["status"] = "shipped".into();
                sent["shipping"] = Value::Null;
            },
            |sent| sent["order"]["lines"] = json!([]),
            |sent| sent["order"]["lines"][0]["skuId"] = Value::Null,
            // One card at two prices is two lines of one name.
            |sent| sent["order"]["lines"] = json!([line("7", 1, "1.00"), line("7", 1, "2.00")]),
            |sent| sent["order"]["lines"] = json!([line("7", 1_000_000, "9999999999.99")]),
        ];
        for (at, change) in nothing.into_iter().enumerate() {
            assert_eq!(whole(change), None, "{at}");
        }
    }

    #[test]
    fn a_status_has_the_words_of_tcgplayer() {
        for (state, status) in [("cancelled", "Canceled"), ("other", "Unrecognized")] {
            let mut detail = order(|_| ());
            detail.status = crate::connector::history::STATES
                .into_iter()
                .find(|known| *known == state)
                .unwrap();
            assert_eq!(named(&detail)["providerOrderStatus"]["value"], status);
        }
    }
}
