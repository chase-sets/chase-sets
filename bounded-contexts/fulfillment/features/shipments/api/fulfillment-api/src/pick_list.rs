//! What a seller picks for the channel orders they chose: `pick-list.ts`, and `select` of
//! `pick-orders.ts` with the stored records behind it.

use crate::{
    Row,
    command_center::compared,
    pick_sources::{Details, Product, Sale, Sources, details, locations, request, safe, sales},
    recovery::{has_gap, hex, payload, said},
    text,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chase_sets_api_mounts::{
    Failed,
    rows::{Bind, all, events, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use icu_collator::{
    Collator, CollatorBorrowed, CollatorPreferences, options::CollatorOptions,
    preferences::CollationNumericOrdering,
};
use icu_locale_core::locale;
use serde_json::{Value, json};
use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

/// `readChannelRecords`: the chosen records that are the seller's, with nothing after their label.
pub const CHOSEN: &str = "\
SELECT channel_fulfillment_record_id AS id, tenant_id
FROM fulfillment_channel_fulfillment_record_tenant_resolutions
WHERE seller_account_id = $1
  AND status = 'resolved'
  AND tenant_id IS NOT NULL
  AND channel_fulfillment_record_id = ANY($2)
  AND NOT EXISTS (
    SELECT 1 FROM event_store_events AS event
    WHERE event.stream_id = 'fulfillment.channel-fulfillment-record-' || channel_fulfillment_record_id
      AND event.event_type NOT IN (
        'fulfillment.channel-fulfillment-record.created',
        'fulfillment.channel-fulfillment-record.snapshot-part',
        'fulfillment.channel-fulfillment-record.label-attached'
      )
  )
ORDER BY resolved_at, channel_fulfillment_record_id";

pub const HISTORIES: &str = "\
SELECT stream_id, stream_version, event_type, tenant_id, for_account_id, payload
FROM event_store_events
WHERE stream_id = ANY($1)
ORDER BY stream_id, stream_version";

/// Of how many orders the events are held at once. A large order has many, and long ones.
pub const HELD_AT_ONCE: usize = 10;

const CREATED: &str = "fulfillment.channel-fulfillment-record.created";
const PART: &str = "fulfillment.channel-fulfillment-record.snapshot-part";
pub const LABELED: &str = "fulfillment.channel-fulfillment-record.label-attached";
pub const DISPATCHED: &str = "fulfillment.channel-fulfillment-record.dispatched";
/// What may have happened to a record that can still be picked.
pub const UNSENT: [&str; 3] = [PART, CREATED, LABELED];
/// What may have happened to one that was, or was not, sent off.
pub const SENT: [&str; 4] = [PART, CREATED, LABELED, DISPATCHED];

const REFUSED: &str = "There was not enough stock when this order was recorded.";
const INVENTORY: &str = "Check the stock for the affected orders.";
const SHORT: &str = "Some units could not be found in this bin.";
const RECOUNT: &str = "Recount this bin and update the missing quantity.";
const UNKNOWN_LANGUAGE: &str = "The language is not confirmed.";
const UNKNOWN_PRINTING: &str = "The printing is not confirmed.";
const UNKNOWN_BOTH: &str = "The printing and language are not confirmed.";
const VERIFY: &str = "Verify the item match in Inventory before packing.";
const START: &str = "Start with the first bin.";
const CONTINUE: &str = "Continue with the next unfinished item.";
const PACK: &str = "Check the package allocations before packing.";
const REVIEW: &str = "Review missing items before packing.";
/// Each word of a list, which `pick-list.ts` takes from the translations.
#[cfg(test)]
pub const WORDS: [(&str, &str); 12] = [
    ("refused", REFUSED),
    ("inventory", INVENTORY),
    ("short", SHORT),
    ("recount", RECOUNT),
    ("unknownLanguage", UNKNOWN_LANGUAGE),
    ("unknownPrinting", UNKNOWN_PRINTING),
    ("unknownBoth", UNKNOWN_BOTH),
    ("verify", VERIFY),
    ("start", START),
    ("continue", CONTINUE),
    ("pack", PACK),
    ("review", REVIEW),
];

/// How a list is sorted within each location: by set and number, or by the card's name.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Sort {
    #[default]
    Set,
    Name,
}

impl Sort {
    pub fn read(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "set" => Some(Self::Set),
            "name" => Some(Self::Name),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Set => "set",
            Self::Name => "name",
        }
    }
}

/// What was picked of a row and what was not found.
#[derive(Clone, Debug, PartialEq)]
pub struct Count {
    pub row: String,
    pub picked: i64,
    pub short: i64,
}

impl Count {
    pub fn read(value: &Value) -> Option<Self> {
        Some(Self {
            row: value.get("rowId")?.as_str()?.to_owned(),
            picked: safe(value.get("pickedQuantity")?)?,
            short: safe(value.get("shortageQuantity")?)?,
        })
    }

    pub fn told(&self) -> Value {
        json!({
            "rowId": self.row,
            "pickedQuantity": self.picked,
            "shortageQuantity": self.short,
        })
    }

    /// The work a row stands for. The rest of its id is what is known of the card.
    fn work(&self) -> &str {
        self.row.get(..WORK).unwrap_or(&self.row)
    }
}

/// How much of a row's id is its work.
const WORK: usize = 32;

/// The counts a list is made with.
#[derive(Clone, Copy, Debug, Default)]
pub struct Counts<'a> {
    pub posted: &'a [Count],
    pub saved: &'a [Count],
    /// Whether they are to be saved.
    pub is_exact: bool,
}

