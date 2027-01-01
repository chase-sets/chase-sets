//! The label batches a seller confirmed, as they stand, and the orders still to choose for one: `ready`,
//! `batch` and `drop` of `postage.ts`. None of them asks the carrier for anything.

use crate::{
    Row,
    batches::{BEGINS, Confirmation, PREFIX, Torn, batch_id},
    channel_labels::{Another, DROPPED, Labels, Purchase, Void},
    label_words::{
        self, EXPIRED, RATE_CHANGED, Reason, Ships, Stands, UNAVAILABLE, UNCOVERED, named,
    },
    packages::{read, texts, uuid},
    pick_list::{
        CHOSEN, HELD_AT_ONCE, HISTORIES, LABELED, UNSENT, by_stream, record, record_stream,
    },
    pick_queue::{self, Asks, Queue, is_cursor},
    pick_session::REFRESH,
    pick_sources::{Sources, maybe, request, safe, sales},
    recovery::{has_gap, said},
    text,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Param, Pool, Type, now, room};
use chase_sets_fulfillment_postage_operation_runner::operation::{APPLIED, FAILED, RESERVED};
use chase_sets_projection_runner::time::{self, Parsed};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::atomic::{AtomicUsize, Ordering},
};

const EVENTS: &str = "\
SELECT stream_version, event_type, tenant_id, for_account_id, payload, occurred_at
FROM event_store_events
WHERE stream_id = $1
ORDER BY stream_version";

/// `visibleChannelRecords`: the seller's own records among these, in any state.
const OWN: &str = "\
SELECT channel_fulfillment_record_id AS id
FROM fulfillment_channel_fulfillment_record_tenant_resolutions
WHERE seller_account_id = $1
  AND status = 'resolved'
  AND tenant_id IS NOT NULL
  AND channel_fulfillment_record_id = ANY($2)";

/// The attempt that confirmed each of these batches.
const ATTEMPTS: &str = "\
SELECT DISTINCT ON (stream_id) stream_id, payload->'attempt' AS attempt
FROM event_store_events
WHERE stream_id = ANY($1)
  AND event_type = ANY($2)
ORDER BY stream_id, stream_version";

/// `unshippedLabels`: a seller's labels of packages that are not marked shipped.
macro_rules! unshipped {
    ($seller:literal) => {
        concat!(
            "\
  FROM fulfillment_postage_label_operations AS operation
  WHERE operation.seller_account_id = ",
            $seller,
            "
    AND operation.subject_kind = 'channel-fulfillment-record'
    AND operation.operation_kind = 'purchase-usps-label'
    AND operation.provider_mode = 'production'
    AND operation.status = 'effect-applied'
    AND operation.updated_at > now() - interval '14 days'
    AND operation.request_json->>'combinedInto' IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM event_store_events AS event
      WHERE event.stream_id = 'fulfillment.channel-package-'
          || COALESCE(operation.request_json->>'packageId', operation.subject_id)
        AND event.event_type = 'fulfillment.channel-package.dispatched'
    )
    AND NOT EXISTS (
      SELECT 1 FROM fulfillment_postage_label_operations AS later
      WHERE later.tenant_id = operation.tenant_id
        AND later.seller_account_id = operation.seller_account_id
        AND later.subject_kind = operation.subject_kind
        AND later.subject_id = operation.subject_id
        AND later.operation_kind = 'purchase-usps-label'
        AND later.status = 'effect-applied'
        AND later.request_json->>'replaces' = operation.operation_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM event_store_events AS event
      WHERE event.stream_id = 'fulfillment.channel-fulfillment-record-' || operation.subject_id
        AND event.event_type NOT IN (
          'fulfillment.channel-fulfillment-record.created',
          'fulfillment.channel-fulfillment-record.snapshot-part',
          'fulfillment.channel-fulfillment-record.label-attached'
        )
        AND NOT (
          event.event_type = 'fulfillment.channel-fulfillment-record.dispatched'
          AND event.payload->>'packageId'
            IS DISTINCT FROM COALESCE(operation.request_json->>'packageId', operation.subject_id)
        )
    )
"
        )
    };
}

/// `countUnshippedChannelPackages`
const UNSHIPPED: &str = concat!("SELECT count(*)::int AS packages\n", unshipped!("$1"));

