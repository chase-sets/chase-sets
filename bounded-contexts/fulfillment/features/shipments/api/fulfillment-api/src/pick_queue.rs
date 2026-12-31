//! The channel orders that are ready to pick, page by page, and those that wait for something:
//! `pick-queue.ts`.

use crate::{
    Row,
    channel_labels::Labels,
    pick_list::{record_id, unconfirmed},
    pick_sources::{self, Product, Sources, details, held, maybe, request, safe, sales},
    recovery::hex,
    text,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::collections::{HashMap, HashSet};

/// The records of the ready orders, each with the pick list its order was last saved in.
const SUMMARIES: &str = "\
SELECT
  authority.channel_fulfillment_record_id AS id,
  authority.pick_summary AS summary,
  coalesce(authority.pick_summary ? 'repairFailedAt', false) AS failed,
  coalesce(
    (authority.pick_summary->>'repairFailedAt')::timestamptz <= statement_timestamp() - interval '15 minutes',
    false
  ) AS is_due,
  progress.payload->>'batch' AS batch,
  (progress.payload->>'size')::int AS size,
  progress.global_position::text AS position
FROM fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
LEFT JOIN event_store_streams AS pick
  ON pick.stream_id = 'fulfillment.channel-pick-session-' || authority.channel_fulfillment_record_id
LEFT JOIN event_store_events AS progress
  ON progress.stream_id = pick.stream_id
  AND progress.stream_version = pick.current_version
  AND progress.for_account_id = $1
  AND progress.tenant_id = $3
  AND progress.event_type IN (
    'fulfillment.channel-pick-session.counted',
    'fulfillment.channel-pick-session.joined'
  )
WHERE authority.seller_account_id = $1
  AND authority.status = 'resolved'
  AND authority.tenant_id IS NOT NULL
  AND authority.channel_fulfillment_record_id = ANY($2)
  AND NOT EXISTS (
    SELECT 1 FROM event_store_events AS event
    WHERE event.stream_id = 'fulfillment.channel-fulfillment-record-' || authority.channel_fulfillment_record_id
      AND event.event_type NOT IN (
        'fulfillment.channel-fulfillment-record.created',
        'fulfillment.channel-fulfillment-record.snapshot-part',
        'fulfillment.channel-fulfillment-record.label-attached'
      )
  )
ORDER BY authority.resolved_at, authority.channel_fulfillment_record_id";

/// `unknownSizes`: the lines without a measure, of the records that have no other fault.
const UNMEASURED: &str = r#"SELECT
  created.payload->>'channelFulfillmentRecordId' AS id,
  created.payload->'packagePlan'->'missingProductIds' AS missing
FROM unnest($1) AS selected(id)
JOIN event_store_events AS created
  ON created.stream_id = 'fulfillment.channel-fulfillment-record-' || selected.id
  AND created.event_type = 'fulfillment.channel-fulfillment-record.created'
WHERE created.payload->'exceptions' = '["missing-product-measures"]'::jsonb"#;

/// How many orders and how many blocked ones are told at once.
const PAGE: usize = 50;
/// How many saved lists are told.
const RESUMED: usize = 10;

const REBUILD: &str = "We couldn't prepare this order for picking.";
const SUPPORT: &str = "Contact support about this order.";
const PACKAGE: &str = "This order does not have a complete package plan.";
const PACKAGE_NEXT: &str = "Review the order's shipping details.";
const UNSIZED: &str = "An item in this order isn't linked to your stock, so its size is unknown.";
const UNSIZED_NEXT: &str = "Pack and ship this order on TCGplayer.";
const VARIANT: &str = "The exact card version could not be confirmed.";
const VARIANT_NEXT: &str = "Check the item match in Inventory.";
const CANCELS: &str = "The buyer asked to cancel this order.";
const CANCELS_NEXT: &str = "Answer the request on eBay.";
const CHECK: &str = "This order's sale needs your review.";
const CHECK_NEXT: &str = "Open your eBay connection to review it.";
const ON_EBAY: &str = "This order can't be prepared here.";
const ON_EBAY_NEXT: &str = "Finish it on eBay.";
/// Each word of a queue, which `pick-queue.ts` takes from the translations.
#[cfg(test)]
pub const WORDS: [(&str, &str); 14] = [
    ("rebuild", REBUILD),
    ("support", SUPPORT),
    ("package", PACKAGE),
    ("packageAction", PACKAGE_NEXT),
    ("unlinkedSize", UNSIZED),
    ("unlinkedSizeAction", UNSIZED_NEXT),
    ("variant", VARIANT),
    ("variantAction", VARIANT_NEXT),
    ("cancelRequested", CANCELS),
    ("cancelRequestedAction", CANCELS_NEXT),
    ("checkSale", CHECK),
    ("checkSaleAction", CHECK_NEXT),
    ("onEbay", ON_EBAY),
    ("onEbayAction", ON_EBAY_NEXT),
];

/// Who asks: the seller, with the tenant and the session they signed in to.
pub struct Asks<'a> {
    pub seller: &'a str,
    pub tenant: &'a str,
    pub session: &'a str,
}