/// Why there is no list.
#[derive(Debug, PartialEq)]
pub enum Stop {
    /// `selection_unavailable`
    Unavailable,
    /// `rows_changed`
    RowsChanged,
    /// `invalid_counts`
    Invalid,
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(why: Failed) -> Self {
        Self::Failed(why)
    }
}

/// A product, or a card known only by what its channel's listing says.
#[derive(Clone, Debug, PartialEq)]
struct Card {
    provider: String,
    sku: String,
    /// The catalog item and the product.
    linked: Option<(String, String)>,
    title: String,
    details: Details,
}

impl Card {
    /// `productKey`
    fn key(&self) -> String {
        let (item, product) = match &self.linked {
            Some((item, product)) => (Some(item), Some(product)),
            None => (None, None),
        };
        js::stringify(&json!([self.provider, self.sku, item, product]))
    }

    fn told(&self) -> Row {
        let details = &self.details;
        // Blank text is no set and no number.
        let known = |text: &Option<String>| text.clone().filter(|text| !text.is_empty());
        let mut told = Row::new();
        let mut put = |name: &str, value: Value| {
            told.insert(name.to_owned(), value);
        };
        put("itemTitle", self.title.as_str().into());
        put("providerKey", self.provider.as_str().into());
        put("sku", self.sku.as_str().into());
        match &self.linked {
            Some((item, product)) => {
                put("catalogItemId", item.as_str().into());
                put("productId", product.as_str().into());
                put("imageUrl", details.image.clone().into());
            }
            None => {
                put("catalogItemId", Value::Null);
                put("productId", Value::Null);
                put("unlinked", true.into());
            }
        }
        put("condition", details.condition.as_str().into());
        put("printing", details.printing.clone().into());
        put("language", details.language.clone().into());
        put("setName", known(&details.set).into());
        put("number", known(&details.number).into());
        told
    }
}

/// `variantBlock`: why a card cannot be told from another printing or language of it, and what to do.
pub fn unconfirmed(details: &Details) -> Option<(&'static str, &'static str)> {
    let why = match (&details.printing, &details.language) {
        (Some(_), Some(_)) => return None,
        (Some(_), None) => UNKNOWN_LANGUAGE,
        (None, Some(_)) => UNKNOWN_PRINTING,
        (None, None) => UNKNOWN_BOTH,
    };
    Some((why, VERIFY))
}

/// A line of an order, at the place it is picked from.
#[derive(Clone, Debug, PartialEq)]
struct Line {
    card: Card,
    location: String,
    code: String,
    bin: String,
    order: String,
    allocation: Value,
    quantity: i64,
    refused: i64,
}

#[derive(Debug, PartialEq)]
pub struct Listed {
    pub count: Count,
    /// Whether the counts are the ones the row begins with.
    pub is_untouched: bool,
    line: Line,
    allocations: Vec<Value>,
    orders: Vec<String>,
    quantity: i64,
    refused: i64,
}

impl Listed {
    fn told(&self) -> Value {
        let Self {
            count,
            line,
            refused,
            ..
        } = self;
        let block = |(reason, next): (&str, &str)| json!({ "reason": reason, "nextAction": next });
        let shortage = if *refused > 0 {
            (REFUSED, INVENTORY)
        } else {
            (SHORT, RECOUNT)
        };
        let shortage = (count.short != 0).then(|| block(shortage));
        let mut told = line.card.told();
        let Value::Object(rest) = json!({
            "storageLocationId": line.location,
            "locationCode": line.code,
            "bin": line.bin,
            "blocker": unconfirmed(&line.card.details).map(block),
            "rowId": count.row,
            "orderReferences": self.orders,
            "allocations": self.allocations,
            "shortage": shortage,
            "quantity": self.quantity,
            "refusedQuantity": refused,
            "pickedQuantity": count.picked,
            "shortageQuantity": count.short,
        }) else {
            unreachable!("an object")
        };
        told.extend(rest);
        told.into()
    }

    fn is_blocked(&self) -> bool {
        unconfirmed(&self.line.card.details).is_some()
    }
}

/// `ChannelPickList`
#[derive(Debug, PartialEq)]
pub struct List {
    pub rows: Vec<Listed>,
    sort: Sort,
    orders: usize,
    quantity: i64,
    picked: i64,
    short: i64,
}