/// `unfinishedPostageBatches`, with `unshippedLabels`: the batches with a package whose purchase is not
/// closed, or that has a real label and is not marked shipped, the newest first. A label counts until its
/// own package leaves, and one that a later label replaced does not count.
const UNFINISHED: &str = concat!(
    "\
WITH unshipped AS (
  SELECT operation.request_json->>'batch' AS batch, count(*)::int AS packages
",
    unshipped!("$2"),
    "\
  GROUP BY 1
)
SELECT confirmed.stream_id, COALESCE(unshipped.packages, 0) AS to_ship
FROM event_store_events AS confirmed
LEFT JOIN unshipped ON unshipped.batch = confirmed.payload->>'batch'
WHERE confirmed.tenant_id = $1
  AND confirmed.for_account_id = $2
  AND confirmed.event_type IN (
    'fulfillment.channel-postage-batch.confirmed',
    'fulfillment.channel-postage-batch.confirmed-in-parts',
    'fulfillment.channel-postage-batch.confirmed-another'
  )
  AND (unshipped.packages > 0 OR EXISTS (
    SELECT 1 FROM event_store_events AS event
    CROSS JOIN LATERAL jsonb_array_elements(event.payload->'packages') AS package
    WHERE event.stream_id = confirmed.stream_id
      AND event.tenant_id = confirmed.tenant_id
      AND event.event_type IN (
        'fulfillment.channel-postage-batch.confirmed',
        'fulfillment.channel-postage-batch.confirmed-in-parts',
        'fulfillment.channel-postage-batch.confirmed-another',
        'fulfillment.channel-postage-batch.confirmed-part'
      )
      AND NOT EXISTS (
        SELECT 1 FROM fulfillment_postage_label_operations AS closed
        WHERE closed.seller_account_id = $2
          AND closed.subject_kind = 'channel-fulfillment-record'
          AND closed.subject_id = package->>'recordId'
          AND closed.operation_kind = 'purchase-usps-label'
          AND closed.request_json->>'batch' = confirmed.payload->>'batch'
          AND closed.status IN ('effect-applied', 'failed-safe')
      )
  ))
  -- Another label that nobody recorded a purchase of in time is never bought.
  AND (confirmed.event_type <> 'fulfillment.channel-postage-batch.confirmed-another'
    OR confirmed.occurred_at > now() - interval '15 minutes'
    OR EXISTS (
      SELECT 1 FROM fulfillment_postage_label_operations AS begun
      WHERE begun.seller_account_id = $2
        AND begun.subject_kind = 'channel-fulfillment-record'
        AND begun.operation_kind = 'purchase-usps-label'
        AND begun.request_json->>'batch' = confirmed.payload->>'batch'
    ))
ORDER BY confirmed.global_position DESC
LIMIT 20"
);

/// How many packages have a label and are not marked shipped, of all a seller's.
pub async fn unshipped(db: &Pool, seller: &str) -> Result<i64, Failed> {
    let rows = all(db, UNSHIPPED, &[Bind::Text(seller)]).await?;
    let packages = rows.first().and_then(|row| row.get("packages"));
    packages.and_then(Value::as_i64).ok_or_else(unread)
}

/// `quoteFreshMs`: how long the price of another label stands once it was confirmed.
pub const FRESH: i64 = 15 * 60 * 1_000;
/// `unfinishedBatchLimit`
const LISTED: usize = 5;
/// What each byte of a confirmation comes to while its batch is read, and again when it is told.
pub const KEPT: usize = 4;

/// A package as its seller confirmed it.
#[derive(Debug)]
pub struct Package {
    /// What was stored of it, without its orders.
    pub stored: Map<String, Value>,
    /// Its first order, which its label is bought for.
    pub record: String,
    pub tenant: String,
    /// The name of each order it holds, and what its channel calls it.
    pub orders: Vec<(String, String)>,
    /// How far the record of each was when its seller reviewed it.
    pub versions: Vec<Option<i64>>,
    pub cents: i64,
}

impl Package {
    /// `normalizedBatch`, of one package.
    pub fn read(stored: &Value) -> Option<Self> {
        let of = |from: &Value, name: &str| from[name].as_str().map(str::to_owned);
        let order = |order: &Value| {
            let named = (of(order, "recordId")?, of(order, "externalOrderReference")?);
            Some((named, safe(&order["version"])))
        };
        let all =
            |orders: &Value| -> Option<Vec<_>> { orders.as_array()?.iter().map(order).collect() };
        let first = order(stored)?;
        let orders = if stored["others"].is_null() {
            let whole = all(&stored["orders"]).filter(|orders| !orders.is_empty());
            whole.unwrap_or_else(|| vec![first.clone()])
        } else {
            let mut orders = vec![first.clone()];
            orders.extend(all(&stored["others"])?);
            orders
        };
        let (orders, versions): (Vec<_>, Vec<_>) = orders.into_iter().unzip();
        let kept = stored.as_object()?.iter();
        let kept = kept.filter(|(name, _)| !["others", "orders"].contains(&name.as_str()));
        Some(Self {
            record: first.0.0,
            tenant: of(stored, "tenantId")?,
            cents: safe(&stored["amountCents"])?,
            stored: kept
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect(),
            orders,
            versions,
        })
    }

    fn is(&self, name: &str) -> bool {
        self.stored.get(name) == Some(&Value::Bool(true))
    }

