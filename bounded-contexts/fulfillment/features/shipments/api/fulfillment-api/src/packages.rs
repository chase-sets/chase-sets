//! Packs and sends off the packages of a label batch that was bought: `package-route.ts`, `packages.ts`
//! and, of `postage.ts`, what they read of a batch. Nothing here asks a carrier or a provider.

use crate::{
    Row,
    package::{
        Bought, DISPATCHED, Fault, GONE, Label, Moment, PACKED, Package, Packing, RETRY_QUEUED,
        Refused, Why,
    },
    pick_list::{self, HELD_AT_ONCE, HISTORIES, SENT, by_stream, record_stream},
    pick_sources::safe,
    recovery::{HISTORY, has_gap, hex, payload, said},
    setup::acting_for,
    text,
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce, rows::unread};
use chase_sets_event_store::{
    self as store, Append, Context, DbError, Expected, NewEvent, Param, Pool, Session, StoreError,
    Type, append_all, column, now, room,
};
use chase_sets_projection_runner::postgres::row::node_row;
use futures_util::{StreamExt, stream};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::atomic::{AtomicUsize, Ordering},
};

/// The seller's records among these, and which of them were at most labelled and sent off.
const RECORDS: &str = "\
SELECT channel_fulfillment_record_id AS id, tenant_id, NOT EXISTS (
    SELECT 1 FROM event_store_events AS event
    WHERE event.stream_id = 'fulfillment.channel-fulfillment-record-' || channel_fulfillment_record_id
      AND event.event_type NOT IN (
        'fulfillment.channel-fulfillment-record.created',
        'fulfillment.channel-fulfillment-record.snapshot-part',
        'fulfillment.channel-fulfillment-record.label-attached',
        'fulfillment.channel-fulfillment-record.dispatched'
      )
  ) AS is_whole
FROM fulfillment_channel_fulfillment_record_tenant_resolutions
WHERE seller_account_id = $1
  AND status = 'resolved'
  AND tenant_id IS NOT NULL
  AND channel_fulfillment_record_id = ANY($2)";

/// `resolvedSubjectAuthoritySql`, of a channel's order.
macro_rules! resolved {
    ($sql:literal) => {
        concat!(
            $sql,
            "
  AND EXISTS (
    SELECT 1 FROM fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
    WHERE authority.channel_fulfillment_record_id = operation.subject_id
      AND authority.status = 'resolved'
      AND authority.tenant_id = operation.tenant_id
      AND authority.seller_account_id = operation.seller_account_id
  )"
        )
    };
}

/// `findPostageOperationsByDigests`, of the labels that were bought and not given up.
const LABELS: &str = resolved!(
    "SELECT key_digest, subject_id, operation_id, provider_mode, provider_result_json AS label
FROM fulfillment_postage_label_operations AS operation
WHERE tenant_id = $1
  AND seller_account_id = $2
  AND subject_kind = 'channel-fulfillment-record'
  AND key_digest = ANY($3)
  AND status = 'effect-applied'"
);

/// `findActivePostagePurchases`, of those that replace another label.
const REPLACED: &str = resolved!(
    "SELECT request_json->>'replaces' AS replaced
FROM fulfillment_postage_label_operations AS operation
WHERE seller_account_id = $1
  AND subject_kind = 'channel-fulfillment-record'
  AND subject_id = ANY($2)
  AND operation_kind = 'purchase-usps-label'
  AND status IN ('reserved', 'invoking', 'ambiguous', 'provider-succeeded', 'effect-applied')
  AND jsonb_typeof(request_json->'replaces') = 'string'"
);

/// `lockShippableChannelLabel`: the label, held until the transaction ends.
const LOCK: &str = "\
SELECT operation_id, subject_id
FROM fulfillment_postage_label_operations
WHERE tenant_id = $1
  AND seller_account_id = $2
  AND key_digest = $3
  AND subject_kind = 'channel-fulfillment-record'
  AND operation_kind = 'purchase-usps-label'
  AND status = 'effect-applied'
FOR UPDATE";
const VOIDED: &str = "\
SELECT 1
FROM fulfillment_postage_label_operations
WHERE tenant_id = $1
  AND seller_account_id = $2
  AND key_digest = $3
  AND status <> 'failed-safe'";
const REPLACES: &str = "\
SELECT 1
FROM fulfillment_postage_label_operations
WHERE tenant_id = $1
  AND seller_account_id = $2
  AND subject_kind = 'channel-fulfillment-record'
  AND subject_id = $3
  AND operation_kind = 'purchase-usps-label'
  AND status IN ('reserved', 'invoking', 'ambiguous', 'provider-succeeded', 'effect-applied')
  AND request_json->>'replaces' = $4
LIMIT 1";

const CONFIRMED: &str = "fulfillment.channel-postage-batch.confirmed";
const CONFIRMED_IN_PARTS: &str = "fulfillment.channel-postage-batch.confirmed-in-parts";
const CONFIRMED_PART: &str = "fulfillment.channel-postage-batch.confirmed-part";
const CONFIRMED_ANOTHER: &str = "fulfillment.channel-postage-batch.confirmed-another";