/// What became of a request for the queue.
#[derive(Debug, PartialEq)]
pub enum Queue {
    Ready(Value),
    /// The page asked for is after an order that is not ready any more.
    Stale,
    /// The summary of an order has to be made, or tried again, which only the TypeScript does.
    Unprepared,
}

/// Where a page begins: after an order, whose id is told only as its digest, signed for this seller and
/// session.
struct Cursors<'a> {
    seller: &'a str,
    session: &'a str,
}

impl Cursors<'_> {
    fn sign(&self, boundary: &str) -> String {
        let signed = json!([self.seller, null, boundary]).to_string();
        let mut mac =
            Hmac::<Sha256>::new_from_slice(self.session.as_bytes()).expect("a key of any length");
        mac.update(signed.as_bytes());
        let bytes = mac.finalize().into_bytes();
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn is_valid(&self, cursor: &str) -> bool {
        let parts = is_cursor(cursor).then(|| cursor.split_at(64));
        parts.is_some_and(|(boundary, signature)| signature == self.sign(boundary))
    }

    fn after(&self, record: &str) -> String {
        let boundary = hex(record);
        let signature = self.sign(&boundary);
        boundary + &signature
    }
}

pub fn is_cursor(text: &str) -> bool {
    text.len() == 128 && is_hex(text)
}