    /// `view`
    pub fn view(&self, order: &str) -> Result<Map<String, Value>, Failed> {
        let reasons = self.stored.get("parcelReasons").and_then(Value::as_array);
        let reasons = reasons.ok_or_else(unread)?.iter();
        let ships = Ships {
            order,
            reasons: reasons.filter_map(Value::as_str).collect(),
            is_chosen: self.is("chosen"),
            is_signed: self.is("signature"),
        };
        let is_letter = self.stored.get("mailpiece") == Some(&"letter".into());
        let orders = self.orders.iter();
        let orders = orders.map(|(record, reference)| {
            json!({ "recordId": record, "externalOrderReference": reference })
        });
        let mut told = Map::new();
        let keeps = |told: &mut Map<String, Value>, names: &[&str]| {
            for name in names {
                if let Some(value) = self.stored.get(*name) {
                    told.insert((*name).into(), value.clone());
                }
            }
        };
        keeps(&mut told, &["recordId", "externalOrderReference"]);
        told.insert("orders".into(), orders.collect());
        told.insert("combined".into(), (self.orders.len() > 1).into());
        keeps(
            &mut told,
            &["mailpiece", "service", "amountCents", "currency"],
        );
        told.insert("notes".into(), ships.notes().into());
        let size = if is_letter { "7x3" } else { "4x6" };
        told.insert("labelSize".into(), size.into());
        keeps(&mut told, &["weightOunces"]);
        told.insert("weighed".into(), self.is("weighed").into());
        let is_named = self.stored.get("packageId").and_then(Value::as_str);
        if is_named.is_some_and(|id| !id.is_empty()) {
            keeps(&mut told, &["packageId"]);
        }
        if self.is("chosen") {
            told.insert("chosen".into(), true.into());
        }
        Ok(told)
    }
}

/// A batch as its seller confirmed it.
#[derive(Debug)]
pub struct Batch {
    /// What was stored of the batch as a whole.
    head: Map<String, Value>,
    /// The names of its orders.
    records: Vec<String>,
    /// Those that ship on their own.
    separate: Vec<String>,
    pub packages: Vec<Package>,
    /// When, in milliseconds.
    confirmed: i64,
    /// What it counts for.
    pub size: usize,
}

impl Batch {
    /// The batch its events confirm. None where it is not this seller's.
    fn read(events: &[Row], labels: &Labels<'_>) -> Result<Option<Self>, Torn> {
        if has_gap(events) {
            return Err(unread().into());
        }
        let Some(confirmation) = Confirmation::read(events, labels.context)? else {
            return Ok(None);
        };
        let ids = |ids: Vec<&Value>| -> Result<Vec<String>, Failed> {
            let ids = ids.into_iter().map(|id| id.as_str().map(str::to_owned));
            ids.collect::<Option<_>>().ok_or_else(unread)
        };
        let packages = confirmation.list("packages")?.into_iter();
        let packages: Option<Vec<Package>> = packages.map(Package::read).collect();
        let head = confirmation.head().as_object().ok_or_else(unread)?.iter();
        let lists = ["recordIds", "separate", "packages", "parts"];
        let head = head.filter(|(name, _)| !lists.contains(&name.as_str()));
        let head: Map<String, Value> = head
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect();
        Ok(Some(Self {
            confirmed: millis(text(confirmation.first, "occurred_at")?)?,
            records: ids(confirmation.list("recordIds")?)?,
            separate: ids(confirmation.separate())?,
            packages: packages.ok_or_else(unread)?,
            size: confirmation.size(),
            head,
        }))
    }

    pub fn of(&self, name: &str) -> &Value {
        self.head.get(name).unwrap_or(&Value::Null)
    }

    pub fn named(&self, name: &str) -> Result<&str, Failed> {
        self.of(name).as_str().ok_or_else(unread)
    }

    /// Why it is another label for an order that had one, where it is.
    pub fn another(&self) -> Option<&Value> {
        Some(self.of("another")).filter(|another| !another.is_null())
    }

    /// `tooOldToStart`: whether it is another label, whose price is too old for it to be bought now.
    pub fn is_too_old(&self) -> Result<bool, Failed> {
        Ok(self.another().is_some() && millis(&now())? - self.confirmed > FRESH)
    }

    /// Whether this is what its seller confirmed when they confirmed these orders in this order, at the
    /// review this digest names, for this reason if it is another label.
    pub fn is_confirmed_as(&self, digest: &str, records: &[String], another: Option<&str>) -> bool {
        let reason = self.another().map(|another| &another["reason"]);
        self.of("digest") == digest
            && self.records == records
            && reason.and_then(Value::as_str) == another
    }

    /// `paidFor`: how many of its packages, from the first, it pays for.
    pub fn paid(&self) -> Result<usize, Failed> {
        match self.of("covered") {
            Value::Null => Ok(self.packages.len()),
            covered => {
                let covered = safe(covered).and_then(|covered| covered.try_into().ok());
                covered.ok_or_else(unread)
            }
        }
    }
}

