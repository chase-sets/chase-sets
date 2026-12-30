//! What a seller still has to ship, counted for an operator about to close the account:
//! `readUnshippedOrders`, with `listUnshippedChannelOrders` of Channels.

use crate::{Row, recovery::hex, text};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// Every order its channel still shows as not shipped.
const ORDERS: &str = "\
SELECT orders.connection_id, orders.order_reference, connection.provider_key
FROM channel_fulfillment_orders AS orders
JOIN channels_connection_facts AS connection
  ON connection.connection_id = orders.connection_id
  AND connection.account_id = orders.account_id
WHERE orders.account_id = $1
  AND orders.status = 'active'
  AND (
    (orders.accepted_at IS NOT NULL AND orders.provider_order_status IN (
      '{\"surface\":\"list\",\"value\":\"Ready to Ship\"}'::jsonb,
      '{\"surface\":\"detail\",\"value\":\"Ready to Ship\"}'::jsonb,
      '{\"surface\":\"ebay\",\"value\":\"ready\"}'::jsonb
    ))
    OR (orders.provider_order_status->>'surface' = 'ebay'
      AND orders.provider_order_status->>'value' <> 'closed')
  )";

const DISPATCHED: &str = "\
SELECT DISTINCT stream_id
FROM event_store_events
WHERE stream_id = ANY($1)
  AND event_type = 'fulfillment.channel-fulfillment-record.dispatched'";

const SHIPMENTS: &str = "\
SELECT count(*)::int AS shipments
FROM fulfillment_shipment_pages
WHERE seller_account_id = $1
  AND (
    status IN ('awaiting-package', 'packing', 'awaiting-label', 'label-attached')
    OR (status = 'exception' AND dispatched_at IS NULL)
  )";

/// The stream of an order's record: `channelFulfillmentRecordId`.
fn record(connection: &str, provider: &str, order: &str) -> String {
    let key = js::stringify(&json!([connection, provider, order]));
    format!("fulfillment.channel-fulfillment-record-cfr_{}", hex(&key))
}

/// How many orders each channel has, as `[...channels].sort()` orders them.
fn counted<'a>(providers: impl Iterator<Item = &'a str>) -> Value {
    let mut counts: HashMap<&str, u64> = HashMap::new();
    for provider in providers {
        *counts.entry(provider).or_default() += 1;
    }
    let mut counts: Vec<_> = counts.into_iter().collect();
    counts.sort_by_cached_key(|(provider, orders)| {
        let entry = format!("{provider},{orders}");
        entry.encode_utf16().collect::<Vec<_>>()
    });
    let told = counts.into_iter();
    told.map(|(provider, orders)| json!({ "providerKey": provider, "orders": orders }))
        .collect()
}

pub async fn read(db: &Pool, channels: &Pool, account: &str) -> Result<Answer, Failed> {
    let of_account = [Bind::Text(account)];
    let orders = all(channels, ORDERS, &of_account).await?;
    let orders = orders.iter().map(|order| {
        let provider = text(order, "provider_key")?;
        let (connection, order) = (
            text(order, "connection_id")?,
            text(order, "order_reference")?,
        );
        Ok((provider, record(connection, provider, order)))
    });
    let orders = orders.collect::<Result<Vec<_>, Failed>>()?;
    let streams: Vec<&str> = orders.iter().map(|(_, stream)| stream.as_str()).collect();
    let dispatched: Vec<Row> = if streams.is_empty() {
        Vec::new()
    } else {
        all(db, DISPATCHED, &[Bind::Texts(&streams)]).await?
    };
    // A channel can take a while to show an order as shipped.
    let dispatched = dispatched.iter().map(|row| text(row, "stream_id"));
    let dispatched = dispatched.collect::<Result<HashSet<_>, Failed>>()?;
    let waiting = orders
        .iter()
        .filter(|(_, stream)| !dispatched.contains(stream.as_str()));
    let shipments = all(db, SHIPMENTS, &of_account).await?;
    let shipments = shipments.first().and_then(|row| row.get("shipments"));
    Ok(Answer::ok(json!({
        "channels": counted(waiting.map(|(provider, _)| *provider)),
        "shipments": shipments.ok_or_else(unread)?,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channels_are_counted_in_one_order() {
        let told = counted(["tcgplayer", "ebay", "tcgplayer", "ebay-us"].into_iter());
        assert_eq!(
            told,
            json!([
                { "providerKey": "ebay", "orders": 1 },
                { "providerKey": "ebay-us", "orders": 1 },
                { "providerKey": "tcgplayer", "orders": 2 },
            ])
        );
        assert_eq!(counted([].into_iter()), json!([]));
    }

    /// The hash is the one `channelFulfillmentRecordId` gives.
    #[test]
    fn an_order_s_record_is_found_by_the_same_name() {
        assert_eq!(
            record("con_1", "tcgplayer", "A-1 \u{e9}\""),
            "fulfillment.channel-fulfillment-record-cfr_8cc0af8a30db9892d96b25cc89fe6a32cbe5a2e6c8d14dc5ef5a9b8ca84f627c"
        );
    }
}
