//! The slips of a batch, to print and to pack by: `documents` of `postage.ts`, with `card-details.ts` and
//! what `package-projection.ts` says of a package. Printing reads what was bought and never buys. An address
//! is in the answer only, never in an event, an error or a log.

use crate::{
    Row,
    channel_labels::Purchase,
    label_plan::{self, is_complete, is_truthy},
    packages::{RECORDS, package_stream, read, texts},
    pick_list::{
        DISPATCHED, HELD_AT_ONCE, HISTORIES, LABELED, SENT, by_stream, listed, product, record,
        record_stream,
    },
    pick_sources::{Details, Kept, Product, Sets, addresses, details, request, safe, sets, sku},
    postage::{Batch, KEPT, Package, Postage},
    preferences::{POLICY, Preferences},
    recovery::{has_gap, payload, said},
    ship_to::{Address, Market, ShipTo, Worth, is_correctable, printed},
    text,
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Param, Pool, now as time};
use chase_sets_projection_runner::package_plan::Policy;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// `getStorageLocation`, of the address each place ships from.
const ORIGINS: &str = "\
SELECT storage_location_id AS id, ship_from_address AS value
FROM inventory_storage_locations
WHERE storage_location_id = ANY($1)
  AND account_id = $2";

/// `listResolvedProductMeasuresByProductIds`
const MEASURES: &str = "\
SELECT product_id AS id, measure_snapshot AS value
FROM catalog_resolved_product_measures
WHERE product_id = ANY($1)";

const PACKED: &str = "fulfillment.channel-package.packed";
const LEFT: &str = "fulfillment.channel-package.dispatched";
const RETRIED: &str = "fulfillment.channel-package.write-back-retry-queued";

/// `labelSheetPartPackages`: how many of a batch's packages one sheet of labels covers.
const SHEET_PACKAGES: usize = 100;
/// `labelSheetSizes`
const SHEET_SIZES: [&str; 2] = ["4x6", "7x3"];

/// `anotherReasonsFor`: what eBay is told of a second box would take the place of what it knows of the first.
fn reasons(provider: &Value) -> &'static [&'static str] {
    if provider == "ebay" {
        &["replacement"]
    } else {
        &["replacement", "second-box"]
    }
}

/// An order of the batch as its record has it: `ChannelRecordEntry`.
struct Order {
    record: Value,
    is_labeled: bool,
    is_dispatched: bool,
}

impl Order {
    fn id(&self) -> &str {
        let id = self.record["channelFulfillmentRecordId"].as_str();
        id.unwrap_or_default()
    }

    fn lines(&self) -> &[Value] {
        self.record["lines"].as_array().map_or(&[], Vec::as_slice)
    }

    fn places(&self) -> impl Iterator<Item = &str> {
        let origins = self.record["origins"].as_array().into_iter().flatten();
        origins.filter_map(|origin| origin["storageLocationId"].as_str())
    }
}

/// Where an order ships now, as `addressed` finds it.
#[derive(Default)]
struct Place {
    address: Value,
    /// The buyer's phone number, which only the marketplace has.
    phone: Option<Value>,
    /// The address its seller corrected it to.
    corrected: Option<Value>,
    /// The marketplace gives another address than the one that was corrected.
    is_changed: bool,
    /// The marketplace's address became the corrected one.
    is_settled: bool,
}

/// An address with a phone number, where one is known.
fn called(address: &Value, phone: Option<&Value>) -> Value {
    let mut address = address.clone();
    if let Some(phone) = phone {
        address["phone"] = phone.clone();
    }
    address
}

/// Where the orders of a request ship between now.
struct Addressed {
    /// The address each stock location ships from now. None where they cannot be read: the orders then keep
    /// the ones they arrived with.
    origins: Option<HashMap<String, Value>>,
    places: HashMap<String, Place>,
}

impl Addressed {
    /// An order as it ships now, to this address.
    fn order(&self, order: &Order, address: Value) -> Value {
        let mut record = order.record.clone();
        record["shipTo"] = address;
        if let (Some(now), Some(origins)) = (&self.origins, record["origins"].as_array_mut()) {
            for origin in origins {
                let id = origin["storageLocationId"].as_str();
                let from = id.and_then(|id| now.get(id)).cloned();
                origin["shipFrom"] = from.unwrap_or_default();
            }
        }
        record
    }
}

/// How marking an order shipped on its channel stands: one of `writeBacks`.
struct WriteBack {
    attempt: Value,
    state: Value,
    reason: Value,
}

/// How a package stands: `ChannelPackagePage`.
struct Stands {
    batch: String,
    version: i64,
    packing: &'static str,
    is_dispatched: bool,
    tracking: Value,
    /// Each order in it, by its record.
    orders: Vec<(String, Vec<WriteBack>)>,
}