pub fn millis(at: &str) -> Result<i64, Failed> {
    match time::parse(at) {
        Parsed::Ms(at) => Ok(at),
        _ => Err(unread()),
    }
}

/// How the packages of a batch stand.
struct Standing {
    /// The purchase of each package, by its first order.
    purchases: HashMap<String, Purchase>,
    /// In the order of its packages.
    stands: Vec<Stands>,
}

impl Standing {
    fn count(&self, name: &str) -> usize {
        let stands = self.stands.iter();
        stands.filter(|stands| stands.name() == name).count()
    }

    fn because(&self, why: &'static Reason) -> usize {
        let stands = self.stands.iter();
        stands
            .filter(|stands| **stands == Stands::NotBought(why))
            .count()
    }

    /// Whether nothing of it is bought by itself any more.
    fn is_done(&self) -> bool {
        !self.stands.iter().any(|stands| stands.is_open())
    }
}

/// A label that a later purchase takes the place of.
struct Replaced {
    /// The later one was bought. Until then nobody ships either.
    is_settled: bool,
    is_unstarted: bool,
    batch: Option<String>,
}

/// The label batches of one seller, for a request of theirs.
pub struct Postage<'a> {
    pub db: &'a Pool,
    pub sources: &'a Sources,
    pub labels: Labels<'a>,
    /// What the batches it holds count for.
    kept: AtomicUsize,
}

impl<'a> Postage<'a> {
    pub fn new(sources: &'a Sources, labels: Labels<'a>) -> Self {
        Self {
            db: labels.db,
            sources,
            labels,
            kept: AtomicUsize::default(),
        }
    }

    pub fn seller(&self) -> &str {
        &self.labels.context.for_account_id
    }

    /// Counts what is kept beside the rows it is made of. What is made later takes the place of what was
    /// there.
    pub async fn keeps(&self, size: usize) -> Result<(), Failed> {
        let more = size.saturating_sub(self.kept.load(Ordering::Relaxed));
        self.kept.fetch_add(more, Ordering::Relaxed);
        Ok(room::makes(more).await?)
    }