impl List {
    pub fn told(&self) -> Row {
        let blocked = self.rows.iter().filter(|row| row.is_blocked()).count();
        let (status, next) = if blocked > 0 {
            ("blocked", VERIFY)
        } else if self.short != 0 {
            ("short", REVIEW)
        } else if self.picked == self.quantity {
            ("picked", PACK)
        } else if self.picked != 0 {
            ("picking", CONTINUE)
        } else {
            ("ready", START)
        };
        let told = json!({
            "status": status,
            "blockedCount": blocked,
            "nextAction": next,
            "orderCount": self.orders,
            "packageCount": self.orders,
            "rowCount": self.rows.len(),
            "remainingQuantity": self.quantity - self.picked - self.short,
            "quantity": self.quantity,
            "pickedQuantity": self.picked,
            "shortageQuantity": self.short,
            "readyToPack": status == "picked",
            "sort": self.sort.name(),
            "rows": self.rows.iter().map(Listed::told).collect::<Value>(),
        });
        match told {
            Value::Object(told) => told,
            _ => unreachable!("an object"),
        }
    }
}

/// `Intl.Collator("en", { numeric: true })` of the API's Node release.
fn natural(left: &str, right: &str) -> Ordering {
    static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
        let mut english = CollatorPreferences::from(locale!("en"));
        english.numeric_ordering = Some(CollationNumericOrdering::True);
        Collator::try_new(english, CollatorOptions::default())
            .expect("the collation is compiled in")
    });
    COLLATOR.compare(left, right)
}

/// Cards with no known set or number come after those that can be found by it.
fn known(left: &Option<String>, right: &Option<String>) -> Ordering {
    let of = |text: &'_ Option<String>| text.clone().filter(|text| !text.is_empty());
    match (of(left), of(right)) {
        (Some(left), Some(right)) => natural(&left, &right),
        (left, right) => left.is_none().cmp(&right.is_none()),
    }
}

/// One location at a time, and within it as the picker chose.
fn compare(sort: Sort, left: &Listed, right: &Listed) -> Ordering {
    let (one, other) = (&left.line, &right.line);
    let (first, second) = (&one.card, &other.card);
    let name = || natural(&first.title, &second.title);
    let card = || {
        known(&first.details.set, &second.details.set)
            .then_with(|| known(&first.details.number, &second.details.number))
    };
    natural(&one.code, &other.code)
        .then_with(|| natural(&one.bin, &other.bin))
        .then_with(|| natural(&one.location, &other.location))
        .then_with(|| match sort {
            Sort::Name => name().then_with(card),
            Sort::Set => card().then_with(name),
        })
        .then_with(|| natural(&first.sku, &second.sku))
        .then_with(|| compared(&left.count.row, &right.count.row))
}

/// By their work. None where two of them are for the same.
fn by_work(counts: &[Count]) -> Option<HashMap<&str, &Count>> {
    let works: HashMap<&str, &Count> = counts.iter().map(|count| (count.work(), count)).collect();
    (works.len() == counts.len()).then_some(works)
}

/// `consolidatePicks`. Posted counts each name a row of this work and change the saved ones. A saved row
/// whose work is gone drops out. A save (`is_exact`) names each row as it is now, so that a count made
/// before the card was known better never replaces a saved one, while a preview shows such a row afresh.
fn consolidate(orders: &[Vec<Line>], sort: Sort, counts: Counts<'_>) -> Result<List, Stop> {
    let Counts {
        posted,
        saved,
        is_exact,
    } = counts;
    let mut remaining = by_work(posted).ok_or(Stop::Invalid)?;
    let base: HashMap<&str, &Count> = saved.iter().map(|count| (count.work(), count)).collect();
    let mut groups: Vec<(String, Vec<&Line>)> = Vec::new();
    let mut at = HashMap::new();
    for line in orders.iter().flatten() {
        let key = js::stringify(&json!([line.location, line.card.key()]));
        let at = *at.entry(key.clone()).or_insert(groups.len());
        if at == groups.len() {
            groups.push((key, Vec::new()));
        }
        groups[at].1.push(line);
    }
    let mut list = List {
        rows: Vec::with_capacity(groups.len()),
        sort,
        orders: orders.len(),
        quantity: 0,
        picked: 0,
        short: 0,
    };
    for (key, group) in groups {
        let line = group[0];
        let sum = |of: fn(&Line) -> i64| {
            let amounts = group.iter().map(|line| of(line));
            amounts.fold(0, i64::saturating_add)
        };
        let (quantity, refused) = (sum(|line| line.quantity), sum(|line| line.refused));
        let allocations: Vec<Value> = group.iter().map(|line| line.allocation.clone()).collect();
        // Counts belong to this exact work, not to a SKU that may be picked again tomorrow.
        let work = hex(js::stringify(&json!([key, allocations])));
        let details = &line.card.details;
        let version = hex(js::stringify(&json!([
            details.condition,
            details.printing,
            details.language,
            details.evidence,
        ])));
        let row = format!("{}{}", &work[..WORK], &version[..WORK]);
        let posted = remaining.remove(&row[..WORK]);
        if is_exact && posted.is_some_and(|posted| posted.row != row) {
            return Err(Stop::RowsChanged);
        }
        let count = posted.or_else(|| base.get(&row[..WORK]).copied());
        let count = count.filter(|count| count.row == row);
        let (picked, short) = count.map_or((0, refused), |count| (count.picked, count.short));
        list.quantity = list.quantity.saturating_add(quantity);
        if picked < 0
            || short < refused
            || picked.saturating_add(short) > quantity
            || safe(&list.quantity.into()).is_none()
        {
            return Err(Stop::Invalid);
        }
        list.picked += picked;
        list.short += short;
        let mut seen = HashSet::new();
        let names = group.iter().map(|line| &line.order);
        list.rows.push(Listed {
            count: Count { row, picked, short },
            is_untouched: picked == 0 && short == refused,
            line: line.clone(),
            allocations,
            orders: names.filter(|name| seen.insert(*name)).cloned().collect(),
            quantity,
            refused,
        });
    }
    if !remaining.is_empty() || list.quantity == 0 {
        return Err(Stop::Invalid);
    }
    list.rows.sort_by(|left, right| compare(sort, left, right));
    Ok(list)
}