/// `maxPostageOrders`
const MOST_PACKAGES: usize = 500;
/// How many packages are sent off at once.
const AT_ONCE: usize = 4;
/// How often a package is looked at: before it is sent, and after each time something else came first.
const LOOKS: usize = 3;
/// What each byte of an order's record comes to in its package. It is less than it counts for while it is
/// read, so there is room left for the few rows each package is sent with.
const KEPT: usize = 2;

/// `IncompletePostageConfirmationError`
const INCOMPLETE: Refused = (Why::Other, "A confirmed postage batch is missing a part.");
const NOT_FOUND: Refused = (Why::Other, "package_not_found");
const STALE: Refused = (Why::Other, "stale_package");
const EXISTS: Refused = (Why::Other, "Expected no stream but stream already exists.");
const MOVED: Refused = (
    Why::Other,
    "Expected stream version does not match current version.",
);

/// Why a package was left as it is.
#[derive(Debug)]
enum Stop {
    Refused(Refused),
    /// Something else was recorded on one of its streams first.
    Overtaken,
    Failed(Failed),
}

impl From<Refused> for Stop {
    fn from(why: Refused) -> Self {
        Self::Refused(why)
    }
}

impl From<Fault> for Stop {
    fn from(why: Fault) -> Self {
        match why {
            Fault::Refused(why) => Self::Refused(why),
            Fault::Failed(why) => Self::Failed(why),
        }
    }
}

impl From<Failed> for Stop {
    fn from(why: Failed) -> Self {
        Self::Failed(why)
    }
}

impl From<DbError> for Stop {
    fn from(why: DbError) -> Self {
        Self::Failed(why.into())
    }
}

impl From<StoreError> for Stop {
    fn from(why: StoreError) -> Self {
        match why {
            StoreError::Conflict => Self::Overtaken,
            why => Self::Failed(why.into()),
        }
    }
}

const CHANGED: &str = "changed";

impl Stop {
    /// `leftReason`
    fn left(self) -> Result<&'static str, Failed> {
        match self {
            Self::Overtaken | Self::Refused((Why::NoLabel, _)) => Ok(CHANGED),
            Self::Refused((Why::Short, _)) => Ok("short"),
            Self::Refused((Why::TestLabel, _)) => Ok("test-label"),
            Self::Refused((Why::NoTracking, _)) => Ok("no-tracking"),
            why => Err(why.thrown()),
        }
    }

    /// What the TypeScript throws where nobody catches it.
    fn thrown(self) -> Failed {
        match self {
            Self::Refused((_, why)) => Failed(why.into()),
            Self::Overtaken => Failed(MOVED.1.into()),
            Self::Failed(why) => why,
        }
    }
}

/// A package as a seller confirmed it.
#[derive(Debug, PartialEq)]
struct Planned {
    id: String,
    /// Its first order, which its label is bought for.
    record: String,
    tenant: String,
    is_letter: bool,
    orders: Vec<String>,
}

impl Planned {
    /// `normalizedBatch`, of one package.
    fn read(package: &Value) -> Option<Self> {
        let of = |from: &Value, name: &str| from[name].as_str().map(str::to_owned);
        let ids = |orders: &Value| -> Option<Vec<String>> {
            let orders = orders.as_array()?.iter();
            orders.map(|order| of(order, "recordId")).collect()
        };
        let record = of(package, "recordId")?;
        let orders = if package["others"].is_null() {
            let whole = ids(&package["orders"]).filter(|ids| !ids.is_empty());
            whole.unwrap_or_else(|| vec![record.clone()])
        } else {
            let mut orders = vec![record.clone()];
            orders.extend(ids(&package["others"])?);
            orders
        };
        let named = of(package, "packageId").filter(|id| !id.is_empty());
        Some(Self {
            id: named.unwrap_or_else(|| record.clone()),
            tenant: of(package, "tenantId")?,
            is_letter: package["mailpiece"] == "letter",
            record,
            orders,
        })
    }
}

/// The orders and the packages of a confirmed batch.
#[derive(Debug, Default, PartialEq)]
struct Batch {
    records: Vec<String>,
    packages: Vec<Planned>,
}

/// The batch its events confirm: `readConfirmation` and `joinedConfirmation`. None where it is not this
/// seller's.
fn batch(events: &[Row], context: &Context) -> Result<Option<Batch>, Stop> {
    let is = |event: &Row, kinds: &[&str]| {
        said(event, "event_type").is_ok_and(|kind| kinds.contains(&kind))
    };
    let begins = [CONFIRMED, CONFIRMED_IN_PARTS, CONFIRMED_ANOTHER];
    let Some(first) = events.iter().find(|event| is(event, &begins)) else {
        return Ok(None);
    };
    let is_own = text(first, "for_account_id")? == context.for_account_id
        && text(first, "tenant_id")? == context.tenant_id;
    if !is_own {
        return Ok(None);
    }
    let head = payload(first);
    let parts = events.iter().filter(|event| is(event, &[CONFIRMED_PART]));
    let parts = parts.map(payload);
    let parts = parts.filter(|part| part["batch"] == head["batch"]);
    let mut parts: Vec<_> = parts.map(|part| (safe(&part["part"]), part)).collect();
    parts.sort_by_key(|(at, _)| *at);
    let announced = head.get("parts");
    let count = if is(first, &[CONFIRMED_IN_PARTS]) {
        announced.and_then(safe)
    } else {
        announced.is_none().then_some(1)
    };
    let is_whole = count == Some(parts.len() as i64 + 1)
        && (1..).zip(&parts).all(|(at, (part, _))| *part == Some(at));
    if !is_whole {
        return Err(INCOMPLETE.into());
    }
    let mut whole = Batch::default();
    for part in std::iter::once(head).chain(parts.into_iter().map(|(_, part)| part)) {
        for record in part["recordIds"].as_array().ok_or_else(unread)? {
            let record = record.as_str().ok_or_else(unread)?;
            whole.records.push(record.to_owned());
        }
        for package in part["packages"].as_array().ok_or_else(unread)? {
            let package = Planned::read(package).ok_or_else(unread)?;
            whole.packages.push(package);
        }
    }
    Ok(Some(whole))
}