impl Stands {
    /// `applyChannelPackageEvent`
    fn after(before: Option<Self>, kind: &str, data: &Value) -> Option<Self> {
        let version = safe(&data["packageVersion"])?;
        let told = data["members"].as_array().map_or(&[][..], Vec::as_slice);
        if kind == PACKED {
            let batch = data["batchId"].as_str()?;
            // A voided label's package may be bought again in another batch, with other orders.
            let before = before.filter(|before| before.batch == batch || before.is_dispatched);
            let lines = told.iter().map(|order| order["lines"].as_array());
            let lines = lines.collect::<Option<Vec<_>>>()?;
            let mut lines = lines.into_iter().flatten();
            let is_packed = data["mode"] == "all"
                || lines.all(|line| line["packedQuantity"] == line["quantity"]);
            let packing = if is_packed { "packed" } else { "packing" };
            let first = || {
                let orders = told.iter();
                let orders =
                    orders.map(|order| Some((order["recordId"].as_str()?.into(), Vec::new())));
                Some(Self {
                    batch: String::new(),
                    version,
                    packing,
                    is_dispatched: false,
                    tracking: Value::Null,
                    orders: orders.collect::<Option<_>>()?,
                })
            };
            let before = before.map_or_else(first, Some)?;
            return Some(Self {
                batch: batch.to_owned(),
                version,
                packing,
                ..before
            });
        }
        let mut stands = before?;
        stands.version = version;
        let sent = |from: &Value, state: &Value| WriteBack {
            attempt: from["attemptKey"].clone(),
            state: state.clone(),
            reason: from["reason"].clone(),
        };
        for (record, history) in &mut stands.orders {
            let is_it = |from: &Value| from["recordId"] == record.as_str();
            match kind {
                LEFT => {
                    if let Some(order) = told.iter().find(|order| is_it(order)) {
                        history.push(sent(order, &order["state"]));
                    }
                }
                _ if !is_it(data) => {}
                RETRIED => history.push(sent(data, &"pending".into())),
                _ => {
                    for asked in history {
                        if asked.attempt == data["attemptKey"] {
                            asked.state = data["state"].clone();
                            if is_truthy(&data["reason"]) {
                                asked.reason = data["reason"].clone();
                            }
                        }
                    }
                }
            }
        }
        if kind == LEFT {
            stands.is_dispatched = is_truthy(&data["occurredAt"]);
            stands.tracking = data["trackingIdentifier"].clone();
        }
        Some(stands)
    }

    /// `onChannel`: how marking an order shipped stands, once its package has left.
    fn on_channel(&self, order: &Order) -> Option<Value> {
        let mut orders = self.orders.iter().filter(|_| self.is_dispatched);
        let (_, history) = orders.find(|(record, _)| record == order.id())?;
        let last = history.last()?;
        let state = match (last.state.as_str()?, last.reason.as_str()) {
            ("pending", _) => "sending",
            ("applied", _) => "sent",
            // The connection that sold it is gone, and connecting again makes a new one.
            ("not-sent", _) | ("rejected", Some("not-connected")) => "manual",
            ("unknown", _) => "check",
            ("rejected", Some("permission-needed")) => "reconnect",
            _ => "refused",
        };
        Some(json!({
            "recordId": order.id(),
            "providerKey": order.record["providerKey"],
            "state": state,
        }))
    }
}

/// `readSlipLines`: what each line says it is, by its order. A detail nobody recorded or confirmed is null.
#[derive(Default)]
struct Cards {
    products: HashMap<Product, Details>,
    sets: Sets,
    /// Some of them could not be read, so a line may have only what its order recorded.
    is_incomplete: bool,
}

/// The exact product a line sold, where it is linked to one and proves its SKU.
fn sold(seller: &str, record: &Value, line: &Value) -> Option<Product> {
    let request = request(record, line);
    product(record, line, sku(seller, &request)?)
}

impl Cards {
    fn line(&self, seller: &str, record: &Value, line: &Value) -> Value {
        let known =
            |text: Option<&String>| Value::from(text.filter(|text| !text.is_empty()).cloned());
        if line["productId"].is_null() {
            let (title, set, number) = listed(line);
            let condition = &line["listing"]["condition"];
            return json!({
                "itemTitle": title,
                "setName": set,
                "number": number,
                "condition": Some(condition).filter(|text| is_truthy(text)),
                "printing": null,
                "language": null,
                "quantity": line["quantity"],
            });
        }
        let card = sold(seller, record, line).and_then(|product| self.products.get(&product));
        let (set, number) = match card {
            Some(card) => (card.set.as_ref(), card.number.as_ref()),
            None => {
                let item = line["catalogItemId"].as_str();
                let released = item.and_then(|item| self.sets.get(item));
                released.map_or((None, None), |(set, number)| {
                    (set.as_ref(), number.as_ref())
                })
            }
        };
        json!({
            "itemTitle": line["itemTitle"],
            "setName": known(set),
            "number": known(number),
            "condition": known(card.map(|card| &card.condition)),
            "printing": known(card.and_then(|card| card.printing.as_ref())),
            "language": known(card.and_then(|card| card.language.as_ref())),
            "quantity": line["quantity"],
        })
    }
}

