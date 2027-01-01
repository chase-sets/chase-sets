//! The orders of a request about labels, as their records have them, and where they ship between now:
//! `addressed` of `postage.ts`, with what their packages are planned with. An address is in the answer only,
//! never in an event, an error or a log.

use crate::{
    Row,
    label_plan::{self, is_truthy},
    packages::{read, texts},
    pick_list::{DISPATCHED, HELD_AT_ONCE, HISTORIES, LABELED, by_stream, record, record_stream},
    pick_sources::addresses,
    postage::{KEPT, Postage},
    preferences::POLICY,
    recovery::{has_gap, said},
    ship_to::{Address, Correction, Market, ShipTo, Worth, is_correctable},
    text,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Pool, now as time};
use chase_sets_projection_runner::package_plan::Policy;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
/// `getStorageLocation`, of the address each place ships from.
const ORIGINS: &str = "\
SELECT storage_location_id AS id, ship_from_address AS value
FROM inventory_storage_locations
WHERE storage_location_id = ANY($1)
  AND account_id = $2";

/// `listResolvedProductMeasuresByProductIds`: each product from its item's one row, whose id is what the
/// product's id has before its first `::`. A product the row does not list has no measure.
const MEASURES: &str = "\
SELECT
  requested.product_id AS id,
  CASE WHEN jsonb_typeof(shared.measure) = 'object'
    THEN shared.measure
      || jsonb_build_object('productId', requested.product_id, 'selectedOptions', listed.product -> 1)
    ELSE nullif(shared.measure, 'null'::jsonb)
  END AS value
FROM (SELECT DISTINCT unnest($1::text[]) AS product_id) AS requested
JOIN catalog_item_product_measures AS kept
  ON kept.catalog_item_id = split_part(requested.product_id, '::', 1)
CROSS JOIN LATERAL (SELECT kept.products -> requested.product_id AS product OFFSET 0) AS listed
CROSS JOIN LATERAL (SELECT kept.measures -> (listed.product ->> 0)::int AS measure OFFSET 0) AS shared
WHERE listed.product IS NOT NULL";

/// An order as its record has it: `ChannelRecordEntry`.
pub struct Order {
    pub record: Value,
    /// Of the worker that accepted it, which the seller's session need not have.
    pub tenant: String,
    pub version: i64,
    pub is_labeled: bool,
    pub is_dispatched: bool,
}

impl Order {
    pub fn id(&self) -> &str {
        let id = self.record["channelFulfillmentRecordId"].as_str();
        id.unwrap_or_default()
    }

    pub fn lines(&self) -> &[Value] {
        self.record["lines"].as_array().map_or(&[], Vec::as_slice)
    }

    fn places(&self) -> impl Iterator<Item = &str> {
        let origins = self.record["origins"].as_array().into_iter().flatten();
        origins.filter_map(|origin| origin["storageLocationId"].as_str())
    }
}

/// Where an order ships now, as `addressed` finds it.
#[derive(Default)]
pub struct Place {
    pub address: Value,
    /// The buyer's phone number, which only the marketplace has.
    pub phone: Option<Value>,
    /// The address its seller corrected it to.
    pub corrected: Option<Value>,
    /// It ships to that one.
    pub is_corrected: bool,
    /// The marketplace gives another address than the one that was corrected.
    pub is_changed: bool,
    /// The marketplace's address became the corrected one.
    pub is_settled: bool,
    /// The correction was deleted when its time ran out.
    pub is_lapsed: bool,
    /// The channel says that it is no longer ready to be shipped.
    pub is_on_hold: bool,
    /// Which correction it was read with, where it may have one: empty for none.
    pub stamp: Option<String>,
}

/// An address with a phone number, where one is known.
pub fn called(address: &Value, phone: Option<&Value>) -> Value {
    let mut address = address.clone();
    if let Some(phone) = phone {
        address["phone"] = phone.clone();
    }
    address
}

/// An address, with when the marketplace's read of it was received where it has such a read.
pub type Given = (Value, Option<String>);

/// Where the orders of a request ship between now.
pub struct Addressed {
    /// The address each stock location ships from now. None where they cannot be read: the orders then keep
    /// the ones they arrived with.
    pub origins: Option<HashMap<String, Value>>,
    pub places: HashMap<String, Place>,
}