/// `postageBatchId`
fn batch_id(seller: &str, attempt: &str) -> String {
    let digest = hex(format!("channel-postage-batch/v1\n{seller}\n{attempt}"));
    format!("cpb_{digest}")
}

/// `packageKeyDigest`
fn label_key(batch: &str, record: &str) -> String {
    hex(format!("channel-postage-package/v1\n{batch}\n{record}"))
}

fn package_stream(id: &str) -> String {
    format!("fulfillment.channel-package-{id}")
}
/// `channelLabelVoidDigest`
fn void_key(purchase: &str) -> String {
    hex(format!("channel-postage-void/v1\n{purchase}"))
}

/// A label that was bought.
struct Purchase {
    id: String,
    label: Option<Label>,
}

impl Purchase {
    /// What `progress` and `boughtPackage` keep of a label.
    fn read(row: &Row, is_letter: bool) -> Result<Self, Failed> {
        let bought = row.get("label").unwrap_or(&Value::Null);
        let of = |name: &str| bought[name].as_str().map(str::to_owned);
        let named = |name: &str| of(name).filter(|text| !text.is_empty());
        let is_test = text(row, "provider_mode")? != "production";
        Ok(Self {
            id: text(row, "operation_id")?.to_owned(),
            label: named("providerLabelId").map(|reference| Label {
                is_test,
                reference,
                // A letter's barcode is never shown as tracking.
                tracking: named("trackingIdentifier").filter(|_| !is_letter),
                tracking_url: of("publicTrackingUrl"),
                carrier: named("carrierName"),
            }),
        })
    }
}

/// An order of a package, as its record stands.
struct Order {
    id: String,
    tenant: String,
    version: i64,
    is_dispatched: bool,
}

/// A package with its label, whose every order can still be read.
struct Loaded {
    package: Package,
    version: i64,
    /// The name of its label's purchase.
    label: String,
    orders: Vec<Order>,
    /// A later purchase replaces its label: one that stands, or one nobody knows the outcome of yet.
    is_replaced: bool,
    /// How long the records of its orders are.
    size: usize,
}

/// What became of a package that was to be sent.
enum Sent {
    /// It left, now or before.
    Shipped,
    Left(&'static str),
    /// Something else came first. It may be sent once more where that was recorded on its streams.
    Changed {
        is_overtaken: bool,
    },
}

fn texts<'a>(texts: &'a &[&str]) -> Param<'a> {
    (texts, Type::TEXT_ARRAY)
}

/// The rows of one statement as Node has them.
fn named(rows: Vec<store::Row>) -> Result<Vec<Row>, Failed> {
    let rows = rows.into_iter();
    rows.map(|row| node_row(&row).map_err(|_| unread()))
        .collect()
}

/// What `make` reads from the rows of one statement. They count towards what the host's requests may
/// hold until then and no longer, because a batch may be read more than once.
async fn read<T, E: From<Failed> + From<DbError>>(
    db: &Pool,
    sql: &str,
    params: &[Param<'_>],
    make: impl FnOnce(Vec<Row>) -> Result<T, E>,
) -> Result<T, E> {
    let mut session = db.session().await?;
    let made = session.query_into(sql, params, |rows| make(named(rows)?));
    made.await?
}

/// Packages of one batch, for the seller who confirmed it.
struct Work<'a> {
    db: &'a Pool,
    context: &'a Context,
    attempt: &'a str,
    /// What the packages it holds count for.
    kept: AtomicUsize,
}