/// The value of each id that has one.
async fn values(
    db: &Pool,
    sql: &str,
    binds: &[Bind<'_>],
) -> Result<HashMap<String, Value>, Failed> {
    let rows = all(db, sql, binds).await?.into_iter();
    let rows = rows.map(|mut row| {
        let value = row.remove("value").unwrap_or_default();
        Ok((text(&row, "id")?.to_owned(), value))
    });
    rows.collect()
}

/// What a source does not give now is left out, and the rest is told.
fn known<T>(found: Result<T, Failed>, what: &str) -> Option<T> {
    found
        .inspect_err(|error| tracing::warn!(%error, what, "Part of the slips could not be read."))
        .ok()
}
/// What the slips of a batch are made of.
struct Slips<'a> {
    batch: &'a Batch,
    seller: &'a str,
    /// The mode of the carrier's account.
    mode: &'static str,
    orders: HashMap<&'a str, &'a Order>,
    now: &'a Addressed,
    cards: &'a Cards,
    stands: &'a HashMap<String, Stands>,
    purchases: &'a HashMap<String, Purchase>,
    /// What a label is planned with again, to name its sender.
    plans: label_plan::Sources,
    preferences: Option<Preferences>,
}

/// The name a package is known by. An older batch names it by its first order.
fn package_id(package: &Package) -> &str {
    let named = package.stored.get("packageId").and_then(Value::as_str);
    named.unwrap_or(&package.record)
}