/// `channelFulfillmentRecordId`
pub fn record_id(connection: &str, provider: &str, order: &str) -> String {
    let digest = hex(js::stringify(&json!([connection, provider, order])));
    format!("cfr_{digest}")
}

/// The stream of a channel order's record.
pub fn record_stream(id: &str) -> String {
    format!("fulfillment.channel-fulfillment-record-{id}")
}

/// `readChannelRecordSnapshot`: what a record began as, which a large one keeps in parts before it.
fn snapshot(events: &[Row]) -> Option<Value> {
    let kind = |event: &Row| said(event, "event_type").unwrap_or_default().to_owned();
    let at = events.iter().position(|event| kind(event) == CREATED)?;
    let (created, header) = (&events[at], payload(&events[at]));
    let is_one = events.iter().enumerate().all(|(place, event)| {
        event.get("tenant_id") == created.get("tenant_id")
            && event.get("for_account_id") == Some(&header["sellerAccountId"])
            && (place <= at || ![PART, CREATED].contains(&kind(event).as_str()))
    });
    if !is_one {
        return None;
    }
    let Some(count) = header.get("partCount") else {
        return (at == 0).then(|| header.clone());
    };
    if at == 0 || safe(count) != i64::try_from(at).ok() {
        return None;
    }
    let mut bytes = Vec::new();
    for (place, event) in events[..at].iter().enumerate() {
        let part = payload(event);
        let is_next = kind(event) == PART
            && part["channelFulfillmentRecordId"] == header["channelFulfillmentRecordId"]
            && safe(&part["partIndex"]) == i64::try_from(place).ok();
        let part = part["bytes"].as_str().filter(|_| is_next)?;
        bytes.extend(STANDARD.decode(part).ok()?);
    }
    if header["snapshotSha256"] != hex(&bytes) {
        return None;
    }
    let snapshot: Value = serde_json::from_slice(&bytes).ok()?;
    ["channelFulfillmentRecordId", "sellerAccountId", "createdAt"]
        .iter()
        .all(|name| snapshot[*name] == header[*name])
        .then_some(snapshot)
}