    /// `readBatch`. None where there is no such batch, or it is not all this seller's.
    async fn confirmed(&self, name: &str) -> Result<Option<Batch>, Torn> {
        let stream = format!("{PREFIX}{name}");
        let of: [Param<'_>; 1] = [(&stream, Type::TEXT)];
        let batch = read(self.db, EVENTS, &of, |events| {
            Batch::read(&events, &self.labels)
        });
        let Some(batch) = batch.await? else {
            return Ok(None);
        };
        self.keeps(KEPT * batch.size).await?;
        let records: Vec<&str> = batch.records.iter().map(String::as_str).collect();
        let binds = [Bind::Text(self.seller()), Bind::Texts(&records)];
        let own = all(self.db, OWN, &binds).await?;
        let own: HashSet<String> = own.iter().filter_map(|row| maybe(row, "id")).collect();
        let is_own = records.iter().all(|record| own.contains(*record));
        Ok(is_own.then_some(batch))
    }

    /// `readReadyChannelRecords`: which of these orders have no label and are still to be shipped, every
    /// line of them.
    async fn available(&self, records: &[&str]) -> Result<HashSet<String>, Failed> {
        let seller = self.seller();
        let binds = [Bind::Text(seller), Bind::Texts(records)];
        let chosen = all(self.db, CHOSEN, &binds).await?;
        let mut orders: Vec<(String, usize)> = Vec::with_capacity(chosen.len());
        let mut lines = Vec::new();
        for chosen in chosen.chunks(HELD_AT_ONCE) {
            let streams = chosen.iter().map(|row| text(row, "id").map(record_stream));
            let streams: Vec<String> = streams.collect::<Result<_, Failed>>()?;
            let streams: Vec<&str> = streams.iter().map(String::as_str).collect();
            let streams = streams.as_slice();
            let of = [texts(&streams)];
            let unlabeled = read(self.db, HISTORIES, &of, |events| {
                let mut histories = by_stream(events)?;
                let mut unlabeled = Vec::with_capacity(chosen.len());
                for row in chosen {
                    let id = text(row, "id")?;
                    let events = histories.remove(&record_stream(id)).unwrap_or_default();
                    if has_gap(&events) {
                        return Err(unread());
                    }
                    let is_labeled = |event: &Row| said(event, "event_type") == Ok(LABELED);
                    let tenant = row.get("tenant_id").unwrap_or(&Value::Null);
                    let order = record(seller, tenant, id, &events, &UNSENT);
                    let Some(order) = order.filter(|_| !events.iter().any(is_labeled)) else {
                        continue;
                    };
                    let lines = order["lines"].as_array().ok_or_else(unread)?.iter();
                    let lines: Vec<Value> = lines.map(|line| request(&order, line)).collect();
                    unlabeled.push((id.to_owned(), lines));
                }
                Ok(unlabeled)
            });
            for (id, own) in unlabeled.await? {
                orders.push((id, own.len()));
                lines.extend(own);
            }
        }
        let sold = sales(&self.sources.channels, seller, lines).await?;
        let mut sold = sold.into_iter();
        orders.retain(|(_, lines)| {
            sold.by_ref().take(*lines).filter(Option::is_some).count() == *lines
        });
        Ok(orders.into_iter().map(|(id, _)| id).collect())
    }

    pub async fn purchases(&self, batch: &Batch) -> Result<HashMap<String, Purchase>, Failed> {
        let packages = batch.packages.iter();
        let packages: Vec<(&str, &str)> = packages
            .map(|package| (package.tenant.as_str(), package.record.as_str()))
            .collect();
        self.labels.ledger(batch.named("batch")?, &packages).await
    }

    /// How each package of a batch stands: the first half of `progress`.
    async fn standing(&self, batch: &Batch) -> Result<Standing, Failed> {
        let purchases = self.purchases(batch).await?;
        let unstarted = batch.packages.iter();
        let unstarted = unstarted.filter(|package| !purchases.contains_key(&package.record));
        let unstarted: Vec<&str> = unstarted
            .flat_map(|package| &package.orders)
            .map(|(record, _)| record.as_str())
            .collect();
        let available = if unstarted.is_empty() {
            HashSet::new()
        } else {
            self.available(&unstarted).await?
        };
        let paid = batch.paid()?;
        let is_too_old = batch.is_too_old()?;
        let is_another = batch.another().is_some();
        let stands = batch.packages.iter().enumerate().map(|(at, package)| {
            let stands = Stands::of(purchases.get(&package.record), is_another);
            let is_ready = || {
                package
                    .orders
                    .iter()
                    .all(|(record, _)| available.contains(record))
            };
            match stands {
                // Past what the wallet covered at review, nothing is bought from this confirmation.
                Stands::Waiting if at >= paid => Stands::NotBought(&UNCOVERED),
                Stands::Waiting if is_too_old => Stands::NotBought(&EXPIRED),
                Stands::Waiting if !is_ready() => Stands::NotBought(&UNAVAILABLE),
                stands => stands,
            }
        });
        Ok(Standing {
            stands: stands.collect(),
            purchases,
        })
    }

    /// The labels of this batch that a later purchase replaces, by their purchases: from the moment the
    /// later one is recorded until it closes without buying, or its label is given up.
    async fn replaced(
        &self,
        purchases: &HashMap<String, Purchase>,
    ) -> Result<HashMap<String, Replaced>, Failed> {
        let labeled = purchases.values().filter(|purchase| purchase.is(APPLIED));
        let labeled: Vec<&str> = labeled.map(|purchase| purchase.subject.as_str()).collect();
        let mut replaced: HashMap<String, Replaced> = HashMap::new();
        for later in self.labels.active(&labeled).await? {
            let is_unstarted = later.is_unstarted();
            let is_settled = later.is(APPLIED);
            let Some(label) = later.replaces else {
                continue;
            };
            if !replaced.get(&label).is_some_and(|known| known.is_settled) {
                let batch = later.batch;
                let later = Replaced {
                    is_settled,
                    is_unstarted,
                    batch,
                };
                replaced.insert(label, later);
            }
        }
        Ok(replaced)
    }

    /// The attempt of each batch that replaces a label, which is how the seller opens it.
    async fn attempts(
        &self,
        replaced: &HashMap<String, Replaced>,
    ) -> Result<HashMap<String, String>, Failed> {
        let batches = replaced.values().filter_map(|later| later.batch.as_ref());
        let batches: Vec<String> = batches
            .filter(|batch| !batch.is_empty())
            .map(|batch| format!("{PREFIX}{batch}"))
            .collect();
        if batches.is_empty() {
            return Ok(HashMap::new());
        }
        let batches: Vec<&str> = batches.iter().map(String::as_str).collect();
        let binds = [Bind::Texts(&batches), Bind::Texts(&BEGINS)];
        let found = all(self.db, ATTEMPTS, &binds).await?;
        let mut attempts = HashMap::new();
        for row in &found {
            let batch = text(row, "stream_id")?.strip_prefix(PREFIX);
            if let Some((batch, attempt)) = batch.zip(maybe(row, "attempt")) {
                attempts.insert(batch.to_owned(), attempt);
            }
        }
        Ok(attempts)
    }

    /// `progress`: a batch as its seller is told of it. Whatever `first` says stands before the other
    /// notices.
    pub async fn told(&self, batch: &Batch, first: Option<Value>) -> Result<Value, Failed> {
        let standing = self.standing(batch).await?;
        let voids = self.labels.voids(&standing.purchases).await?;
        let replaced = self.replaced(&standing.purchases).await?;
        let attempts = self.attempts(&replaced).await?;
        let mut packages = Vec::with_capacity(batch.packages.len());
        let mut paid = 0_i64;
        for (package, stands) in batch.packages.iter().zip(&standing.stands) {
            let purchase = standing.purchases.get(&package.record);
            let order = named(&package.orders);
            let mut told = package.view(&order)?;
            let void = voids.get(&package.record).copied();
            told.insert("state".into(), stands.name().into());
            if let Stands::NotBought(why) = stands {
                told.insert("reason".into(), why.name.into());
            }
            if let Some(void) = void {
                told.insert("void".into(), void.name().into());
            }
            let bought = purchase.filter(|_| *stands == Stands::Bought);
            if let Some(later) = bought.and_then(|bought| replaced.get(&bought.id)) {
                let how = if later.is_settled {
                    "replaced"
                } else {
                    "replacing"
                };
                told.insert(how.into(), true.into());
                if !later.is_settled && later.is_unstarted {
                    told.insert("replacementUnstarted".into(), true.into());
                }
                let attempt = later.batch.as_ref().and_then(|batch| attempts.get(batch));
                if let Some(attempt) = attempt {
                    told.insert("replacedBy".into(), attempt.as_str().into());
                }
            }
            let (message, action) = stands.words(void, &order);
            for (name, text) in [("message", message), ("nextAction", action)] {
                if let Some(text) = text {
                    told.insert(name.into(), text.into());
                }
            }
            if let Some(bought) = bought.filter(|bought| !bought.label.is_null()) {
                let cents = label(&mut told, package, bought, void)?;
                paid = paid.saturating_add(cents);
            }
            packages.push(Value::from(told));
        }
        let checking = standing.count("checking");
        let bought = standing.count("bought");
        let mut notices: Vec<Value> = first.into_iter().collect();
        if standing.because(&UNCOVERED) > 0 {
            let short = batch.packages.iter().zip(&standing.stands);
            let short = short.filter(|(_, stands)| **stands == Stands::NotBought(&UNCOVERED));
            let short = short.map(|(package, _)| package.cents).sum();
            notices.push(label_words::uncovered(bought, packages.len(), short));
        }
        let changed = standing.because(&RATE_CHANGED);
        if changed > 0 {
            notices.push(label_words::rates_changed(changed));
        }
        if checking > 0 {
            notices.push(label_words::unconfirmed(checking));
        }
        let mut told = json!({
            "batch": batch.of("batch"),
            "attempt": batch.of("attempt"),
            "digest": batch.of("digest"),
            "recordIds": batch.records,
            "separate": batch.separate,
            "packageCount": packages.len(),
            "totalCents": batch.of("totalCents"),
            "currency": batch.of("currency"),
            "boughtCount": bought,
            "paidCents": paid,
            "waitingCount": standing.count("waiting"),
            "buyingCount": standing.count("buying"),
            "checkingCount": checking,
            "notBoughtCount": standing.count("not-bought"),
            "done": standing.is_done(),
            "packages": packages,
            "notices": notices,
        });
        if let Some(another) = batch.another() {
            told["another"] = json!({ "reason": another["reason"] });
            // It is one package, and unstarted until it is bought, closed or being bought.
            let mut packages = batch.packages.iter().zip(&standing.stands);
            let is_unstarted = packages.any(|(package, stands)| {
                let purchase = standing.purchases.get(&package.record);
                stands.is_open() && purchase.is_none_or(Purchase::is_unstarted)
            });
            if is_unstarted {
                let price = if batch.is_too_old()? {
                    "expired"
                } else {
                    "current"
                };
                told["another"]["unstarted"] = price.into();
            }
        }
        if !batch.of("preferences").is_null() {
            told["preferences"] = batch.of("preferences").clone();
        }
        Ok(told)
    }
}

/// Says what is known of a label that was bought, and returns what it cost.
fn label(
    told: &mut Map<String, Value>,
    package: &Package,
    bought: &Purchase,
    void: Option<Void>,
) -> Result<i64, Failed> {
    let named = |name: &str| {
        let text = bought.label[name].as_str();
        text.filter(|text| !text.is_empty())
    };
    let is_parcel = package.stored.get("mailpiece") == Some(&"parcel".into());
    // Not to be used while the carrier is asked to take it back.
    let is_usable = void != Some(Void::Asking);
    for (name, text) in [
        // A letter's barcode is never shown as tracking.
        (
            "trackingIdentifier",
            named("trackingIdentifier").filter(|_| is_parcel),
        ),
        ("carrierName", named("carrierName")),
        ("labelUrl", named("labelDocumentUrl").filter(|_| is_usable)),
        ("labelReference", named("providerLabelId")),
    ] {
        if let Some(text) = text {
            told.insert(name.into(), text.into());
        }
    }
    if let Some(url) = bought.label.get("publicTrackingUrl") {
        told.insert("publicTrackingUrl".into(), url.clone());
    }
    let mode = if bought.is_real { "production" } else { "test" };
    told.insert("providerMode".into(), mode.into());
    let cents = &bought.label["postageAmountCents"];
    let cents = if cents.is_null() {
        Some(package.cents)
    } else {
        safe(cents)
    };
    let cents = cents.ok_or_else(unread)?;
    told.insert("paidCents".into(), cents.into());
    Ok(cents)
}

/// What a seller asks for.
#[derive(Clone, Copy, Debug)]
pub enum Step {
    Ready,
    Batch,
    Drop,
    Documents,
}

impl Postage<'_> {
    /// Batches with labels to buy or to check, or packages to mark shipped.
    async fn unfinished(&self) -> Result<Vec<Value>, Failed> {
        let context = self.labels.context;
        let binds = [Bind::Text(&context.tenant_id), Bind::Text(self.seller())];
        let batches = all(self.db, UNFINISHED, &binds).await?;
        let mut found = Vec::new();
        for row in &batches {
            if found.len() == LISTED {
                break;
            }
            let Some(name) = text(row, "stream_id")?.strip_prefix(PREFIX) else {
                continue;
            };
            let batch = match self.confirmed(name).await {
                Ok(Some(batch)) => batch,
                // It is not offered to continue, and keeps none of the others from being listed.
                Ok(None) | Err(Torn::Incomplete) => continue,
                Err(Torn::Unread(why)) => return Err(why),
            };
            let standing = self.standing(&batch).await?;
            let to_ship = row.get("to_ship").and_then(safe).ok_or_else(unread)?;
            let checking = standing.count("checking");
            if standing.is_done() && checking == 0 && to_ship == 0 {
                continue;
            }
            let orders = batch.packages.iter().flat_map(|package| &package.orders);
            let orders: Vec<&String> = orders.map(|(_, reference)| reference).collect();
            found.push(json!({
                "attempt": batch.of("attempt"),
                "packageCount": batch.packages.len(),
                "boughtCount": standing.count("bought"),
                "checkingCount": checking,
                "toShipCount": to_ship,
                "orders": orders,
            }));
        }
        Ok(found)
    }