/// Whether a text is all hexadecimal digits, as a digest is written.
pub fn is_hex(text: &str) -> bool {
    text.bytes()
        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// The first orders that cannot be picked, and how many there are.
#[derive(Default)]
struct Blocked {
    count: usize,
    told: Vec<Value>,
}

impl Blocked {
    fn add(&mut self, order: &Value, why: (&str, &str), needs_support: bool) {
        self.count += 1;
        if self.told.len() < PAGE {
            let mut told = json!({ "externalOrderReference": order });
            if needs_support {
                told["contactSupport"] = true.into();
            }
            told["reason"] = why.0.into();
            told["nextAction"] = why.1.into();
            self.told.push(told);
        }
    }
}

/// `heldText`
fn waits_for(reason: &str) -> Option<(&'static str, &'static str)> {
    match reason {
        "cancel-requested" => Some((CANCELS, CANCELS_NEXT)),
        "check-sale" => Some((CHECK, CHECK_NEXT)),
        "on-ebay" => Some((ON_EBAY, ON_EBAY_NEXT)),
        _ => None,
    }
}

/// A saved list with those of its orders that are still ready.
struct Saved {
    batch: String,
    size: usize,
    position: i64,
    records: Vec<Value>,
    orders: Vec<Value>,
}

/// What a line of an order is picked by.
enum Picked {
    /// Its sale is not to be shipped, or not proven.
    Unsold,
    /// By what its listing says.
    Unlinked,
    Product(Product),
}

fn lines(summary: &Value) -> Result<&[Value], Failed> {
    let lines = summary["lines"].as_array().map(Vec::as_slice);
    lines.ok_or_else(unread)
}

/// The orders without a package only because an item that is not linked has no known size.
async fn unsized_ones(db: &Pool, rows: &[&Row]) -> Result<HashSet<String>, Failed> {
    let mut unlinked = HashMap::new();
    for row in rows {
        let summary = &row["summary"];
        let lines = lines(summary)?.iter();
        let lines = lines.filter(|line| line["productId"].is_null());
        let lines: HashSet<&Value> = lines
            .map(|line| &line["saleKey"]["orderLineIdentity"])
            .collect();
        if summary["packageId"].is_null() && !lines.is_empty() {
            unlinked.insert(text(row, "id")?, lines);
        }
    }
    if unlinked.is_empty() {
        return Ok(HashSet::new());
    }
    let ids: Vec<&str> = unlinked.keys().copied().collect();
    let found = all(db, UNMEASURED, &[Bind::Texts(&ids)]).await?;
    let mut only = HashSet::new();
    for row in &found {
        let id = text(row, "id")?;
        let missing = crate::list(row, "missing")?;
        let own = unlinked.get(id);
        if missing
            .iter()
            .all(|line| own.is_some_and(|own| own.contains(line)))
        {
            only.insert(id.to_owned());
        }
    }
    Ok(only)
}

/// `readyQueue`. With the seller's `labels`, those orders are left out that have a label, or one that is
/// being bought.
pub async fn read(
    db: &Pool,
    sources: &Sources,
    asks: &Asks<'_>,
    cursor: Option<&str>,
    labels: Option<&Labels<'_>>,
) -> Result<Queue, Failed> {
    let Asks {
        seller,
        tenant,
        session,
    } = *asks;
    let cursors = Cursors { seller, session };
    if cursor.is_some_and(|cursor| !cursors.is_valid(cursor)) {
        return Ok(Queue::Stale);
    }
    let ready = pick_sources::ready(&sources.channels, seller).await?;
    let ready: HashMap<String, String> = ready
        .into_iter()
        .map(|of| (record_id(&of.connection, &of.provider, &of.order), of.order))
        .collect();
    let ids: Vec<&str> = ready.keys().map(String::as_str).collect();
    let found = if ids.is_empty() {
        Vec::new()
    } else {
        let binds = [Bind::Text(seller), Bind::Texts(&ids), Bind::Text(tenant)];
        all(db, SUMMARIES, &binds).await?
    };
    let is = |row: &Row, column: &str| row.get(column) == Some(&Value::Bool(true));
    let is_missing = |row: &Row| row.get("summary").is_none_or(Value::is_null);
    if found.iter().any(|row| is_missing(row) || is(row, "is_due")) {
        return Ok(Queue::Unprepared);
    }
    let (pending, rows): (Vec<&Row>, Vec<&Row>) = found.iter().partition(|row| is(row, "failed"));
    let skipped = match labels {
        Some(labels) => {
            let ids: Result<Vec<&str>, Failed> = rows.iter().map(|row| text(row, "id")).collect();
            labels.holding(&ids?).await?
        }
        None => HashMap::new(),
    };
    let mut requests = Vec::new();
    for row in &rows {
        let summary = &row["summary"];
        requests.extend(lines(summary)?.iter().map(|line| request(summary, line)));
    }
    let mut sold = sales(&sources.channels, seller, requests)
        .await?
        .into_iter();
    let mut products = HashSet::new();
    let mut picked = Vec::with_capacity(rows.len());
    for row in &rows {
        let summary = &row["summary"];
        let provider = summary["providerKey"].as_str().unwrap_or_default();
        let of = |line: &Value| {
            let Some(sale) = sold.next().flatten() else {
                return Picked::Unsold;
            };
            let linked = line["catalogItemId"]
                .as_str()
                .zip(line["productId"].as_str());
            linked.map_or(Picked::Unlinked, |(item, id)| {
                Picked::Product(Product {
                    provider: provider.to_owned(),
                    sku: sale.sku,
                    item: item.to_owned(),
                    id: id.to_owned(),
                })
            })
        };
        let of: Vec<Picked> = lines(summary)?.iter().map(of).collect();
        products.extend(of.iter().filter_map(|picked| match picked {
            Picked::Product(product) => Some(product.clone()),
            _ => None,
        }));
        picked.push(of);
    }
    let known = details(sources, seller, &products).await?;
    let unsized_ones = unsized_ones(db, &rows).await?;
    let mut blocked = Blocked::default();
    for (order, reason) in held(&sources.channels, seller).await? {
        let why = waits_for(&reason).ok_or_else(unread)?;
        blocked.add(&order.into(), why, false);
    }
    for row in pending {
        if let Some(order) = ready.get(text(row, "id")?) {
            blocked.add(&order.as_str().into(), (REBUILD, SUPPORT), true);
        }
    }
    let (mut orders, mut units) = (0, 0_i64);
    // Those of them that nothing has to be put right for first.
    let (mut ready_orders, mut ready_units) = (0, 0_i64);
    let mut items: Vec<Value> = Vec::new();
    let mut saved: Vec<Saved> = Vec::new();
    let mut is_after = cursor.is_none();
    let mut next = None;
    for (row, picked) in rows.iter().zip(&picked) {
        let summary = &row["summary"];
        let id = text(row, "id")?;
        if skipped.contains_key(id) {
            // A page that began after an order that is left out since still begins there.
            is_after = is_after || cursor == Some(cursors.after(id).as_str());
            continue;
        }
        let (lines, order) = (lines(summary)?, &summary["externalOrderReference"]);
        if lines.is_empty() || picked.iter().any(|one| matches!(one, Picked::Unsold)) {
            continue;
        }
        let Some(package) = summary["packageId"].as_str().filter(|id| !id.is_empty()) else {
            let why = if unsized_ones.contains(id) {
                (UNSIZED, UNSIZED_NEXT)
            } else {
                (PACKAGE, PACKAGE_NEXT)
            };
            blocked.add(order, why, false);
            continue;
        };
        let cards = picked.iter().filter_map(|one| match one {
            Picked::Product(product) => Some(known.get(product)),
            _ => None,
        });
        let Some(cards) = cards.collect::<Option<Vec<_>>>() else {
            blocked.add(order, (VARIANT, VARIANT_NEXT), false);
            continue;
        };
        let doubt = cards.into_iter().find_map(unconfirmed);
        if let Some(why) = doubt {
            blocked.add(order, why, false);
        }
        let mut quantity = 0_i64;
        for line in lines {
            let more = safe(&line["quantity"]).ok_or_else(unread)?;
            quantity = quantity.saturating_add(more);
        }
        let record = summary["recordId"].as_str().ok_or_else(unread)?;
        let size = row
            .get("size")
            .and_then(Value::as_u64)
            .filter(|size| *size > 0);
        let batch = maybe(row, "batch").filter(|batch| !batch.is_empty());
        let position = maybe(row, "position").and_then(|position| position.parse().ok());
        if let Some(((batch, size), position)) = batch.zip(size).zip(position) {
            let at = saved.iter().position(|saved| saved.batch == batch);
            let at = at.unwrap_or_else(|| {
                saved.push(Saved {
                    batch,
                    size: size as usize,
                    position,
                    records: Vec::new(),
                    orders: Vec::new(),
                });
                saved.len() - 1
            });
            let list = &mut saved[at];
            list.position = list.position.max(position);
            list.records.push(record.into());
            list.orders.push(order.clone());
        }
        units = units.saturating_add(quantity);
        orders += 1;
        if doubt.is_none() {
            ready_units = ready_units.saturating_add(quantity);
            ready_orders += 1;
        }
        if !is_after {
            is_after = cursor == Some(cursors.after(record).as_str());
        } else if items.len() < PAGE {
            let mut item = summary.as_object().ok_or_else(unread)?.clone();
            item.shift_remove("lines");
            item.shift_remove("packageId");
            item.insert("quantity".into(), quantity.into());
            item.insert("packageId".into(), package.into());
            item.insert("packageNumber".into(), 1.into());
            items.push(item.into());
        } else if next.is_none() {
            let last = items[PAGE - 1]["recordId"].as_str().ok_or_else(unread)?;
            next = Some(cursors.after(last));
        }
    }
    if !is_after {
        return Ok(Queue::Stale);
    }
    // A list with an order that is not ready any more is not told of.
    saved.retain(|saved| saved.records.len() == saved.size);
    saved.sort_by_key(|saved| std::cmp::Reverse(saved.position));
    let resume = saved.into_iter().take(RESUMED);
    let resume =
        resume.map(|saved| json!({ "recordIds": saved.records, "references": saved.orders }));
    Ok(Queue::Ready(json!({
        "orderCount": orders,
        "blockedCount": blocked.count,
        "quantity": units,
        "readyCount": ready_orders,
        "readyQuantity": ready_units,
        "items": items,
        "blocked": blocked.told,
        "nextCursor": next,
        "resume": resume.collect::<Value>(),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of(case: &HashMap<String, String>) -> Cursors<'_> {
        Cursors {
            seller: &case["seller"],
            session: &case["session"],
        }
    }

    /// The cursors are `cursors(...).token`'s for the same seller, session and record.
    #[test]
    fn a_page_begins_where_its_seller_s_session_was_told() {
        let cases = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/cursor-cases.json");
        let cases: Vec<HashMap<String, String>> =
            serde_json::from_slice(&std::fs::read(cases).unwrap()).unwrap();
        for (at, case) in cases.iter().enumerate() {
            let cursor = of(case).after(&case["record"]);
            assert_eq!(cursor, case["cursor"]);
            for other in &cases {
                let is_same = ["seller", "session"].map(|name| case[name] == other[name]);
                assert_eq!(of(other).is_valid(&cursor), is_same == [true; 2]);
            }
            let moved = hex(&cases[(at + 1) % cases.len()]["record"]) + &cursor[64..];
            assert!(!of(case).is_valid(&moved));
        }
        let cursor = &cases[0]["cursor"];
        for (at, odd) in [
            "",
            &cursor[1..],
            &cursor.to_uppercase(),
            &format!("{cursor}\n"),
        ]
        .into_iter()
        .enumerate()
        {
            assert!(!is_cursor(odd), "{at}");
        }
    }

    #[test]
    fn a_page_of_the_orders_that_cannot_be_picked_counts_them_all() {
        let mut blocked = Blocked::default();
        for at in 0..PAGE + 2 {
            blocked.add(&json!(at), (REBUILD, SUPPORT), at == 0);
        }
        assert_eq!((blocked.count, blocked.told.len()), (PAGE + 2, PAGE));
        assert_eq!(blocked.told[0]["contactSupport"], true);
        assert!(blocked.told[1].get("contactSupport").is_none());
    }
}