impl Work<'_> {
    /// The named packages of the batch that have a label.
    async fn load(&self, ids: &[&str]) -> Result<HashMap<String, Loaded>, Stop> {
        let (db, seller) = (self.db, self.context.for_account_id.as_str());
        let name = batch_id(seller, self.attempt);
        let stream = format!("fulfillment.channel-postage-batch-{name}");
        let of: [Param<'_>; 1] = [(&stream, Type::TEXT)];
        let batch = read(db, HISTORY, &of, |events| {
            if has_gap(&events) {
                return Err(unread().into());
            }
            batch(&events, self.context)
        });
        let mut loaded = HashMap::new();
        let Some(batch) = batch.await? else {
            return Ok(loaded);
        };
        let records: Vec<&str> = batch.records.iter().map(String::as_str).collect();
        let all = records.as_slice();
        let binds: [Param<'_>; 2] = [(&seller, Type::TEXT), texts(&all)];
        let tenants = read(db, RECORDS, &binds, |rows| {
            let of = |row: &Row| {
                let is_whole = row.get("is_whole") == Some(&Value::Bool(true));
                let tenant = text(row, "tenant_id")?.to_owned();
                Ok((text(row, "id")?.to_owned(), (tenant, is_whole)))
            };
            rows.iter().map(of).collect::<Result<HashMap<_, _>, Stop>>()
        });
        let tenants = tenants.await?;
        // Every order of a batch has to be the seller's still.
        if !records.iter().all(|id| tenants.contains_key(*id)) {
            return Ok(loaded);
        }
        let mut wanted = batch.packages;
        wanted.retain(|package| ids.contains(&package.id.as_str()));
        let labels = self.labels(&name, &wanted).await?;
        wanted.retain(|package| labels.contains_key(&package.record));
        if wanted.is_empty() {
            return Ok(loaded);
        }
        let replaced = self.replaced(&labels).await?;
        let mut size = 0;
        for wanted in wanted.chunks(HELD_AT_ONCE) {
            let orders = wanted.iter().flat_map(|package| &package.orders);
            let packages = wanted.iter().map(|package| package_stream(&package.id));
            let streams = orders.map(|id| record_stream(id)).chain(packages);
            let streams: HashSet<String> = streams.collect();
            let streams: Vec<&str> = streams.iter().map(String::as_str).collect();
            let streams = streams.as_slice();
            let of = [texts(&streams)];
            let packages = read(db, HISTORIES, &of, |events| {
                let histories = by_stream(events)?;
                if histories.values().any(|events| has_gap(events)) {
                    return Err(unread().into());
                }
                let packages = wanted.iter().map(|planned| {
                    let purchase = &labels[&planned.record];
                    let package = self.package(&name, planned, purchase, &tenants, &histories)?;
                    Ok(package.map(|package| Loaded {
                        is_replaced: replaced.contains(&purchase.id),
                        ..package
                    }))
                });
                packages.collect::<Result<Vec<_>, Stop>>()
            });
            let packages: Vec<Loaded> = packages.await?.into_iter().flatten().collect();
            size += KEPT * packages.iter().map(|package| package.size).sum::<usize>();
            // What is read again takes the place of what was there.
            let more = size.saturating_sub(self.kept.load(Ordering::Relaxed));
            self.kept.fetch_add(more, Ordering::Relaxed);
            room::makes(more).await?;
            loaded.extend(
                packages
                    .into_iter()
                    .map(|package| (package.package.id.clone(), package)),
            );
        }
        Ok(loaded)
    }

    /// A package as its orders and its own events say it is. None where an order cannot be read.
    fn package(
        &self,
        batch: &str,
        planned: &Planned,
        purchase: &Purchase,
        tenants: &HashMap<String, (String, bool)>,
        histories: &HashMap<String, Vec<Row>>,
    ) -> Result<Option<Loaded>, Stop> {
        let seller = self.context.for_account_id.as_str();
        let history = |stream: &str| histories.get(stream).map_or(&[][..], Vec::as_slice);
        let orders: Option<Vec<(Order, Value)>> = planned
            .orders
            .iter()
            .map(|id| {
                let (tenant, is_whole) = tenants.get(id)?;
                let events = history(&record_stream(id));
                let owner = Value::from(tenant.as_str());
                let record = is_whole
                    .then(|| pick_list::record(seller, &owner, id, events, &SENT))
                    .flatten()?;
                let is_dispatched = events
                    .iter()
                    .any(|event| said(event, "event_type") == Ok(pick_list::DISPATCHED));
                let order = Order {
                    id: id.clone(),
                    tenant: tenant.clone(),
                    version: events.len() as i64,
                    is_dispatched,
                };
                Some((order, record))
            })
            .collect();
        let Some(orders) = orders else {
            return Ok(None);
        };
        let (orders, records): (Vec<Order>, Vec<Value>) = orders.into_iter().unzip();
        let size = records.iter().map(|record| record.to_string().len());
        let bought = Bought {
            id: &planned.id,
            batch,
            purchase: &planned.record,
            seller,
            is_letter: planned.is_letter,
            label: purchase.label.clone(),
        };
        let mut package = Package::new(bought, &records)?;
        let events = history(&package_stream(&planned.id));
        for event in events {
            package.apply(text(event, "event_type")?, payload(event))?;
        }
        Ok(Some(Loaded {
            package,
            version: events.len() as i64,
            label: label_key(batch, &planned.record),
            orders,
            is_replaced: false,
            size: size.sum(),
        }))
    }

    /// The labels that were bought for these packages, each by its package's first order.
    async fn labels(
        &self,
        batch: &str,
        packages: &[Planned],
    ) -> Result<HashMap<String, Purchase>, Failed> {
        let mut labels = HashMap::new();
        let tenants: HashSet<&str> = packages.iter().map(|p| p.tenant.as_str()).collect();
        for tenant in tenants {
            let own = packages.iter().filter(|package| package.tenant == tenant);
            let own: HashMap<String, &Planned> = own
                .map(|package| (label_key(batch, &package.record), package))
                .collect();
            let keys: Vec<&str> = own.keys().map(String::as_str).collect();
            let keys = keys.as_slice();
            let seller = &self.context.for_account_id;
            let binds: [Param<'_>; 3] = [(&tenant, Type::TEXT), (seller, Type::TEXT), texts(&keys)];
            let bought = read(self.db, LABELS, &binds, |rows| {
                let mut labels = Vec::with_capacity(rows.len());
                for row in &rows {
                    let package = own[text(row, "key_digest")?];
                    if text(row, "subject_id")? == package.record {
                        let purchase = Purchase::read(row, package.is_letter)?;
                        labels.push((package.record.clone(), purchase));
                    }
                }
                Ok::<_, Failed>(labels)
            });
            labels.extend(bought.await?);
        }
        Ok(labels)
    }

    /// The purchases that a later one of the same orders replaces, or may have.
    async fn replaced(
        &self,
        labels: &HashMap<String, Purchase>,
    ) -> Result<HashSet<String>, Failed> {
        let records: Vec<&str> = labels.keys().map(String::as_str).collect();
        let records = records.as_slice();
        let seller = &self.context.for_account_id;
        let binds: [Param<'_>; 2] = [(seller, Type::TEXT), texts(&records)];
        let replaced = read(self.db, REPLACED, &binds, |rows| {
            let rows = rows.iter();
            rows.map(|row| text(row, "replaced").map(str::to_owned))
                .collect()
        });
        replaced.await
    }

    /// The package a request names, where it still is as the request saw it.
    async fn seen(&self, id: &str, version: i64) -> Result<Loaded, Stop> {
        let loaded = self.load(&[id]).await?.remove(id).ok_or(NOT_FOUND)?;
        if loaded.version == version {
            Ok(loaded)
        } else {
            Err(STALE.into())
        }
    }

    /// Records what was done to a package, and answers the version it has then. The answer to the seller
    /// names no commit: only a command handler's does.
    async fn append(
        &self,
        loaded: &Loaded,
        kind: &'static str,
        payload: Value,
    ) -> Result<i64, Stop> {
        let append = Append {
            stream: &package_stream(&loaded.package.id),
            expected: Expected::Version(loaded.version),
            context: self.context,
            events: &[recorded(kind, payload)],
        };
        match append_all(&mut self.db.session().await?, &[append]).await {
            Ok(stored) => Ok(stored.concat().last().ok_or_else(unread)?.version),
            // What is told is the store's own word for it.
            Err(StoreError::Conflict) if loaded.version == 0 => Err(EXISTS.into()),
            Err(StoreError::Conflict) => Err(MOVED.into()),
            Err(why) => Err(why.into()),
        }
    }

    async fn pack(&self, asked: &Pack<'_>) -> Result<Value, Stop> {
        let loaded = self.seen(asked.id, asked.version).await?;
        let moment = Moment {
            at: &now(),
            version: loaded.version + 1,
        };
        let (_, event) = loaded.package.pack(asked.how, moment)?;
        let version = self.append(&loaded, PACKED, event).await?;
        Ok(json!({ "packageId": asked.id, "version": version, "status": "packed" }))
    }

    async fn retry(&self, id: &str, record: &str, key: &str, version: i64) -> Result<Value, Stop> {
        let loaded = self.seen(id, version).await?;
        let moment = Moment {
            at: &now(),
            version: loaded.version + 1,
        };
        let (version, status, intent) = match loaded.package.retry(record, key, moment)? {
            None => {
                let status = "tracking-retry-already-queued";
                (loaded.version, status, Value::Null)
            }
            Some((event, intent)) => {
                let version = self.append(&loaded, RETRY_QUEUED, event).await?;
                (version, "tracking-retry-queued", intent)
            }
        };
        Ok(json!({
            "packageId": id,
            "recordId": record,
            "version": version,
            "status": status,
            "intent": intent,
        }))
    }
    /// Records that a package left, packed if it was not, and that each of its orders did, unless one
    /// did before: an order is marked shipped once, by its first package to leave. All of it is recorded
    /// or nothing, and only while the label stands.
    async fn send(&self, loaded: &Loaded, at: &str) -> Result<(), Stop> {
        let mut version = loaded.version + 1;
        let mut events = Vec::with_capacity(2);
        let mut package = loaded.package.clone();
        if !package.is_packed {
            let (packed, event) = package.pack(Packing::All, Moment { at, version })?;
            package = packed;
            version += 1;
            events.push(recorded(PACKED, event));
        }
        let event = package.dispatch(self.attempt, Moment { at, version })?;
        events.push(recorded(DISPATCHED, event));
        let stream = package_stream(&package.id);
        let mut streams = vec![(stream, loaded.version, self.context.clone(), events)];
        for order in loaded.orders.iter().filter(|order| !order.is_dispatched) {
            let context = Context {
                tenant_id: order.tenant.clone(),
                ..self.context.clone()
            };
            let event = recorded(pick_list::DISPATCHED, package.left(&order.id, at));
            let stream = record_stream(&order.id);
            streams.push((stream, order.version, context, vec![event]));
        }
        let appends: Vec<Append<'_>> = streams
            .iter()
            .map(|(stream, version, context, events)| Append {
                stream,
                expected: Expected::Version(*version),
                context,
                events,
            })
            .collect();
        let mut session = self.db.session().await?;
        session.begin().await?;
        let sent = async {
            if !self.is_shippable(&mut session, loaded).await? {
                return Err(Stop::from(GONE));
            }
            append_all(&mut session, &appends).await?;
            Ok(())
        };
        if let Err(why) = sent.await {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            return Err(why);
        }
        Ok(session.commit().await?)
    }

    /// `lockShippableChannelLabel`. What replaces or voids a label takes the same lock first, so what was
    /// committed before is seen, and nothing else is until this transaction ends. No row is kept, so
    /// that who holds the label hardly ever waits for room.
    async fn is_shippable(&self, session: &mut Session, loaded: &Loaded) -> Result<bool, Stop> {
        fn bind(text: &String) -> Param<'_> {
            (text, Type::TEXT)
        }
        let tenant = &loaded.orders.first().ok_or_else(unread)?.tenant;
        let seller = &self.context.for_account_id;
        let binds = [bind(tenant), bind(seller), bind(&loaded.label)];
        let label = session.query_into(LOCK, &binds, |labels| {
            let label = labels.first();
            label.map(|label| {
                Ok::<(String, String), DbError>((column(label, 0)?, column(label, 1)?))
            })
        });
        let Some((purchase, record)) = label.await?.transpose()? else {
            return Ok(false);
        };
        let is_none = |rows: Vec<store::Row>| rows.is_empty();
        let key = void_key(&purchase);
        let binds = [bind(tenant), bind(seller), bind(&key)];
        if !session.query_into(VOIDED, &binds, is_none).await? {
            return Ok(false);
        }
        let binds = [bind(tenant), bind(seller), bind(&record), bind(&purchase)];
        Ok(session.query_into(REPLACES, &binds, is_none).await?)
    }

    /// Sends one package off, where it may be, or says why it was left.
    async fn ship(
        &self,
        loaded: Option<&Loaded>,
        may_send: bool,
        at: &str,
    ) -> Result<Sent, Failed> {
        if loaded.is_some_and(|loaded| loaded.package.is_dispatched) {
            return Ok(Sent::Shipped);
        }
        // A label a later purchase replaces is not the one the order ships with: not while its
        // replacement stands, and not while nobody knows whether the replacement was bought.
        let Some(loaded) = loaded.filter(|loaded| may_send && !loaded.is_replaced) else {
            return Ok(Sent::Left(CHANGED));
        };
        let Err(why) = self.send(loaded, at).await else {
            return Ok(Sent::Shipped);
        };
        let is_overtaken = matches!(why, Stop::Overtaken);
        Ok(match why.left()? {
            CHANGED => Sent::Changed { is_overtaken },
            reason => Sent::Left(reason),
        })
    }
}

fn recorded(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// The id of an attempt, written as `crypto.randomUUID` writes one.
fn uuid<'a>(fields: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    let is_uuid = |text: &&str| {
        text.len() == 36
            && text.bytes().enumerate().all(|(at, byte)| match at {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
            })
    };
    fields.get(name)?.as_str().filter(is_uuid)
}

fn version(fields: &Map<String, Value>) -> Option<i64> {
    safe(fields.get("expectedVersion")?).filter(|version| *version >= 0)
}

/// What a seller asks to pack.
struct Pack<'a> {
    id: &'a str,
    version: i64,
    how: Packing<'a>,
}