    /// The orders to choose from, without those that have a label or one that is being bought.
    async fn ready(&self, session: &str, cursor: Option<&str>) -> Result<Answer, Failed> {
        let asks = Asks {
            seller: self.seller(),
            tenant: &self.labels.context.tenant_id,
            session,
        };
        let labels = Some(&self.labels);
        match pick_queue::read(self.db, self.sources, &asks, cursor, labels).await? {
            Queue::Ready(mut told) => {
                told["unfinished"] = self.unfinished().await?.into();
                Ok(Answer::ok(told))
            }
            Queue::Stale => Ok(stale()),
            Queue::Unprepared => Ok(Answer::relayed()),
        }
    }

    pub async fn batch(&self, attempt: &str) -> Result<Option<Batch>, Failed> {
        let batch = self.confirmed(&batch_id(self.seller(), attempt)).await;
        batch.map_err(|why| match why {
            Torn::Incomplete => Failed("a confirmed batch of labels misses a part".into()),
            Torn::Unread(why) => why,
        })
    }

    /// `drop`: gives up another label that was confirmed and whose purchase never began, so that nothing
    /// ever buys it. One that nobody recorded is recorded first, so that whoever confirms it again finds
    /// it dropped.
    async fn drop(&self, batch: &Batch) -> Result<Answer, Failed> {
        let Some((intent, package)) = batch.another().zip(batch.packages.first()) else {
            return Ok(stale());
        };
        let recorded = || async {
            let mut purchases = self.purchases(batch).await?;
            Ok::<_, Failed>(purchases.remove(&package.record))
        };
        let mut purchase = recorded().await?;
        if purchase.is_none() && !batch.is_too_old()? {
            let another = Another {
                batch: batch.named("batch")?,
                record: &package.record,
                tenant: &package.tenant,
                intent,
                inputs: package.stored.get("inputs").unwrap_or(&Value::Null),
                plan: None,
            };
            purchase = Some(self.labels.reserve(&another).await?);
        }
        if let Some(purchase) = purchase.filter(|purchase| purchase.is(RESERVED)) {
            self.labels.close_unstarted(&purchase, DROPPED).await?;
        }
        let is_dropped = recorded().await?.is_none_or(|purchase| {
            purchase.is(FAILED) || (purchase.is(RESERVED) && purchase.why.is_some())
        });
        let first = (!is_dropped).then(label_words::not_dropped);
        Ok(Answer::ok(self.told(batch, first).await?))
    }
}