impl Slips<'_> {
    fn place(&self, order: &Order) -> Option<&Place> {
        self.now.places.get(order.id())
    }

    /// The orders of a package as its label was bought. The label of a corrected order went out with the
    /// phone number the marketplace gave then, which is kept nowhere: it is looked for with the one given
    /// now, and with none.
    fn as_bought(&self, found: &[&Order], members: &[Value], is_called: bool) -> Vec<Value> {
        let orders = found.iter().zip(members);
        let orders = orders.map(|(order, member)| {
            let place = self.place(order);
            let place = place.filter(|place| place.is_changed || place.is_settled);
            match place.and_then(|place| Some((place, place.corrected.as_ref()?))) {
                Some((place, corrected)) => {
                    let phone = place.phone.as_ref().filter(|_| is_called);
                    self.now.order(order, called(corrected, phone))
                }
                None => member.clone(),
            }
        });
        orders.collect()
    }

    /// The address a package's label was bought to ship from, as its slip prints it.
    fn sender(&self, package: &Package, found: &[&Order], members: &[Value]) -> Option<Value> {
        let arrived: Vec<&Value> = found.iter().map(|order| &order.record).collect();
        let stored = Value::from(package.stored.clone());
        let of = |records: &[Value]| {
            let records: Vec<&Value> = records.iter().collect();
            let preferences = self.preferences.as_ref();
            self.plans.sender(&stored, &records, &arrived, preferences)
        };
        let is_corrected = found
            .iter()
            .filter_map(|order| self.place(order))
            .any(|place| place.corrected.is_some());
        let again = |is_called| of(&self.as_bought(found, members, is_called));
        let sender = of(members);
        if is_corrected {
            sender.or_else(|| again(true)).or_else(|| again(false))
        } else {
            sender
        }
    }

    /// `PackageSlip` of the package at this place, which stands as `told`. None where an order of it can no
    /// longer be read.
    fn slip(&self, at: usize, package: &Package, told: &Value) -> Option<Value> {
        let found = package.orders.iter();
        let found = found.map(|(record, _)| self.orders.get(record.as_str()).copied());
        let found: Vec<&Order> = found.collect::<Option<_>>()?;
        let is_bought = told["state"] == "bought";
        // A correction cannot change while its order's label stands. So when the marketplace gives another
        // address after the label was bought, the label still went to the correction, and its slip says so.
        let members: Option<Vec<Value>> = found
            .iter()
            .map(|order| {
                let place = self.place(order)?;
                let kept = place.corrected.as_ref();
                let kept = kept.filter(|_| is_bought && place.is_changed);
                let address = kept.unwrap_or(&place.address);
                Some(self.now.order(order, address.clone()))
            })
            .collect();
        let members = members?;
        let lead = members.first()?;
        let id = package_id(package);
        let stored = self.stands.get(id);
        // Packing done under another label of this order says nothing about this package.
        let is_its = |stands: &&Stands| *self.batch.of("batch") == *stands.batch;
        let page = stored.filter(|stands| is_its(stands) || stands.is_dispatched);
        let is_gone = page.is_some_and(|page| page.is_dispatched);
        let is = |name: &str| told[name] == true;
        let void = told["void"].as_str();
        let is_refused = void == Some("refused");
        let is_usable = is_bought && !is_gone && void != Some("asking");
        let mode = &told["providerMode"];
        let is_test = mode == "test";
        let purchase = self.purchases.get(&package.record);
        let can_void = is_usable
            && (void.is_none() || is_refused)
            && purchase.is_some_and(|purchase| purchase.is_refundable(self.mode));
        // A label a later purchase replaces, bought or not yet known, is not one to use.
        let is_superseded = is("replaced") || is("replacing");
        let another = self.batch.another().map(|another| &another["reason"]);
        // A box more is bought without knowing which cards are in it: its slip lists none.
        let is_unlisted = another.is_some_and(|reason| reason == "second-box");
        let sender = self.sender(package, &found, &members);
        let from = sender.filter(|sender| is_complete(Some(sender)));
        let address = Some(&lead["shipTo"]).filter(|address| is_truthy(address));

        let mut slip = json!({
            "number": at + 1,
            "shipTo": address.map(printed),
            "shipFrom": from,
        });
        if from.is_none() {
            let origins = members
                .iter()
                .filter_map(|order| order["origins"].as_array());
            let mut origins = origins.flatten();
            slip["shipFromMissing"] = if self.now.origins.is_none() {
                "unread"
            } else if origins.all(|origin| is_complete(origin.get("shipFrom"))) {
                "changed"
            } else {
                "not-set"
            }
            .into();
        }
        // A return is for an order that left. A test label never ships, so it is enough in test mode.
        let is_returned = is_bought && mode == self.mode && (is_test || is_gone);
        let orders = found.iter().map(|order| {
            let lines = order.lines().iter().filter(|_| !is_unlisted);
            let lines = lines.map(|line| self.cards.line(self.seller, &order.record, line));
            let mut told = json!({
                "externalOrderReference": order.record["externalOrderReference"],
                "lines": lines.collect::<Vec<_>>(),
            });
            if let Some(channel) = page.and_then(|page| page.on_channel(order)) {
                told["channel"] = channel;
            }
            if is_returned {
                told["returnRecordId"] = order.id().into();
            }
            told
        });
        slip["orders"] = orders.collect();
        let mut says = |name: &str, value: Value| slip[name] = value;
        let when = |is_so: bool| is_so.then_some(Value::Bool(true));
        let text = |name: &str| Some(&told[name]).filter(|text| is_truthy(text)).cloned();
        let can_buy = is_usable
            && !is_superseded
            && matches!(found[..], [order] if !order.is_labeled && !order.is_dispatched);
        let can_ship = is_usable && mode == "production" && !is_superseded;
        // USPS refunds no First-Class letter, and a refusal is final.
        let is_letter = package.stored.get("mailpiece") == Some(&"letter".into());
        let is_lost = can_void && !is_test && (is_refused || is_letter);
        let is_replacing = is("replacing") && !is_gone;
        let packing = page.map_or("awaiting-packing", |page| page.packing);
        let note = [&told["message"], &told["nextAction"]];
        let note: Vec<&str> = note.into_iter().filter_map(Value::as_str).collect();
        let is_voided = void.is_some() && !is_gone;
        let tracking = page.map(|page| page.tracking.clone());
        for (name, value) in [
            ("contentsNotListed", when(is_unlisted)),
            ("state", Some(told["state"].clone())),
            ("labelUrl", text("labelUrl")),
            ("testLabel", when(is_test)),
            ("labelSize", Some(told["labelSize"].clone())),
            ("recordId", Some(package.record.as_str().into())),
            ("packageId", Some(id.into())),
            (
                "packageVersion",
                Some(stored.map_or(0, |stands| stands.version).into()),
            ),
            ("packingState", Some(packing.into())),
            ("shipped", Some(is_gone.into())),
            ("another", another.cloned()),
            // A label that was replaced does not ship while its replacement stands, nor while nobody
            // knows whether its replacement was bought.
            ("replaced", when(is("replaced") && !is_gone)),
            ("replacing", when(is_replacing)),
            (
                "replacementUnstarted",
                when(is_replacing && is("replacementUnstarted")),
            ),
            (
                "replacedBy",
                text("replacedBy").filter(|_| is_superseded && !is_gone),
            ),
            // The review decides whether it can be bought.
            ("canBuyAnother", when(can_buy)),
            (
                "anotherReasons",
                can_buy.then(|| json!(reasons(&lead["providerKey"]))),
            ),
            ("canShip", when(can_ship)),
            ("canVoid", when(can_void)),
            ("voidWithoutRefund", when(is_lost)),
            ("void", void.filter(|_| is_voided).map(Value::from)),
            ("voidNote", is_voided.then(|| note.join(" ").into())),
            ("trackingNumber", tracking.filter(is_truthy)),
        ] {
            if let Some(value) = value {
                says(name, value);
            }
        }
        Some(slip)
    }
}