impl<'a> Pack<'a> {
    fn read(id: &'a str, fields: &'a Map<String, Value>) -> Option<Self> {
        let is_line = match fields.get("mode").unwrap_or(&Value::Null) {
            Value::Null => false,
            mode if mode == "all" => false,
            mode if mode == "line" => true,
            _ => return None,
        };
        let counts = match fields.get("counts") {
            None => None,
            Some(counts) => {
                let counts = counts.as_object()?;
                let are_whole = counts.values().all(|count| safe(count).is_some());
                Some(are_whole.then_some(counts)?)
            }
        };
        Some(Self {
            id,
            version: version(fields)?,
            how: match counts {
                _ if !is_line => Packing::All,
                Some(counts) => Packing::Counted(counts),
                None => Packing::Done,
            },
        })
    }
}

/// `packageIds`, each once.
fn package_ids(fields: &Map<String, Value>) -> Option<Vec<&str>> {
    let ids = fields.get("packageIds")?.as_array()?;
    let is_id = |id: &&str| (1..=200).contains(&id.encode_utf16().count());
    let ids: Option<Vec<&str>> = ids.iter().map(|id| id.as_str().filter(is_id)).collect();
    let mut ids = ids.filter(|ids| (1..=MOST_PACKAGES).contains(&ids.len()))?;
    let mut seen = HashSet::new();
    ids.retain(|id| seen.insert(*id));
    Some(ids)
}