/// `failure`, of orders that are not there any more.
pub fn stale() -> Answer {
    let (status, code) = (StatusCode::CONFLICT, "selection_unavailable");
    let mut answer = Answer::error(status, code, label_words::STALE);
    answer.body["error"]["nextAction"] = REFRESH.into();
    answer
}

/// What a request names: the page it begins after, or an attempt.
fn asked(fields: &Map<String, Value>, step: Step) -> Option<Option<&str>> {
    match step {
        Step::Ready if fields.is_empty() => Some(None),
        _ if fields.len() != 1 => None,
        Step::Ready => {
            let cursor = fields.get("cursor")?.as_str();
            cursor.filter(|cursor| is_cursor(cursor)).map(Some)
        }
        Step::Batch | Step::Drop | Step::Documents => uuid(fields, "attempt").map(Some),
    }
}

/// Answers for a seller who may, with the session they signed in to. Without an account at the carrier there
/// is no `postage` here, and nothing is stored.
pub async fn make(
    postage: Option<&Postage<'_>>,
    body: Body,
    session: Option<&str>,
    step: Step,
) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some(postage) = postage else {
        return Ok(Answer::relayed());
    };
    let asked = match &body {
        Some(Value::Object(fields)) => asked(fields, step),
        _ => None,
    };
    let Some(asked) = asked else {
        let (status, code) = (StatusCode::BAD_REQUEST, "validation_failed");
        return Ok(Answer::refused(status, code, None));
    };
    let Some(attempt) = asked.filter(|_| !matches!(step, Step::Ready)) else {
        // The pages of a caller without a session are signed with an id that only the TypeScript has.
        return match session {
            Some(session) => postage.ready(session, asked).await,
            None => Ok(Answer::relayed()),
        };
    };
    let Some(batch) = postage.batch(attempt).await? else {
        return Ok(Answer::refused(StatusCode::NOT_FOUND, "not_found", None));
    };
    match step {
        Step::Drop => postage.drop(&batch).await,
        Step::Documents => postage.documents(&batch).await,
        _ => Ok(Answer::ok(postage.told(&batch, None).await?)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package(more: Value) -> Package {
        let mut stored = json!({
            "recordId": "cfr_1",
            "externalOrderReference": "A-1",
            "tenantId": "tnt_worker",
            "mailpiece": "parcel",
            "service": "Priority",
            "amountCents": 812,
            "currency": "USD",
            "parcelReasons": [],
            "signature": false,
            "inputs": "all of it",
        });
        let more = more.as_object().unwrap().clone();
        stored.as_object_mut().unwrap().extend(more);
        Package::read(&stored).unwrap()
    }

    #[test]
    fn a_package_is_seen_without_what_only_its_purchase_needs() {
        let one = package(json!({}));
        let seen = json!({
            "recordId": "cfr_1",
            "externalOrderReference": "A-1",
            "orders": [{ "recordId": "cfr_1", "externalOrderReference": "A-1" }],
            "combined": false,
            "mailpiece": "parcel",
            "service": "Priority",
            "amountCents": 812,
            "currency": "USD",
            "notes": [],
            "labelSize": "4x6",
            "weighed": false,
        });
        assert_eq!(
            Value::from(one.view("A-1").unwrap()).to_string(),
            seen.to_string()
        );
        let two = package(json!({
            "mailpiece": "letter",
            "others": [{ "recordId": "cfr_2", "externalOrderReference": "A-2", "version": 1 }],
            "weightOunces": 1.5,
            "weighed": true,
            "chosen": true,
            "packageId": "box",
        }));
        let seen = Value::from(two.view(&named(&two.orders)).unwrap());
        for (field, value) in [
            ("combined", json!(true)),
            ("labelSize", json!("7x3")),
            ("weightOunces", json!(1.5)),
            ("weighed", json!(true)),
            ("packageId", json!("box")),
            ("chosen", json!(true)),
            (
                "notes",
                json!(["You chose how order A-1 (with A-2) ships."]),
            ),
        ] {
            assert_eq!(seen[field], value, "{field}");
        }
        assert_eq!(seen["orders"][1]["recordId"], "cfr_2");
        assert!(seen.get("inputs").is_none() && seen.get("tenantId").is_none());
    }

    #[test]
    fn a_request_names_a_page_or_an_attempt_and_nothing_else() {
        let cursor = "a1".repeat(64);
        let attempt = "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f";
        for (step, body, told) in [
            (Step::Ready, json!({}), Some(None)),
            (
                Step::Ready,
                json!({ "cursor": cursor }),
                Some(Some(&cursor[..])),
            ),
            (Step::Ready, json!({ "cursor": null }), None),
            (Step::Ready, json!({ "cursor": &cursor[1..] }), None),
            (Step::Ready, json!({ "attempt": attempt }), None),
            (Step::Batch, json!({}), None),
            (
                Step::Batch,
                json!({ "attempt": attempt }),
                Some(Some(attempt)),
            ),
            (
                Step::Drop,
                json!({ "attempt": attempt.to_uppercase() }),
                None,
            ),
            (Step::Drop, json!({ "attempt": attempt, "more": 1 }), None),
        ] {
            let fields = body.as_object().unwrap();
            assert_eq!(asked(fields, step), told, "{step:?} {body}");
        }
    }
}