impl Addressed {
    /// An order as it ships now, to this address.
    pub fn order(&self, order: &Order, address: Value) -> Value {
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
pub fn known<T>(found: Result<T, Failed>, what: &str) -> Option<T> {
    found
        .inspect_err(
            |error| tracing::warn!(%error, what, "What labels need could not all be read."),
        )
        .ok()
}

impl Postage<'_> {
    /// `readChannelRecords` of these records, which are the seller's: those to which nothing happened but
    /// what is `known`. `held` is what is kept beside them.
    pub async fn orders(
        &self,
        held: usize,
        records: &[&Row],
        known: &[&str],
    ) -> Result<Vec<Order>, Failed> {
        let seller = self.seller();
        let mut orders: Vec<Order> = Vec::with_capacity(records.len());
        let mut size = held;
        for records in records.chunks(HELD_AT_ONCE) {
            let streams = records.iter().map(|row| text(row, "id").map(record_stream));
            let streams: Vec<String> = streams.collect::<Result<_, Failed>>()?;
            let streams: Vec<&str> = streams.iter().map(String::as_str).collect();
            let streams = streams.as_slice();
            let of = [texts(&streams)];
            let found = read(self.db, HISTORIES, &of, |events| {
                let mut histories = by_stream(events)?;
                let mut found = Vec::with_capacity(records.len());
                for row in records {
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
                    if let Some(record) = record(seller, tenant, id, &events, known) {
                        found.push(Order {
                            record,
                            tenant: tenant.as_str().ok_or_else(unread)?.to_owned(),
                            // None is missing, so there are as many as the last one says.
                            version: events.len() as i64,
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

    /// The address the marketplace gives for each order now, with when it was received, or none for one
    /// that is no longer to be shipped. An order whose address cannot be read is left out, and holds up none
    /// of another connection. None at all where a channel keeps the addresses itself, and has to be asked.
    pub async fn market<'o>(&self, orders: &'o [Order]) -> Option<HashMap<&'o str, Option<Given>>> {
        let mut market = HashMap::new();
        let mut asked: HashMap<&str, Vec<(&str, &str)>> = HashMap::new();
        for order in orders {
            let of = |name: &str| order.record[name].as_str().unwrap_or_default();
            let recorded = &order.record["shipTo"];
            if is_truthy(recorded) {
                market.insert(order.id(), Some((recorded.clone(), None)));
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
                market.insert(id, kept.map(|kept| (kept.address, Some(kept.received))));
            }
        }
        Some(market)
    }

    /// `addressed`. None where only the TypeScript API can ask a channel for an address.
    pub async fn addressed(&self, orders: &[Order]) -> Result<Option<Addressed>, Failed> {
        let Some(mut market) = self.market(orders).await else {
            return Ok(None);
        };
        let ids = orders.iter().flat_map(Order::places);
        let ids: HashSet<&str> = ids.collect();
        let ids: Vec<&str> = ids.into_iter().collect();
        let origins = self.origins(&ids).await;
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
            let known = market.remove(id);
            let is_on_hold = matches!(known, Some(None));
            let (given, received) = known.flatten().unzip();
            let phone = given.as_ref().map(|given| &given["phone"]);
            let mut place = Place {
                is_on_hold,
                is_lapsed: corrections.lapsed.contains(id),
                phone: phone.filter(|phone| is_truthy(phone)).cloned(),
                address: given.unwrap_or_default(),
                ..Place::default()
            };
            let correction = corrections.kept.get(id);
            if is_correctable(&order.record) {
                place.stamp = Some(correction.map(Correction::stamp).unwrap_or_default());
            }
            let chosen = correction.and_then(|it| Some((it, it.address.as_ref()?)));
            place.corrected = chosen.map(|(_, address)| address.told());
            if place.is_lapsed {
                place.address = Value::Null;
            } else if let Some((correction, address)) = chosen.filter(|_| !place.address.is_null())
            {
                let given = Address::read(&place.address).ok_or_else(unread)?;
                let market = Market {
                    address: given,
                    received: received.flatten(),
                };
                match Worth::of(correction, address, &market) {
                    Worth::Stands => {
                        place.address = called(&address.told(), place.phone.as_ref());
                        place.is_corrected = true;
                    }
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

    /// The address each of these stock locations ships from now.
    pub async fn origins(&self, ids: &[&str]) -> Result<HashMap<String, Value>, Failed> {
        let binds = [Bind::Texts(ids), Bind::Text(self.seller())];
        values(&self.sources.inventory, ORIGINS, &binds).await
    }

    /// What the packages of these orders are planned with.
    pub async fn plans(&self, orders: &[Order], now: &Addressed) -> label_plan::Sources {
        let at = time();
        let rows = all(&self.sources.ordering, POLICY, &[Bind::Text(&at)]).await;
        let policy = known(rows, "policy").and_then(|rows| {
            let stored = rows.first().and_then(|row| row.get("payload"));
            Policy::stored(stored.filter(|stored| !stored.is_null())).ok()
        });
        let lines = orders.iter().flat_map(Order::lines);
        let products = lines.filter_map(|line| line["productId"].as_str());
        let products: HashSet<&str> = products.collect();
        let products: Vec<&str> = products.into_iter().collect();
        let measures = values(&self.sources.catalog, MEASURES, &[Bind::Texts(&products)]).await;
        label_plan::Sources {
            policy,
            measures: known(measures, "measures"),
            origins: now.origins.clone(),
        }
    }
}