/// What a seller does to packages.
#[derive(Clone, Copy, Debug)]
pub enum Step {
    Pack,
    Ship,
    Retry,
}

pub async fn make(db: &Pool, call: Call, step: Step) -> Result<Answer, Failed> {
    let context = &acting_for(call.signed_in()?, call.trace.clone());
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let invalid = || Answer::refused(StatusCode::BAD_REQUEST, "validation_failed", None);
    let Some(Value::Object(fields)) = &body else {
        return Ok(invalid());
    };
    let Some(attempt) = uuid(fields, "attempt") else {
        return Ok(invalid());
    };
    let work = Work {
        db,
        context,
        attempt,
        kept: AtomicUsize::default(),
    };
    let id = call.params.get("packageId");
    let done = match step {
        Step::Pack => {
            let Some(asked) = Pack::read(id, fields) else {
                return Ok(invalid());
            };
            work.pack(&asked).await
        }
        Step::Retry => {
            let Some((version, key)) = version(fields).zip(uuid(fields, "attemptKey")) else {
                return Ok(invalid());
            };
            let record = call.params.get("recordId");
            work.retry(id, record, key, version).await
        }
        Step::Ship => {
            let Some(ids) = package_ids(fields) else {
                return Ok(invalid());
            };
            return ship(&work, &ids).await;
        }
    };
    match done {
        Ok(told) => Ok(Answer::ok(told)),
        // The words of a refusal are its code.
        Err(Stop::Refused((_, why))) => Ok(Answer::refused(StatusCode::CONFLICT, why, None)),
        Err(why) => Err(why.thrown()),
    }
}