/// `sheets`: what the sheets of labels of a batch print, one of each size and mode for each hundred
/// packages, so that a part always names the same packages. `is_real` says so of a package's purchase.
fn sheets(packages: &[Value], is_real: impl Fn(&Value) -> bool) -> Vec<Value> {
    let mut sheets = Vec::new();
    for size in SHEET_SIZES {
        for (mode, is_production) in [("production", true), ("test", false)] {
            for (part, own) in packages.chunks(SHEET_PACKAGES).enumerate() {
                let is_printed = |package: &Value| {
                    package["state"] == "bought"
                        && package["void"] != "asking"
                        && package["replaced"] != true
                        && package["replacing"] != true
                        && package["labelSize"] == size
                        && is_real(package) == is_production
                };
                let own = own.iter().enumerate();
                let own = own.filter(|(_, package)| is_printed(package));
                let own = own.map(|(at, _)| part * SHEET_PACKAGES + at + 1);
                let numbers: Vec<usize> = own.collect();
                if let (Some(first), Some(last)) = (numbers.first(), numbers.last()) {
                    sheets.push(json!({
                        "size": size,
                        "mode": mode,
                        "count": numbers.len(),
                        "testCount": if is_production { 0 } else { numbers.len() },
                        "part": part + 1,
                        "firstPackage": first,
                        "lastPackage": last,
                    }));
                }
            }
        }
    }
    sheets
}
impl Postage<'_> {
    /// `readChannelRecords` of orders that may have left: those that are the seller's, and to which nothing
    /// else happened. `held` is what is kept beside them.
    async fn orders(&self, held: usize, records: &[&str]) -> Result<Vec<Order>, Failed> {
        let seller = self.seller();
        let binds = [Bind::Text(seller), Bind::Texts(records)];
        let known = all(self.db, RECORDS, &binds).await?;
        let is_whole = |row: &&Row| row.get("is_whole") == Some(&Value::Bool(true));
        let known: Vec<&Row> = known.iter().filter(is_whole).collect();
        let mut orders: Vec<Order> = Vec::with_capacity(known.len());
        let mut size = held;
        for known in known.chunks(HELD_AT_ONCE) {
            let streams = known.iter().map(|row| text(row, "id").map(record_stream));
            let streams: Vec<String> = streams.collect::<Result<_, Failed>>()?;
            let streams: Vec<&str> = streams.iter().map(String::as_str).collect();
            let streams = streams.as_slice();
            let of = [texts(&streams)];
            let found = read(self.db, HISTORIES, &of, |events| {
                let mut histories = by_stream(events)?;
                let mut found = Vec::with_capacity(known.len());
                for row in known {
                    let id = text(row, "id")?;
                    let events = histories.remove(&record_stream(id)).unwrap_or_default();
                    if has_gap(&events) {
                        return Err(unread());
                    }
                    let tenant = row.get("tenant_id").unwrap_or(&Value::Null);
                    let has = |kind: &str| {
                        let mut events = events.iter();
                        events.any(|event| said(event, "event_type") == Ok(kind))
                    };
                    if let Some(record) = record(seller, tenant, id, &events, &SENT) {
                        found.push(Order {
                            record,
                            is_labeled: has(LABELED),
                            is_dispatched: has(DISPATCHED),
                        });
                    }
                }
                Ok(found)
            });
            let found: Vec<Order> = found.await?;
            let long = found.iter().map(|order| order.record.to_string().len());
            size += long.sum::<usize>();
            self.keeps(KEPT * size).await?;
            orders.extend(found);
        }
        Ok(orders)
    }

    /// The address the marketplace gives for each order now, with when it was received. An order whose
    /// address cannot be read is left out, and holds up none of another connection. None where a channel
    /// keeps the addresses itself, and has to be asked.
    async fn market<'o>(
        &self,
        orders: &'o [Order],
    ) -> Option<HashMap<&'o str, (Value, Option<String>)>> {
        let mut market = HashMap::new();
        let mut asked: HashMap<&str, Vec<(&str, &str)>> = HashMap::new();
        for order in orders {
            let of = |name: &str| order.record[name].as_str().unwrap_or_default();
            let recorded = &order.record["shipTo"];
            if is_truthy(recorded) {
                market.insert(order.id(), (recorded.clone(), None));
            } else if of("label") != "channel" {
                let own = asked.entry(of("connectionId")).or_default();
                own.push((order.id(), of("externalOrderReference")));
            }
        }
        for (connection, orders) in asked {
            let references: Vec<&str> = orders.iter().map(|(_, reference)| *reference).collect();
            let channels = &self.sources.channels;
            let kept = addresses(channels, self.seller(), connection, &references).await;
            let Some(kept) = known(kept, "addresses") else {
                continue;
            };
            for ((id, _), kept) in orders.into_iter().zip(kept?) {
                if let Some(Kept { address, received }) = kept {
                    market.insert(id, (address, Some(received)));
                }
            }
        }
        Some(market)
    }

    /// `addressed`. None where only the TypeScript API can ask a channel for an address.
    async fn addressed(&self, orders: &[Order]) -> Result<Option<Addressed>, Failed> {
        let Some(mut market) = self.market(orders).await else {
            return Ok(None);
        };
        let ids = orders.iter().flat_map(Order::places);
        let ids: HashSet<&str> = ids.collect();
        let ids: Vec<&str> = ids.into_iter().collect();
        let binds = [Bind::Texts(&ids), Bind::Text(self.seller())];
        let origins = values(&self.sources.inventory, ORIGINS, &binds).await;
        let ship_to = ShipTo {
            sources: self.sources,
            labels: self.labels,
        };
        let correctable = orders.iter().filter(|order| is_correctable(&order.record));
        let correctable: Vec<&str> = correctable.map(Order::id).collect();
        let corrections = ship_to.corrections(&correctable).await?;
        let mut places = HashMap::with_capacity(orders.len());
        for order in orders {
            let id = order.id();
            let (given, received) = market.remove(id).unzip();
            let phone = given.as_ref().map(|given| &given["phone"]);
            let mut place = Place {
                phone: phone.filter(|phone| is_truthy(phone)).cloned(),
                address: given.unwrap_or_default(),
                ..Place::default()
            };
            let correction = corrections.kept.get(id);
            let chosen = correction.and_then(|it| Some((it, it.address.as_ref()?)));
            place.corrected = chosen.map(|(_, address)| address.told());
            if corrections.lapsed.contains(id) {
                place.address = Value::Null;
            } else if let Some((correction, address)) = chosen.filter(|_| !place.address.is_null())
            {
                let given = Address::read(&place.address).ok_or_else(unread)?;
                let market = Market {
                    address: given,
                    received: received.flatten(),
                };
                match Worth::of(correction, address, &market) {
                    Worth::Stands => place.address = called(&address.told(), place.phone.as_ref()),
                    Worth::Settled => place.is_settled = true,
                    Worth::Outdated => {
                        place.address = Value::Null;
                        place.is_changed = true;
                    }
                }
                if !place.is_changed {
                    ship_to.renew(id, correction, &market).await;
                }
            }
            places.insert(id.to_owned(), place);
        }
        Ok(Some(Addressed {
            origins: known(origins, "origins"),
            places,
        }))
    }

    /// `findCards`, of what is linked to stock.
    async fn cards(&self, orders: &[Order]) -> Cards {
        let seller = self.seller();
        let lines = orders.iter().flat_map(|order| {
            let lines = order.lines().iter();
            lines.map(move |line| (line, sold(seller, &order.record, line)))
        });
        let lines = lines.filter(|(line, _)| !line["productId"].is_null());
        let lines: Vec<(&Value, Option<Product>)> = lines.collect();
        let mut cards = Cards::default();
        let products = lines.iter().filter_map(|(_, product)| product.clone());
        let products: HashSet<Product> = products.collect();
        let found = details(self.sources, seller, &products).await;
        let Some(found) = known(found, "cards") else {
            cards.is_incomplete = true;
            return cards;
        };
        cards.products = found;
        // The order still names the item, which has one set and number whichever of its products sold.
        let rest = lines.iter().filter(|(_, product)| {
            let product = product.as_ref();
            !product.is_some_and(|product| cards.products.contains_key(product))
        });
        let items = rest.filter_map(|(line, _)| line["catalogItemId"].as_str());
        let items: HashSet<&str> = items.collect();
        let items: Vec<&str> = items.into_iter().collect();
        match known(sets(&self.sources.catalog, &items).await, "sets") {
            Some(sets) => cards.sets = sets,
            None => cards.is_incomplete = true,
        }
        cards
    }

    /// `readChannelPackageStates`: how these packages stand, from their own events.
    async fn stands(&self, batch: &Batch) -> Result<HashMap<String, Stands>, Failed> {
        let streams = batch.packages.iter().map(package_id).map(package_stream);
        let streams: Vec<String> = streams.collect();
        let streams: Vec<&str> = streams.iter().map(String::as_str).collect();
        let streams = streams.as_slice();
        let of: [Param<'_>; 1] = [texts(&streams)];
        let stands = read(self.db, HISTORIES, &of, |events| {
            let mut found: HashMap<String, Stands> = HashMap::new();
            for event in &events {
                let data = payload(event);
                let id = data["packageId"].as_str().ok_or_else(unread)?;
                let after = Stands::after(found.remove(id), text(event, "event_type")?, data);
                found.insert(id.to_owned(), after.ok_or_else(unread)?);
            }
            Ok::<_, Failed>(found)
        });
        stands.await
    }

    /// What the labels of a batch are planned with again. A package that names its own sender needs only the
    /// addresses, so the rest is read for a batch that was confirmed before they did.
    async fn plans(&self, batch: &Batch, orders: &[Order], now: &Addressed) -> label_plan::Sources {
        let mut plans = label_plan::Sources {
            policy: None,
            measures: None,
            origins: now.origins.clone(),
        };
        let mut packages = batch.packages.iter();
        let is_named = |package: &Package| package.stored.get("sender").is_some_and(is_truthy);
        if packages.all(is_named) {
            return plans;
        }
        let at = time();
        let rows = all(&self.sources.ordering, POLICY, &[Bind::Text(&at)]).await;
        plans.policy = known(rows, "policy").and_then(|rows| {
            let stored = rows.first().and_then(|row| row.get("payload"));
            Policy::stored(stored.filter(|stored| !stored.is_null())).ok()
        });
        let lines = orders.iter().flat_map(Order::lines);
        let products = lines.filter_map(|line| line["productId"].as_str());
        let products: HashSet<&str> = products.collect();
        let products: Vec<&str> = products.into_iter().collect();
        let measures = values(&self.sources.catalog, MEASURES, &[Bind::Texts(&products)]).await;
        plans.measures = known(measures, "measures");
        plans
    }

    /// `documents`: a confirmed batch's slips in the order of its packages, and the sheets its labels print
    /// on. A package whose orders can no longer be read has no slip.
    pub async fn documents(&self, batch: &Batch) -> Result<Answer, Failed> {
        let records = batch.packages.iter().flat_map(|package| &package.orders);
        let records: Vec<&str> = records.map(|(record, _)| record.as_str()).collect();
        let orders = self.orders(batch.size, &records).await?;
        let Some(now) = self.addressed(&orders).await? else {
            return Ok(Answer::relayed());
        };
        let told = self.told(batch, None).await?;
        let told = told["packages"].as_array().ok_or_else(unread)?;
        // The purchases keep the mode each label was bought in, and a test label never ships.
        let purchases = self.purchases(batch).await?;
        let cards = self.cards(&orders).await;
        let stands = self.stands(batch).await?;
        let slips = Slips {
            batch,
            seller: self.seller(),
            mode: self.labels.mode,
            orders: orders.iter().map(|order| (order.id(), order)).collect(),
            plans: self.plans(batch, &orders, &now).await,
            now: &now,
            cards: &cards,
            stands: &stands,
            purchases: &purchases,
            preferences: Preferences::stored(batch.of("preferences")),
        };
        let packages = batch.packages.iter().zip(told).enumerate();
        let packages = packages.filter_map(|(at, (package, told))| slips.slip(at, package, told));
        let packages: Vec<Value> = packages.collect();
        // Only a real label is ready to ship. One a later purchase replaces is not: it keeps its own link,
        // and is left out of the count and the sheets.
        let is_ready = |slip: &&Value| {
            let others = ["testLabel", "replaced", "replacing"];
            slip.get("labelUrl").is_some() && others.iter().all(|name| slip.get(*name).is_none())
        };
        let labels = packages.iter().filter(is_ready).count();
        let tests = packages.iter().filter(|slip| slip["testLabel"] == true);
        let omitted = batch.packages.len() - packages.len();
        let is_unmarked = |order: &&Value| {
            let state = order["channel"]["state"].as_str();
            state.is_some_and(|state| !["sending", "sent"].contains(&state))
        };
        let orders = packages.iter().filter_map(|slip| slip["orders"].as_array());
        let unmarked = orders.flatten().filter(is_unmarked).count();
        let is_real = |package: &Value| {
            let record = package["recordId"].as_str();
            let purchase = record.and_then(|record| purchases.get(record));
            purchase.is_some_and(|purchase| purchase.is_real)
        };
        let mut answer = json!({
            "attempt": batch.of("attempt"),
            "packageCount": batch.packages.len(),
            "labelCount": labels,
            "testLabelCount": tests.count(),
            "labelsReady": omitted == 0 && labels == packages.len(),
            "omittedCount": omitted,
        });
        if cards.is_incomplete {
            answer["cardDetailsIncomplete"] = true.into();
        }
        answer["toMarkShippedCount"] = unmarked.into();
        answer["packages"] = packages.into();
        answer["sheets"] = sheets(told, is_real).into();
        Ok(Answer::ok(answer))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packed(batch: &str, version: i64, mode: &str, packed: i64) -> Value {
        json!({
            "packageId": "a",
            "packageVersion": version,
            "batchId": batch,
            "mode": mode,
            "members": [{
                "recordId": "one",
                "lines": [{"lineId": "x", "quantity": 2, "packedQuantity": packed}],
            }],
        })
    }

    fn after(events: &[(&str, Value)]) -> Option<Stands> {
        events.iter().fold(None, |before, (kind, data)| {
            Stands::after(before, kind, data)
        })
    }

    fn order(id: &str) -> Order {
        Order {
            record: json!({"channelFulfillmentRecordId": id, "providerKey": "ebay"}),
            is_labeled: false,
            is_dispatched: false,
        }
    }

    fn left(state: &str) -> Value {
        json!({
            "packageVersion": 2,
            "occurredAt": "2026-12-01T00:00:00.000Z",
            "trackingIdentifier": "9400",
            "members": [{"recordId": "one", "attemptKey": "first", "state": state}],
        })
    }

    #[test]
    fn a_package_stands_as_its_events_say() {
        let stands = after(&[(PACKED, packed("b", 1, "line", 1))]).unwrap();
        assert_eq!((stands.packing, stands.version), ("packing", 1));
        assert!(stands.on_channel(&order("one")).is_none());
        let stands = after(&[(PACKED, packed("b", 1, "all", 0))]).unwrap();
        assert_eq!(stands.packing, "packed");
        // Another batch starts the package again, unless it left.
        let again = [
            (PACKED, packed("b", 1, "all", 2)),
            (PACKED, packed("c", 2, "line", 1)),
        ];
        let stands = after(&again).unwrap();
        assert_eq!((stands.batch.as_str(), stands.packing), ("c", "packing"));
        assert!(!stands.is_dispatched);
        let sent = [
            (PACKED, packed("b", 1, "all", 2)),
            (LEFT, left("pending")),
            (PACKED, packed("c", 3, "all", 2)),
        ];
        let stands = after(&sent).unwrap();
        assert!(stands.is_dispatched);
        assert_eq!(stands.tracking, "9400");
        assert_eq!(stands.orders[0].1.len(), 1);
        // Nothing happens to a package that was never packed.
        assert!(after(&[(LEFT, left("pending"))]).is_none());
    }

    #[test]
    fn a_channel_is_told_or_says_why_not() {
        const TOLD: &str = "fulfillment.channel-package.write-back-recorded";
        let answer = |key: &str, state: &str, reason: Value| {
            let answer = json!({
                "recordId": "one", "attemptKey": key, "state": state,
                "reason": reason, "packageVersion": 3,
            });
            (TOLD, answer)
        };
        let state = |first: &str, rest: &[(&str, Value)]| {
            let began = [(PACKED, packed("b", 1, "all", 2)), (LEFT, left(first))];
            let stands = after(&[&began[..], rest].concat()).unwrap();
            assert!(stands.on_channel(&order("another")).is_none());
            let told = stands.on_channel(&order("one")).unwrap();
            told["state"].as_str().unwrap().to_owned()
        };
        let retried = json!({"recordId": "one", "attemptKey": "second", "packageVersion": 4});
        assert_eq!(state("pending", &[]), "sending");
        assert_eq!(state("applied", &[]), "sent");
        assert_eq!(state("not-sent", &[]), "manual");
        for (key, to, reason, right) in [
            ("first", "applied", Value::Null, "sent"),
            ("first", "unknown", Value::Null, "check"),
            ("first", "rejected", Value::Null, "refused"),
            ("first", "rejected", "permission-needed".into(), "reconnect"),
            ("first", "rejected", "not-connected".into(), "manual"),
            ("second", "rejected", Value::Null, "sending"),
        ] {
            let answers = [answer(key, to, reason)];
            assert_eq!(state("pending", &answers), right, "{key} {to}");
        }
        let again = [answer("first", "rejected", Value::Null), (RETRIED, retried)];
        assert_eq!(state("pending", &again), "sending");
    }

    #[test]
    fn a_sheet_names_the_same_packages_whatever_was_bought_since() {
        let bought = |n: usize| {
            json!({
                "state": if n == 1 { "waiting" } else { "bought" },
                "void": if n == 2 { "asking" } else { "refused" },
                "replaced": n == 3,
                "replacing": n == 4,
                "labelSize": if n.is_multiple_of(2) { "4x6" } else { "7x3" },
                "real": n != 100,
            })
        };
        let packages: Vec<Value> = (0..150).map(bought).collect();
        let sheets = sheets(&packages, |package| package["real"] == true);
        let told = sheets.iter().map(|sheet| {
            let is = |name: &str| sheet[name].as_u64().unwrap();
            let numbers = [
                is("part"),
                is("count"),
                is("testCount"),
                is("firstPackage"),
                is("lastPackage"),
            ];
            (
                sheet["size"].as_str().unwrap(),
                sheet["mode"].as_str().unwrap(),
                numbers,
            )
        });
        let right = [
            ("4x6", "production", [1, 48, 0, 1, 99]),
            ("4x6", "production", [2, 24, 0, 103, 149]),
            ("4x6", "test", [2, 1, 1, 101, 101]),
            ("7x3", "production", [1, 48, 0, 6, 100]),
            ("7x3", "production", [2, 25, 0, 102, 150]),
        ];
        assert_eq!(told.collect::<Vec<_>>(), right);
        assert!(super::sheets(&[], |_| true).is_empty());
    }

    #[test]
    fn a_line_says_what_is_known_of_its_card() {
        let cards = Cards::default();
        let line = json!({
            "productId": null, "itemTitle": "Umbreon \u{b7} Neo Discovery \u{b7} 13/75", "quantity": 2,
            "listing": {"singleCard": true, "condition": ""},
        });
        let told = cards.line("acc", &json!({}), &line);
        assert_eq!(told["itemTitle"], "Umbreon");
        assert_eq!(told["number"], "13/75");
        assert_eq!(told["condition"], Value::Null);
        assert_eq!(told["quantity"], 2);
        let linked =
            json!({"productId": "p", "catalogItemId": "c", "itemTitle": "As sold", "quantity": 1});
        let told = cards.line("acc", &json!({}), &linked);
        assert_eq!(
            (&told["itemTitle"], &told["setName"]),
            (&"As sold".into(), &Value::Null)
        );
    }
}