/// `readRecordEntry`: a record to which only what is `known` happened, or none. Its stream was written under
/// the tenant of the worker that accepted the order, which the seller's session need not have.
pub fn record(
    seller: &str,
    tenant: &Value,
    id: &str,
    events: &[Row],
    known: &[&str],
) -> Option<Value> {
    let is_known = |event: &Row| said(event, "event_type").is_ok_and(|kind| known.contains(&kind));
    if events.first()?.get("tenant_id") != Some(tenant) || !events.iter().all(is_known) {
        return None;
    }
    let record = snapshot(events)?;
    let of = |name: &str| record[name].as_str();
    let named = record_id(
        of("connectionId")?,
        of("providerKey")?,
        of("externalOrderReference")?,
    );
    let is_own = of("sellerAccountId") == Some(seller)
        && of("channelFulfillmentRecordId") == Some(id)
        && named == id
        && of("status") == Some("active");
    let lines = record["lines"]
        .as_array()
        .filter(|lines| !lines.is_empty())?;
    let mut identities = HashSet::new();
    // No plan of several packages says which line is in which, so none is guessed.
    let are_whole = lines.iter().all(|line| {
        let key = &line["saleKey"];
        line["storageLocationId"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
            && safe(&line["quantity"]).is_some_and(|quantity| quantity > 0)
            && key["providerKey"] == record["providerKey"]
            && identities.insert(key["orderLineIdentity"].to_string())
    });
    (is_own && are_whole).then_some(record)
}

/// `listedCard`: a card in its channel's own words. A title says which is which only where a single card
/// has all three of its name, its set and its number.
pub fn listed(line: &Value) -> (String, Option<String>, Option<String>) {
    let title = line["itemTitle"].as_str().unwrap_or_default();
    let parts: Vec<&str> = title.split(" \u{b7} ").collect();
    match parts[..] {
        [name, set, number]
            if line["listing"]["singleCard"] == true
                && !name.is_empty()
                && !set.is_empty()
                && !number.is_empty() =>
        {
            (name.into(), Some(set.into()), Some(number.into()))
        }
        _ => (title.into(), None, None),
    }
}

/// The product a line sold, where it is linked to one.
pub fn product(record: &Value, line: &Value, sku: &str) -> Option<Product> {
    Some(Product {
        provider: record["providerKey"].as_str()?.to_owned(),
        sku: sku.to_owned(),
        item: line["catalogItemId"].as_str()?.to_owned(),
        id: line["productId"].as_str()?.to_owned(),
    })
}

/// The one package a record is sent in, when nothing is missing of it.
fn package(record: &Value) -> Option<&str> {
    let plan = &record["packagePlan"];
    let origins = record["origins"].as_array()?;
    let is_sent_from = |line: &Value| {
        origins.iter().any(|origin| {
            origin["storageLocationId"] == line["storageLocationId"]
                && origin.get("shipFrom").is_some_and(|from| !from.is_null())
        })
    };
    let is_complete = record["exceptions"].as_array()?.is_empty()
        && plan["packageCount"].as_f64() == Some(1.0)
        && record["lines"].as_array()?.iter().all(is_sent_from);
    match &plan["packages"].as_array()?[..] {
        [package] if is_complete => package["packageId"].as_str().filter(|id| !id.is_empty()),
        _ => None,
    }
}

/// `resolveOrders`: the lines of each order, in the order they are kept. A list is only of orders that are
/// all there, so the first that is not ends it.
async fn resolve(
    sources: &Sources,
    seller: &str,
    records: &[Value],
) -> Result<Vec<Vec<Line>>, Stop> {
    let lines = |record: &'_ Value| record["lines"].as_array().cloned().unwrap_or_default();
    let requests = records
        .iter()
        .flat_map(|record| lines(record).into_iter().map(|line| request(record, &line)));
    let sold = sales(&sources.channels, seller, requests.collect()).await?;
    let sold: Option<Vec<Sale>> = sold.into_iter().collect();
    let sold = sold.ok_or(Stop::Unavailable)?;
    let mut sold = sold.iter();
    let mut orders = Vec::with_capacity(records.len());
    let mut products = HashSet::new();
    for record in records {
        let lines = lines(record).into_iter().zip(sold.by_ref());
        let lines = lines.map(|(line, sale)| (product(record, &line, &sale.sku), line, sale));
        let lines: Vec<_> = lines.collect();
        products.extend(lines.iter().filter_map(|(product, ..)| product.clone()));
        orders.push((record, lines));
    }
    let known = details(sources, seller, &products).await?;
    let places = records.iter().flat_map(lines);
    let places: HashSet<String> = places
        .filter_map(|line| line["storageLocationId"].as_str().map(str::to_owned))
        .collect();
    let places: Vec<&str> = places.iter().map(String::as_str).collect();
    let places = locations(&sources.inventory, seller, &places).await?;
    let mut resolved = Vec::with_capacity(orders.len());
    for (record, lines) in orders {
        let package = package(record).ok_or(Stop::Unavailable)?;

        let provider = record["providerKey"].as_str().ok_or_else(unread)?;
        let reference = record["externalOrderReference"].as_str();
        let reference = reference.ok_or_else(unread)?;
        let mut picks = Vec::with_capacity(lines.len());
        for (product, line, sale) in lines {
            let card = match product {
                Some(product) => {
                    let details = known.get(&product).ok_or(Stop::Unavailable)?;
                    Card {
                        provider: product.provider,
                        sku: product.sku,
                        linked: Some((product.item, product.id)),
                        title: line["itemTitle"].as_str().unwrap_or_default().to_owned(),
                        details: details.clone(),
                    }
                }
                // The channel's words are all that is known of it.
                None if line["productId"].is_null() => {
                    let (title, set, number) = listed(&line);
                    let listing = line["listing"].as_object().ok_or_else(unread)?;
                    let condition = listing.get("condition").and_then(Value::as_str);
                    Card {
                        provider: provider.to_owned(),
                        sku: sale.sku.clone(),
                        linked: None,
                        title,
                        details: Details {
                            condition: condition.unwrap_or_default().to_owned(),
                            printing: Some(String::new()),
                            language: Some(String::new()),
                            set,
                            number,
                            ..Details::default()
                        },
                    }
                }
                None => return Err(Stop::Unavailable),
            };
            let location = line["storageLocationId"].as_str().ok_or_else(unread)?;
            let (bin, code) = places.get(location).ok_or(Stop::Unavailable)?;
            let quantity = safe(&line["quantity"]).ok_or_else(unread)?;
            // The order of its fields is part of a row's id.
            let allocation = json!({
                "recordId": record["channelFulfillmentRecordId"],
                "providerKey": provider,
                "connectionId": record["connectionId"],
                "externalOrderReference": reference,
                "packageId": package,
                "packageNumber": 1,
                "orderedAt": record["orderedAt"],
                "quantity": quantity,
                "inventoryItemId": line["inventoryItemId"],
                "refusedQuantity": sale.refused,
            });
            picks.push(Line {
                card,
                location: location.to_owned(),
                code: code.clone(),
                bin: bin.clone(),
                order: reference.to_owned(),
                allocation,
                quantity,
                refused: sale.refused,
            });
        }
        resolved.push(picks);
    }
    Ok(resolved)
}

/// The events of each of the streams that has any.
pub async fn histories(db: &Pool, streams: &[String]) -> Result<HashMap<String, Vec<Row>>, Failed> {
    let streams: Vec<&str> = streams.iter().map(String::as_str).collect();
    by_stream(events(db, HISTORIES, &[Bind::Texts(&streams)]).await?)
}

/// These events by their stream.
pub fn by_stream(events: Vec<Row>) -> Result<HashMap<String, Vec<Row>>, Failed> {
    let mut histories: HashMap<String, Vec<Row>> = HashMap::new();
    for event in events {
        let stream = text(&event, "stream_id")?.to_owned();
        histories.entry(stream).or_default().push(event);
    }
    Ok(histories)
}

/// `select`: the list of the chosen orders with what was picked of them.
pub async fn select(
    db: &Pool,
    sources: &Sources,
    seller: &str,
    ids: &[String],
    sort: Sort,
    counts: Counts<'_>,
) -> Result<List, Stop> {
    let asked: Vec<&str> = ids.iter().map(String::as_str).collect();
    let chosen = all(db, CHOSEN, &[Bind::Text(seller), Bind::Texts(&asked)]).await?;
    if chosen.len() != ids.len() {
        return Err(Stop::Unavailable);
    }
    let mut records = Vec::with_capacity(chosen.len());
    for chosen in chosen.chunks(HELD_AT_ONCE) {
        let streams: Result<Vec<String>, Failed> = chosen
            .iter()
            .map(|row| text(row, "id").map(record_stream))
            .collect();
        let mut histories = histories(db, &streams?).await?;
        for row in chosen {
            let id = text(row, "id")?;
            let events = histories.remove(&record_stream(id)).unwrap_or_default();
            if has_gap(&events) {
                return Err(unread().into());
            }
            let tenant = row.get("tenant_id").unwrap_or(&Value::Null);
            records.push(record(seller, tenant, id, &events, &UNSENT).ok_or(Stop::Unavailable)?);
        }
    }
    let orders = resolve(sources, seller, &records).await?;
    consolidate(&orders, sort, counts)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(order: &str, title: &str, sku: &str, number: Option<&str>, quantity: i64) -> Line {
        let linked = number.map(|_| (catalog_item(sku), format!("prod_{sku}")));
        // Only the card with this number was sold without being in stock.
        let refused = i64::from(number == Some("7/102"));
        let evidence = number.map(|_| "v1".to_owned());
        Line {
            allocation: json!({
                "recordId": format!("cfr_{order}"),
                "providerKey": "tcgplayer",
                "connectionId": "con_1",
                "externalOrderReference": format!("A-{order}"),
                "packageId": format!("pkg_{order}"),
                "packageNumber": 1,
                "orderedAt": "2026-12-29T10:00:00.000Z",
                "quantity": quantity,
                "inventoryItemId": number.map(|_| "inv_1"),
                "refusedQuantity": refused,
            }),
            card: Card {
                provider: "tcgplayer".into(),
                sku: sku.into(),
                linked,
                title: title.into(),
                details: Details {
                    condition: "Near Mint".into(),
                    printing: Some("Foil".into()),
                    language: Some("English".into()),
                    set: number.map(|_| "Base Set".into()),
                    number: number.map(str::to_owned),
                    image: None,
                    evidence,
                },
            },
            location: "loc_1".into(),
            code: "A2".into(),
            bin: "Box 1".into(),
            order: format!("A-{order}"),
            quantity,
            refused,
        }
    }

    fn catalog_item(sku: &str) -> String {
        let item = if sku == "101" { 1 } else { 2 };
        format!("cat_{item}")
    }

    fn orders() -> Vec<Vec<Line>> {
        let pikachu = |order| line(order, "Pikachu", "101", Some("58/102"), 2);
        vec![
            vec![pikachu("1"), line("1", "Abra", "103", None, 1)],
            vec![pikachu("2"), line("2", "Zapdos", "102", Some("7/102"), 1)],
        ]
    }

    fn listed(sort: Sort, counts: Counts<'_>) -> Result<List, Stop> {
        consolidate(&orders(), sort, counts)
    }

    fn titles(list: &List) -> Vec<&str> {
        let rows = list.rows.iter();
        rows.map(|row| row.line.card.title.as_str()).collect()
    }

    /// The ids are `consolidatePicks`'s for the same orders.
    #[test]
    fn a_list_has_one_row_for_each_card_in_each_place() {
        let list = listed(Sort::Set, Counts::default()).unwrap();
        assert_eq!(titles(&list), ["Zapdos", "Pikachu", "Abra"]);
        let ids: Vec<&str> = list.rows.iter().map(|row| row.count.row.as_str()).collect();
        assert_eq!(
            ids,
            [
                "9c35aca3c05a44b4de4ce83efbd49efea70c30543d9fc6e4133f34ac51023ae2",
                "254a02ada3a97928c5333ad3d5268bfba70c30543d9fc6e4133f34ac51023ae2",
                "0dfdf203731fadc0dfa7b31eb99a9697e68dbe6845c4fbf9378a0c2aafa42686",
            ]
        );
        let told = Value::from(list.told());
        for (field, value) in [
            ("status", json!("short")),
            ("nextAction", json!(REVIEW)),
            ("orderCount", json!(2)),
            ("rowCount", json!(3)),
            ("quantity", json!(6)),
            ("remainingQuantity", json!(5)),
            ("shortageQuantity", json!(1)),
            ("readyToPack", json!(false)),
        ] {
            assert_eq!(told[field], value, "{field}");
        }
        assert_eq!(told["rows"][0]["shortage"]["reason"], REFUSED);
        assert_eq!(told["rows"][1]["orderReferences"], json!(["A-1", "A-2"]));
        assert_eq!(told["rows"][2]["unlinked"], true);
        assert!(told["rows"][2].get("imageUrl").is_none());
        let list = listed(Sort::Name, Counts::default()).unwrap();
        assert_eq!(titles(&list), ["Abra", "Pikachu", "Zapdos"]);
    }

    #[test]
    fn a_count_belongs_to_the_work_it_was_made_of() {
        let list = listed(Sort::Set, Counts::default()).unwrap();
        let count = |at: usize, picked, short| Count {
            row: list.rows[at].count.row.clone(),
            picked,
            short,
        };
        let known_better = |count: Count| Count {
            row: format!("{}{}", &count.row[..WORK], "0".repeat(WORK)),
            ..count
        };
        let with = |posted: &[Count], saved: &[Count], is_exact: bool| {
            let counts = Counts {
                posted,
                saved,
                is_exact,
            };
            listed(Sort::Set, counts).map(|list| (list.picked, list.short))
        };
        let gone = Count {
            row: "f".repeat(64),
            picked: 1,
            short: 0,
        };
        for (posted, saved, is_exact, counted) in [
            (vec![count(1, 3, 1)], vec![], false, Ok((3, 2))),
            // Those that are left out keep what was saved.
            (vec![count(2, 1, 0)], vec![count(1, 2, 0)], true, Ok((3, 1))),
            (vec![], vec![gone.clone()], false, Ok((0, 1))),
            (vec![gone], vec![], false, Err(Stop::Invalid)),
            (vec![count(1, 1, 0); 2], vec![], false, Err(Stop::Invalid)),
            (vec![count(1, 4, 1)], vec![], false, Err(Stop::Invalid)),
            (vec![count(1, -1, 0)], vec![], false, Err(Stop::Invalid)),
            // No fewer are missing than were refused.
            (vec![count(0, 1, 0)], vec![], false, Err(Stop::Invalid)),
            (
                vec![known_better(count(1, 3, 0))],
                vec![],
                false,
                Ok((0, 1)),
            ),
            (
                vec![known_better(count(1, 3, 0))],
                vec![],
                true,
                Err(Stop::RowsChanged),
            ),
            (vec![], vec![known_better(count(1, 3, 0))], true, Ok((0, 1))),
        ] {
            assert_eq!(with(&posted, &saved, is_exact), counted, "{posted:?}");
        }
    }

    #[test]
    fn numbers_sort_as_numbers_and_what_is_not_known_comes_last() {
        for (left, right) in [("A2", "A10"), ("7/102", "58/102"), ("box", "Card")] {
            assert_eq!(natural(left, right), Ordering::Less, "{left} {right}");
        }
        let of = |text: &str| Some(text.to_owned());
        assert_eq!(known(&of("a"), &None), Ordering::Less);
        assert_eq!(known(&of(""), &None), Ordering::Equal);
        assert_eq!(known(&None, &of("a")), Ordering::Greater);
    }

    #[test]
    fn a_card_waits_for_what_is_not_confirmed() {
        let of = |printing: Option<&str>, language: Option<&str>| {
            let details = Details {
                printing: printing.map(str::to_owned),
                language: language.map(str::to_owned),
                ..Details::default()
            };
            unconfirmed(&details).map(|(why, _)| why)
        };
        assert_eq!(of(Some(""), Some("")), None);
        assert_eq!(of(None, Some("")), Some(UNKNOWN_PRINTING));
        assert_eq!(of(Some(""), None), Some(UNKNOWN_LANGUAGE));
        assert_eq!(of(None, None), Some(UNKNOWN_BOTH));
    }

    #[test]
    fn only_a_title_with_all_three_parts_is_taken_apart() {
        let of = |title: &str, is_single: bool| {
            super::listed(&json!({ "itemTitle": title, "listing": { "singleCard": is_single } }))
        };
        let whole = |title: &str| (title.to_owned(), None, None);
        let title = "Umbreon \u{b7} Neo Discovery \u{b7} 13/75";
        let parts = (
            "Umbreon".into(),
            Some("Neo Discovery".into()),
            Some("13/75".into()),
        );
        assert_eq!(of(title, true), parts);
        assert_eq!(of(title, false), whole(title));
        for title in [
            "Umbreon",
            "Umbreon \u{b7} 13/75",
            "a \u{b7} b \u{b7} c \u{b7} d",
            "a \u{b7}  \u{b7} c",
        ] {
            assert_eq!(of(title, true), whole(title));
        }
    }

    fn event(kind: &str, account: &str, payload: Value) -> Row {
        let event = json!({
            "event_type": kind, "tenant_id": "tnt_worker", "for_account_id": account, "payload": payload,
        });
        event.as_object().unwrap().clone()
    }

    fn stored() -> Value {
        json!({
            "channelFulfillmentRecordId": record_id("con_1", "tcgplayer", "A-1"),
            "connectionId": "con_1",
            "providerKey": "tcgplayer",
            "externalOrderReference": "A-1",
            "sellerAccountId": "acc_1",
            "createdAt": "2026-12-29T10:00:00.000Z",
            "status": "active",
            "lines": [{
                "storageLocationId": "loc_1",
                "quantity": 1,
                "saleKey": { "providerKey": "tcgplayer", "orderLineIdentity": "one" },
            }],
        })
    }

    fn readable(seller: &str, events: &[Row]) -> bool {
        let id = record_id("con_1", "tcgplayer", "A-1");
        record(seller, &json!("tnt_worker"), &id, events, &UNSENT).is_some()
    }

    #[test]
    fn a_record_is_read_whole_or_not_at_all() {
        let bytes = stored().to_string().into_bytes();
        let part = |at: usize, bytes: &[u8]| {
            let of = json!({
                "channelFulfillmentRecordId": stored()["channelFulfillmentRecordId"],
                "partIndex": at,
                "bytes": STANDARD.encode(bytes),
            });
            event(PART, "acc_1", of)
        };
        let end = |count: usize| {
            let of = json!({
                "channelFulfillmentRecordId": stored()["channelFulfillmentRecordId"],
                "sellerAccountId": "acc_1",
                "createdAt": stored()["createdAt"],
                "partCount": count,
                "snapshotSha256": hex(&bytes),
            });
            event(CREATED, "acc_1", of)
        };
        let (one, two) = bytes.split_at(100);
        let whole = [part(0, one), part(1, two), end(2)];
        assert!(readable("acc_1", &whole));
        assert!(!readable("acc_2", &whole));
        assert!(!readable("acc_1", &[part(0, two), part(1, one), end(2)]));
        assert!(!readable("acc_1", &[part(1, one), part(0, two), end(2)]));
        assert!(!readable("acc_1", &[part(0, one), part(1, two), end(3)]));
        assert!(!readable("acc_1", &whole[..2]));
        let labeled = event(LABELED, "acc_1", json!({}));
        assert!(readable("acc_1", &[&whole[..], &[labeled]].concat()));
        let late = [&whole[..], &[part(2, one)]].concat();
        assert!(!readable("acc_1", &late));
        let sent = event(
            "fulfillment.channel-fulfillment-record.dispatched",
            "acc_1",
            json!({}),
        );
        assert!(!readable("acc_1", &[&whole[..], &[sent]].concat()));
        let foreign = event(LABELED, "acc_2", json!({}));
        assert!(!readable("acc_1", &[&whole[..], &[foreign]].concat()));
    }

    #[test]
    fn a_record_that_cannot_be_picked_is_not_read() {
        let with = |change: &dyn Fn(&mut Value)| {
            let mut stored = stored();
            change(&mut stored);
            readable("acc_1", &[event(CREATED, "acc_1", stored)])
        };
        assert!(with(&|_| {}));
        assert!(!with(&|it| it["status"] = json!("cancelled")));
        assert!(!with(&|it| it["externalOrderReference"] = json!("A-2")));
        assert!(!with(&|it| it["lines"] = json!([])));
        assert!(!with(&|it| it["lines"][0]["quantity"] = json!(0)));
        assert!(!with(&|it| it["lines"][0]["quantity"] = json!(1.5)));
        assert!(!with(&|it| it["lines"][0]["storageLocationId"] = json!("")));
        assert!(!with(
            &|it| it["lines"][0]["saleKey"]["providerKey"] = json!("ebay")
        ));
        assert!(!with(&|it| {
            let line = it["lines"][0].clone();
            it["lines"] = json!([line, line]);
        }));
    }
}