/// Marks packages shipped, packing any that are not. Each stands on its own: one that cannot ship is left
/// with its reason and the rest still ship. Repeating it ships nothing twice.
///
/// Another click may have shipped one a moment ago, and another box of the same order may have been marked
/// shipped at the same moment and moved the order on. So those that something else came before are looked
/// at again, all together, and such a box is sent once more, as its order stands then.
async fn ship(work: &Work<'_>, ids: &[&str]) -> Result<Answer, Failed> {
    let at = &now();
    let (mut left, mut failed) = (HashMap::new(), None);
    let mut open: HashMap<&str, bool> = ids.iter().map(|id| (*id, true)).collect();
    for look in 1..=LOOKS {
        let asked: Vec<&str> = ids
            .iter()
            .copied()
            .filter(|id| open.contains_key(id))
            .collect();
        if asked.is_empty() {
            break;
        }
        let packages = work.load(&asked).await.map_err(Stop::thrown)?;
        let mut sending = Vec::with_capacity(asked.len());
        for id in &asked {
            let may_send = look < LOOKS && open[id];
            sending.push(work.ship(packages.get(*id), may_send, at));
        }
        // One that fails keeps none of the others from being tried.
        let sent: Vec<_> = stream::iter(sending).buffered(AT_ONCE).collect().await;
        open.clear();
        for (id, sent) in asked.into_iter().zip(sent) {
            match sent {
                Ok(Sent::Shipped) => {}
                Ok(Sent::Left(reason)) => {
                    left.insert(id, reason);
                }
                Ok(Sent::Changed { is_overtaken }) => {
                    open.insert(id, is_overtaken);
                }
                Err(why) => {
                    failed.get_or_insert(why);
                }
            }
        }
    }
    if let Some(why) = failed {
        return Err(why);
    }
    let told = ids.iter().filter_map(|id| {
        let reason = left.get(id)?;
        Some(json!({ "packageId": id, "reason": reason }))
    });
    let told: Vec<Value> = told.collect();
    Ok(Answer::ok(
        json!({ "shipped": ids.len() - told.len(), "left": told }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ATTEMPT: &str = "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f";

    fn event(kind: &str, payload: Value) -> Row {
        let row = json!({
            "event_type": kind,
            "tenant_id": "tnt_1",
            "for_account_id": "acc_1",
            "payload": payload,
        });
        row.as_object().unwrap().clone()
    }

    fn seller(account: &str) -> Context {
        Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: account.into(),
            trace: None,
        }
    }

    fn package(record: &str) -> Value {
        json!({
            "recordId": record,
            "externalOrderReference": record,
            "tenantId": "tnt_worker",
            "mailpiece": "parcel",
        })
    }

    fn part(n: Value, record: &str) -> Value {
        json!({ "batch": "cpb_1", "part": n, "recordIds": [record], "packages": [package(record)] })
    }

    fn head(parts: Value) -> Row {
        let mut head = part(Value::Null, "cfr_0");
        head["parts"] = parts;
        event(CONFIRMED_IN_PARTS, head)
    }

    #[test]
    fn a_batch_is_read_whole_or_not_at_all() {
        let told = |n: i64| event(CONFIRMED_PART, part(json!(n), &format!("cfr_{n}")));
        let whole = [head(json!(3)), told(2), told(1)];
        let read = batch(&whole, &seller("acc_1")).unwrap().unwrap();
        assert_eq!(read.records, ["cfr_0", "cfr_1", "cfr_2"]);
        let ids: Vec<&str> = read.packages.iter().map(|one| one.id.as_str()).collect();
        assert_eq!(ids, ["cfr_0", "cfr_1", "cfr_2"]);
        assert_eq!(batch(&whole, &seller("acc_2")).unwrap(), None);
        assert_eq!(batch(&[], &seller("acc_1")).unwrap(), None);
        for events in [
            vec![head(json!(3)), told(2)],
            vec![head(json!(3)), told(1), told(1)],
            vec![head(json!(3)), told(2), told(3)],
            vec![head(json!(1)), told(1)],
            vec![head(json!(0))],
            vec![head(Value::Null)],
            vec![event(CONFIRMED, json!({ "batch": "cpb_1", "parts": 1 }))],
        ] {
            let read = batch(&events, &seller("acc_1"));
            assert!(matches!(read, Err(Stop::Refused(INCOMPLETE))), "{events:?}");
        }
    }

    #[test]
    fn a_package_names_its_orders_as_it_did_when_it_was_confirmed() {
        let orders = |change: Value| {
            let mut package = package("cfr_1");
            let change = change.as_object().unwrap().clone();
            package.as_object_mut().unwrap().extend(change);
            let read = Planned::read(&package).unwrap();
            (read.id, read.orders)
        };
        let two = json!([{ "recordId": "cfr_1" }, { "recordId": "cfr_2" }]);
        for (change, id, records) in [
            (json!({}), "cfr_1", &["cfr_1"][..]),
            (json!({ "orders": [] }), "cfr_1", &["cfr_1"]),
            (json!({ "orders": two }), "cfr_1", &["cfr_1", "cfr_2"]),
            (
                json!({ "others": [{ "recordId": "cfr_3" }] }),
                "cfr_1",
                &["cfr_1", "cfr_3"],
            ),
            (json!({ "packageId": "box 2" }), "box 2", &["cfr_1"]),
        ] {
            let (named, read) = orders(change);
            assert_eq!(named, id);
            assert_eq!(read, records);
        }
    }

    #[test]
    fn a_letter_has_no_tracking() {
        let row = json!({
            "operation_id": "op_1",
            "provider_mode": "production",
            "label": { "providerLabelId": "label_1", "trackingIdentifier": "9400" },
        });
        let read = |is_letter| {
            let purchase = Purchase::read(row.as_object().unwrap(), is_letter);
            purchase.unwrap().label.unwrap().tracking
        };
        assert_eq!(read(true), None);
        assert_eq!(read(false).as_deref(), Some("9400"));
    }

    #[test]
    fn what_is_asked_is_read_as_it_is_meant() {
        let read = |body: Value| {
            let fields = body.as_object().unwrap();
            Pack::read("cfr_1", fields).map(|asked| match asked.how {
                Packing::All => "all",
                Packing::Counted(_) => "counted",
                Packing::Done => "done",
            })
        };
        for (body, how) in [
            (json!({ "expectedVersion": 0 }), Some("all")),
            (
                json!({ "expectedVersion": 1.0, "mode": null, "counts": {} }),
                Some("all"),
            ),
            (
                json!({ "expectedVersion": 1, "mode": "line" }),
                Some("done"),
            ),
            (
                json!({ "expectedVersion": 1, "mode": "line", "counts": {} }),
                Some("counted"),
            ),
            (json!({ "expectedVersion": -1 }), None),
            (json!({ "expectedVersion": 1, "mode": "some" }), None),
            (json!({ "expectedVersion": 1, "counts": null }), None),
            (
                json!({ "expectedVersion": 1, "counts": { "a": 0.5 } }),
                None,
            ),
        ] {
            assert_eq!(read(body.clone()), how, "{body}");
        }
        let ids = |ids: Value| {
            let fields = Map::from_iter([("packageIds".to_owned(), ids)]);
            package_ids(&fields).map(|ids| ids.len())
        };
        assert_eq!(ids(json!(["b", "a", "b"])), Some(2));
        assert_eq!(ids(json!(["\u{1f0cf}".repeat(100)])), Some(1));
        assert_eq!(ids(json!(["\u{1f0cf}".repeat(101)])), None);
        assert_eq!(ids(json!(vec!["a"; MOST_PACKAGES])), Some(1));
        assert_eq!(ids(json!(vec!["a"; MOST_PACKAGES + 1])), None);
        assert_eq!(ids(json!([])), None);
        for (text, is_one) in [
            (ATTEMPT.to_owned(), true),
            (ATTEMPT.to_uppercase(), false),
            (format!("{ATTEMPT} "), false),
            (ATTEMPT.replace('-', "0"), false),
        ] {
            let fields = Map::from_iter([("attempt".to_owned(), json!(text))]);
            assert_eq!(uuid(&fields, "attempt").is_some(), is_one, "{text}");
        }
    }

    /// The names are `postageBatchId`'s, `packageKeyDigest`'s and `channelLabelVoidDigest`'s.
    #[test]
    fn a_label_is_found_by_the_same_names() {
        let batch = batch_id("acc_1", ATTEMPT);
        assert_eq!(
            batch,
            "cpb_18b4a5f42394296049bd85562f175f4853abe9f314100579fd837bc6cdcbcdf2"
        );
        assert_eq!(
            label_key(&batch, "cfr_1"),
            "fc56de98bf7787c643a37dcc778060cb430f802e6635a413b42e70827b239901"
        );
        assert_eq!(
            void_key("op_1"),
            "38e98efa0a9544b6cb0e77d23fa8cf2b0f60875ffc6419a56b4ca283b6ef7a8e"
        );
    }

    #[test]
    fn a_package_is_left_for_a_reason() {
        for (why, reason) in [
            (Stop::Overtaken, "changed"),
            (GONE.into(), "changed"),
            (Stop::Refused((Why::Short, "")), "short"),
            (Stop::Refused((Why::TestLabel, "")), "test-label"),
            (Stop::Refused((Why::NoTracking, "")), "no-tracking"),
        ] {
            assert_eq!(why.left().unwrap(), reason);
        }
        assert!(Stop::from(INCOMPLETE).left().is_err());
    }
}
