//! What an extension has read of the orders a seller has on TCGplayer: `order-history/v1`, with `domain/history.ts` and
//! `read-model/history.ts` of the orders. A claim asks for one read at a time and the answer ends its lease: a page of
//! the orders' numbers, one order, or why there is none. An order is kept as it was read, and [`sale`] makes of it
//! what it sold and what is to be packed.

pub mod due;
mod sale;
#[cfg(test)]
mod tests;

pub use sale::ABSORBS;
#[cfg(test)]
pub use sale::{COUNT, KEEP, LAST, SOLD};

use super::{
    Connector, Identity, Refusal, finish,
    grants::Grant,
    ingest::closed,
    skus::{Scope, is_digest, rest, whole},
};
use crate::{
    Row, configuration::Which, count, history::upload, iso, manual::bind::Said, millis, read_on,
    sale_changes::LOCK, text,
};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_observation_retry_runner::observation::{rfc3339, ship_to};
use chase_sets_channels_tcgplayer_order_runner::record::Record;
use chase_sets_event_store::{Session, now};
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value, json};

/// How it is sent.
pub const KIND: &str = "order-history/v1";
/// `historyPageSize`
pub const PAGE: i64 = 25;
/// `rescanMs`, and how long nothing is asked for after a read that told nothing.
pub const PASS_MS: i64 = 3_600_000;
const WAIT_MS: i64 = 300_000;
/// How long an order that sold here is asked for once it left TCGplayer's list, how often, and how many in a pass.
const FOLLOWED_MS: i64 = 120 * FOLLOWED_AGAIN_MS;
const FOLLOWED_AGAIN_MS: i64 = 86_400_000;
const FOLLOWED: i64 = 25;
/// The most orders TCGplayer may say there are, and the most cents.
const MOST_ORDERS: i64 = 1_000_000;
pub const MOST_CENTS: i64 = 999_999_999_999;
/// `states`
pub const STATES: [&str; 7] = [
    "cancelled",
    "shipped",
    "delivered",
    "completed",
    "processing",
    "ready",
    "other",
];

/// How far the reading of a connection's orders is, while the lease of its answer lasts.
pub const SCAN: &str = "SELECT scan_id::text,page_offset,listing,page_failures,page_gap,last_list_total,requested_order,checked,total,rescan_at,new_orders_due_at,new_orders_offset,new_orders_requested,new_orders_read,asks_shipping FROM channel_order_history_scans WHERE connection_id=$1 AND account_id=$2
     AND pairing_id=$3 AND lease=$4 AND due_at>$5 FOR UPDATE";
/// Whose orders a connection reads, which its first read tells.
pub const SELLER: &str = "INSERT INTO channel_tcgplayer_seller_bindings AS b (connection_id,account_id,seller_digest,bound_at)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (connection_id) DO UPDATE
         SET mismatch_at = CASE WHEN b.seller_digest = EXCLUDED.seller_digest THEN NULL ELSE EXCLUDED.bound_at END
       RETURNING b.seller_digest, (xmax = 0) AS inserted";
pub const LIST_NEW: &str = "INSERT INTO channel_order_history_members AS m (connection_id,scan_id,order_number,signature,new_order)
       SELECT $1,$2,r.ref,r.sig,true FROM unnest($3::text[],$4::text[]) AS r(ref,sig)
       ON CONFLICT(connection_id,order_number) DO UPDATE SET
         scan_id=$2,signature=EXCLUDED.signature,new_order=true,missing=false,failures=0,
         checked=COALESCE(m.recorded_signature=EXCLUDED.signature,false) AND (m.shipping_read OR NOT $5)
       WHERE m.scan_id<>$2 OR (m.checked AND $5 AND NOT m.shipping_read) OR m.signature IS DISTINCT FROM EXCLUDED.signature
         OR (NOT m.checked AND NOT m.missing AND NOT m.new_order)
         OR (m.checked AND m.recorded_signature IS NULL AND EXCLUDED.signature IS NOT NULL)";
pub const LIST: &str =
    "INSERT INTO channel_order_history_members AS m (connection_id,scan_id,order_number,signature)
       SELECT $1,$2,r.ref,r.sig FROM unnest($3::text[],$4::text[]) AS r(ref,sig)
       ON CONFLICT(connection_id,order_number) DO UPDATE SET
         scan_id=$2,signature=EXCLUDED.signature,missing=false,failures=0,
         checked=COALESCE(m.recorded_signature=EXCLUDED.signature,false)";
/// What an order is now, and that it was so.
pub const RECORD: &str = "WITH saved AS (
       INSERT INTO channel_order_history AS h(account_id,order_number,sold_at,revision,source,facts,last_scan)
       SELECT $1,$2,$3::timestamptz,1,$4,$5::jsonb,$6::uuid
       WHERE $6::uuid IS NOT NULL OR NOT EXISTS (
         SELECT 1 FROM channel_order_observations WHERE account_id=$1 AND order_reference=$2
       )
       ON CONFLICT(account_id,order_number) DO UPDATE SET
         sold_at=$3,revision=h.revision+(h.facts IS DISTINCT FROM EXCLUDED.facts OR h.source<>EXCLUDED.source)::integer,
         source=EXCLUDED.source,facts=EXCLUDED.facts,last_scan=$6
       WHERE EXCLUDED.source='connector'
       RETURNING account_id,order_number,revision,source,facts
     ) INSERT INTO channel_order_history_revisions (account_id,order_number,revision,source,facts,observed_at)
       SELECT account_id,order_number,revision,source,facts,$7 FROM saved ON CONFLICT DO NOTHING RETURNING revision";
pub const ASKED_BEFORE: &str = "SELECT shipping_read FROM channel_order_history_members
             WHERE connection_id=$1 AND scan_id=$2 AND order_number=$3";
pub const ANSWERED: &str = "UPDATE channel_order_history_members SET checked=$4,missing=NOT $4,
        recorded_signature=CASE WHEN $4 THEN signature ELSE NULL END,shipping_read=shipping_read OR $5,read_at=$6
       WHERE connection_id=$1 AND scan_id=$2 AND order_number=$3";
pub const FAILED: &str =
    "UPDATE channel_order_history_members SET failures=failures+1,missing=failures>=2,read_at=$4,
       recorded_signature=CASE WHEN failures>=2 THEN NULL ELSE recorded_signature END
      WHERE connection_id=$1 AND scan_id=$2 AND order_number=$3 RETURNING missing";
/// Asks again for orders that sold here and are on no list any more.
pub const FOLLOW: &str = "UPDATE channel_order_history_members SET scan_id=$2,checked=false,missing=false,failures=0,new_order=false
           WHERE connection_id=$1 AND order_number IN (
             SELECT m.order_number FROM channel_order_history_members AS m
             WHERE m.connection_id=$1 AND m.scan_id<>$2 AND (m.read_at IS NULL OR m.read_at<=$5) AND EXISTS (
  SELECT 1 FROM channel_order_history AS h WHERE h.account_id=$3 AND h.order_number=m.order_number AND h.sold_at>$4
    AND h.facts->>'status' NOT IN ('cancelled','delivered','completed')
    AND EXISTS (SELECT 1 FROM channel_order_observations AS o
      WHERE o.account_id=$3 AND o.connection_id=$1 AND o.order_reference=h.order_number))
             ORDER BY m.read_at NULLS FIRST,m.order_number LIMIT $6)";
pub const COUNTS: &str =
    "SELECT count(*)::integer total,(count(*) FILTER(WHERE checked))::integer checked,
             (count(*) FILTER(WHERE missing))::integer missing
           FROM channel_order_history_members WHERE connection_id=$1 AND scan_id=$2";
pub const FORGET: &str = "DELETE FROM channel_order_history_members AS m WHERE m.connection_id=$1 AND m.scan_id<>$2 AND NOT EXISTS (
  SELECT 1 FROM channel_order_history AS h WHERE h.account_id=$3 AND h.order_number=m.order_number AND h.sold_at>$4
    AND h.facts->>'status' NOT IN ('cancelled','delivered','completed')
    AND EXISTS (SELECT 1 FROM channel_order_observations AS o
      WHERE o.account_id=$3 AND o.connection_id=$1 AND o.order_reference=h.order_number))";
pub const SETTLE: &str = "UPDATE channel_order_history_scans SET lease=NULL,status=$2,due_at=$3,requested_order=NULL,total=$4,
     checked=$5,page_offset=$6,last_attempt=$7,listing=$8,page_failures=$9,page_gap=$10,last_list_total=$11,
     last_read_at=CASE WHEN $12 THEN $7 ELSE last_read_at END,
     rescan_at=$13,new_orders_due_at=$14,new_orders_offset=$15,new_orders_requested=false,
     new_orders_read=$16 WHERE connection_id=$1";

/// A page of a seller's list: each order's number, and what it looked like.
#[derive(Debug, Eq, PartialEq)]
pub struct Page {
    seller: String,
    orders: Vec<(String, Option<String>)>,
    total: i64,
}

/// One order as TCGplayer shows it: `HistoricalOrder`, and how it ships.
#[derive(Debug, Eq, PartialEq)]
pub struct Detail {
    seller: String,
    order: Value,
    number: String,
    sold_at: String,
    status: &'static str,
    /// The cents of what shipping cost.
    shipping_cost: i64,
    shipping: Option<Value>,
    lines: usize,
}

/// `HistoryResult`
#[derive(Debug, Eq, PartialEq)]
pub enum Told {
    Page(Page),
    Detail(Box<Detail>),
    SignIn,
    Unavailable,
    WrongSeller,
    Missing,
    Unreadable,
}

/// What was read, and the lease it was asked for with.
#[derive(Debug, Eq, PartialEq)]
pub struct Read {
    lease: String,
    told: Told,
}

impl Read {
    /// `assertHistoryResult`, with no more orders and lines than the policy allows.
    pub fn of(value: &Value, most: i64) -> Option<Self> {
        let sent = closed(value, &["inboundKind", "lease", "result"])?;
        let lease = sent
            .get("lease")?
            .as_str()
            .filter(|lease| is_lease(lease))?;
        let told = Told::of(sent.get("result")?)?;
        let count = match &told {
            Told::Page(page) => page.orders.len(),
            Told::Detail(detail) => detail.lines,
            _ => 0,
        };
        (i64::try_from(count).ok()? <= most).then(|| Self {
            lease: lease.to_owned(),
            told,
        })
    }
}

/// Whether an order sold in a year that only JavaScript writes, by its zone.
pub fn is_far(value: &Value) -> bool {
    let sold = value
        .pointer("/result/order/soldAt")
        .and_then(Value::as_str);
    sold.is_some_and(|sold| sold.starts_with("9999-12-31"))
}

impl Told {
    fn of(value: &Value) -> Option<Self> {
        let is = |names: &[&str]| closed(value, names);
        Some(match value.get("kind")?.as_str()? {
            "page" => Self::Page(Page::of(is(&[
                "kind",
                "seller",
                "references",
                "signatures",
                "total",
            ])?)?),
            "detail" => {
                let detail = Detail::of(is(&["kind", "seller", "order", "shipping"])?)?;
                Self::Detail(Box::new(detail))
            }
            word => {
                is(&["kind"])?;
                match word {
                    "sign-in" => Self::SignIn,
                    "unavailable" => Self::Unavailable,
                    "wrong-seller" => Self::WrongSeller,
                    "missing" => Self::Missing,
                    "unreadable" => Self::Unreadable,
                    _ => return None,
                }
            }
        })
    }

    fn word(&self) -> &'static str {
        match self {
            Self::Page(_) => "page",
            Self::Detail(_) => "detail",
            Self::SignIn => "sign-in",
            Self::Unavailable => "unavailable",
            Self::WrongSeller => "wrong-seller",
            Self::Missing => "missing",
            Self::Unreadable => "unreadable",
        }
    }

    /// `historyReadAnswered`
    fn is_answer(&self) -> bool {
        matches!(self, Self::Page(_) | Self::Detail(_) | Self::Missing)
    }

    /// How long nothing is asked after this.
    fn rests(&self) -> i32 {
        match self {
            Self::Unavailable => 60_000,
            _ if self.is_answer() => 0,
            _ => 10_000,
        }
    }

    fn seller(&self) -> Option<&str> {
        match self {
            Self::Page(page) => Some(&page.seller),
            Self::Detail(detail) => Some(&detail.seller),
            _ => None,
        }
    }
}

fn seller(sent: &Map<String, Value>) -> Option<String> {
    let seller = sent.get("seller")?.as_str()?;
    is_digest(seller).then(|| seller.to_owned())
}

impl Page {
    fn of(sent: &Map<String, Value>) -> Option<Self> {
        let references = sent.get("references")?.as_array()?;
        let size = i64::try_from(references.len()).ok()?;
        let total = whole(sent.get("total")?)?;
        if size > PAGE || !(size..=MOST_ORDERS).contains(&total) {
            return None;
        }
        let looks = match sent.get("signatures") {
            None => vec![None; references.len()],
            Some(looks) => {
                let look = |look: &Value| match look {
                    Value::Null => Some(None),
                    look => look
                        .as_str()
                        .filter(|look| is_digest(look))
                        .map(|look| Some(look.to_owned())),
                };
                let looks: Vec<_> = looks.as_array()?.iter().map(look).collect::<Option<_>>()?;
                (looks.len() == references.len()).then_some(looks)?
            }
        };
        let number = |number: &Value| {
            let number = number.as_str().filter(|number| is_number(number))?;
            Some(number.to_owned())
        };
        let numbers: Vec<_> = references.iter().map(number).collect::<Option<_>>()?;
        Some(Self {
            seller: seller(sent)?,
            orders: numbers.into_iter().zip(looks).collect(),
            total,
        })
    }

    fn size(&self) -> i64 {
        self.orders.len() as i64
    }

    /// The same orders, each once and as it was told last, as two lists of a statement.
    fn lists(&self) -> [String; 2] {
        let mut orders: Map<String, Value> = Map::new();
        for (number, look) in &self.orders {
            orders.insert(number.clone(), look.clone().into());
        }
        // Neither a number nor a digest has anything in it that an array would need quoted.
        let looks = orders.values().map(|look| look.as_str().unwrap_or("NULL"));
        let looks = looks.collect::<Vec<_>>().join(",");
        let numbers = orders.keys().map(String::as_str).collect();
        [Said::list(numbers), format!("{{{looks}}}")]
    }
}

impl Detail {
    fn of(sent: &Map<String, Value>) -> Option<Self> {
        let order = sent.get("order")?;
        let fields = closed(
            order,
            &[
                "orderNumber",
                "soldAt",
                "status",
                "lines",
                "gross",
                "fees",
                "shipping",
                "refund",
            ],
        )?;
        let status = fields.get("status")?;
        let status = *STATES.iter().find(|state| status == **state)?;
        let record = json!({
            "version": 1,
            "kind": "order",
            "pullId": "history",
            "orderNumber": fields.get("orderNumber")?,
            "soldAt": fields.get("soldAt")?,
            "cancelled": status == "cancelled",
            "lines": fields.get("lines")?,
        });
        let Record::Order(read) = Record::read(&record)? else {
            return None;
        };
        let (number, lines) = (read.number.to_owned(), read.lines.len());
        let sold_at = fields.get("soldAt")?.as_str().filter(|at| is_day(at))?;
        let mut shipping_cost = 0;
        for name in ["gross", "shipping", "fees", "refund"] {
            let cents = match fields.get(name)? {
                Value::Null => None,
                cents => Some(whole(cents).filter(|cents| (0..=MOST_CENTS).contains(cents))?),
            };
            if name == "shipping" {
                shipping_cost = cents.unwrap_or(0);
            }
        }
        let shipping = match sent.get("shipping") {
            None | Some(Value::Null) => None,
            Some(shipping) => {
                let said = closed(shipping, &["type", "shipTo"])?;
                let is_read = status == "ready" && is_words(said.get("type")?.as_str()?);
                let address = said.get("shipTo")?;
                let is_usable = address.is_null() || ship_to(address).is_some();
                (is_read && is_usable).then(|| shipping.clone()).map(Some)?
            }
        };
        Some(Self {
            seller: seller(sent)?,
            order: order.clone(),
            number,
            sold_at: sold_at.to_owned(),
            status,
            shipping_cost,
            shipping,
            lines,
        })
    }
}

/// `/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`
pub fn is_lease(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => b"89ab".contains(&byte),
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// `historyReference`
fn is_number(text: &str) -> bool {
    (1..=128).contains(&text.len())
        && text.starts_with(|first: char| first.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

/// Whether a time of sale names a day there is, after the year 0.
fn is_day(text: &str) -> bool {
    rfc3339(text).is_some_and(|([year, month, day, ..], _, _)| {
        year > 0 && (1..=12).contains(&month) && day <= time::days_in_month(year, month)
    })
}

/// Whether `words` leaves a text of 128 characters or less as it is.
fn is_words(text: &str) -> bool {
    let is_odd = |c: char| c < ' ' || c == '\u{7f}';
    (1..=128).contains(&js::length(text))
        && js::trim(text) == text
        && !text.contains(is_odd)
        && !text.contains("  ")
}

/// How far the reading of a connection's orders is.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
struct Scan {
    id: String,
    /// The order that was asked for, or none for a list.
    order: Option<String>,
    offset: i64,
    is_listing: bool,
    failures: i64,
    has_gap: bool,
    last_total: Option<i64>,
    checked: i64,
    total: Option<i64>,
    rescan: Option<i64>,
    /// Of the list of orders that wait to ship.
    new_due: Option<i64>,
    new_offset: i64,
    is_new: bool,
    new_read: bool,
    asks_shipping: bool,
}

impl Scan {
    fn of(row: &Row) -> Result<Self, Failed> {
        let flag = |name: &str| crate::column(row, name)?.as_bool().ok_or_else(rows::unread);
        let known = |name: &str| match crate::column(row, name)? {
            Value::Null => Ok(None),
            _ => count(row, name).map(Some),
        };
        let at = |name: &str| match crate::column(row, name)? {
            Value::Null => Ok(None),
            _ => millis(text(row, name)?).map(Some),
        };
        let order = crate::column(row, "requested_order")?.as_str();
        Ok(Self {
            id: text(row, "scan_id")?.to_owned(),
            order: order.map(str::to_owned),
            offset: count(row, "page_offset")?,
            is_listing: flag("listing")?,
            failures: count(row, "page_failures")?,
            has_gap: flag("page_gap")?,
            last_total: known("last_list_total")?,
            checked: count(row, "checked")?,
            total: known("total")?,
            rescan: at("rescan_at")?,
            new_due: at("new_orders_due_at")?,
            new_offset: count(row, "new_orders_offset")?,
            is_new: flag("new_orders_requested")?,
            new_read: flag("new_orders_read")?,
            asks_shipping: flag("asks_shipping")?,
        })
    }

    /// A pass that is over: nothing is listed until the next one.
    fn is_idle(&self) -> bool {
        !self.is_listing && self.total.is_none()
    }

    /// Goes on after a page of the orders that wait to ship. Where its time was taken away meanwhile, it begins again.
    fn listed_new(&mut self, size: i64, total: i64, now: i64) {
        let is_unread = self.new_offset + size < total;
        let is_anew = self.new_due.is_none();
        let goes_on = !is_anew && size > 0 && is_unread;
        self.new_offset = match goes_on {
            true => next(self.new_offset, size),
            false => 0,
        };
        if goes_on {
            self.new_due = Some(now);
        }
        self.new_read = !is_anew && !is_unread;
    }

    /// Goes on after a page of all orders. An empty one before the end leaves a gap.
    fn listed(&mut self, size: i64, total: i64) {
        self.failures = 0;
        self.last_total = Some(total);
        self.is_listing = size > 0 && self.offset + size < total;
        if self.is_listing {
            self.offset = next(self.offset, size);
        }
        self.has_gap |= size == 0 && self.offset < total;
    }

    /// Goes past a page that cannot be read, or that was not there three times. Whether it does is told.
    fn passes(&mut self, is_unreadable: bool) -> bool {
        self.failures += 1;
        if !is_unreadable && self.failures < 3 {
            return false;
        }
        self.has_gap = true;
        self.failures = 0;
        self.offset += PAGE - 5;
        self.is_listing = self.offset < self.last_total.unwrap_or(PAGE);
        true
    }
}

/// Orders move between pages while they are read, so a page begins a little before the last one ended.
fn next(offset: i64, size: i64) -> i64 {
    offset + (size - (size / 2).min(5)).max(1)
}

/// A flag as a statement is given it.
fn flag(is: bool) -> &'static str {
    if is { "true" } else { "false" }
}

/// One answer, while the connection, its cutoff and its scan are held.
struct Turn<'a> {
    db: &'a mut Session,
    of: Scope<'a>,
    at: &'a str,
    now: i64,
    was: Scan,
    /// How the scan stands after it.
    next: Scan,
}

impl Turn<'_> {
    /// What was read goes where it belongs. Whether the reading goes on at once is told.
    async fn take(&mut self, told: &Told) -> Result<bool, Refusal> {
        let asked = self.was.order.clone();
        match told {
            // The pass reads these orders too, so their list waits for its next time.
            Told::Unreadable | Told::Unavailable if self.was.is_new => {
                self.next.new_offset = 0;
                Ok(true)
            }
            Told::Page(page) if self.was.is_new => {
                self.list(page).await?;
                self.next.listed_new(page.size(), page.total, self.now);
                Ok(true)
            }
            Told::Page(page) if self.was.is_listing && asked.is_none() => {
                self.list(page).await?;
                self.next.listed(page.size(), page.total);
                Ok(true)
            }
            Told::Unreadable | Told::Unavailable if self.was.is_listing && asked.is_none() => {
                Ok(self.next.passes(*told == Told::Unreadable))
            }
            Told::Detail(detail) if asked.as_deref() == Some(&*detail.number) => {
                self.order(detail).await?;
                self.answered(&detail.number, true).await?;
                Ok(true)
            }
            Told::Missing | Told::Unreadable if asked.is_some() => {
                self.answered(asked.as_deref().unwrap_or_default(), false)
                    .await?;
                Ok(true)
            }
            Told::Page(_) | Told::Detail(_) | Told::Missing | Told::Unreadable => {
                Err(Refusal::Conflict)
            }
            Told::Unavailable => match asked {
                // The others go first.
                Some(order) => self.failed(&order).await,
                None => Ok(false),
            },
            Told::SignIn | Told::WrongSeller => Ok(false),
        }
    }

    async fn list(&mut self, page: &Page) -> Result<(), Refusal> {
        let [numbers, looks] = page.lists();
        let of = [
            self.of.connection,
            &self.was.id,
            &numbers,
            &looks,
            flag(self.was.asks_shipping),
        ]
        .map(Said::from);
        let (statement, of) = match self.was.is_new {
            true => (LIST_NEW, &of[..]),
            false => (LIST, &of[..4]),
        };
        self.db.execute(statement, &Said::all(of)).await?;
        Ok(())
    }

    /// Keeps an order, records what it sold where the seller wants that, and hands it to packing.
    async fn order(&mut self, detail: &Detail) -> Result<(), Refusal> {
        let facts = js::stringify(&detail.order);
        let of = [
            self.of.account,
            &detail.number,
            &detail.sold_at,
            "connector",
            &facts,
            &self.was.id,
            self.at,
        ]
        .map(Said::from);
        self.db.execute(RECORD, &Said::all(&of)).await?;
        let record = sale::absorb(self.db, self.of, detail, self.at).await?;
        if self.was.asks_shipping {
            let of = [self.of.connection, &self.was.id, &detail.number].map(Said::from);
            let before = read_on(self.db, ASKED_BEFORE, &Said::all(&of)).await?;
            let before = before
                .first()
                .is_some_and(|row| row["shipping_read"] == true);
            sale::hand_over(self.db, self.of, (detail, &record), before, self.at).await?;
        }
        Ok(())
    }

    async fn answered(&mut self, order: &str, is_read: bool) -> Result<(), Refusal> {
        let of = [
            self.of.connection,
            &self.was.id,
            order,
            flag(is_read),
            flag(is_read && self.was.asks_shipping),
            self.at,
        ]
        .map(Said::from);
        self.db.execute(ANSWERED, &Said::all(&of)).await?;
        Ok(())
    }

    /// An order that was not there is asked for twice more. After that the pass goes on without it.
    async fn failed(&mut self, order: &str) -> Result<bool, Refusal> {
        let of = [self.of.connection, &self.was.id, order, self.at].map(Said::from);
        let failed = read_on(self.db, FAILED, &Said::all(&of)).await?;
        Ok(failed.first().is_some_and(|row| row["missing"] == true))
    }

    /// Ends the lease, and says when the next read is due.
    async fn end(mut self, told: &Told, goes_on: bool) -> Result<(), Refusal> {
        let mut due = self.now + WAIT_MS;
        let mut status = told.word();
        if !goes_on {
            self.next.new_due = Some(self.next.new_due.map_or(due, |new| new.max(due)));
        } else if self.next.is_listing {
            (status, due) = ("importing", self.now);
        } else {
            (status, due) = self.pass().await?;
        }
        let Scan {
            offset,
            is_listing,
            failures,
            has_gap,
            last_total,
            checked,
            total,
            rescan,
            new_due,
            new_offset,
            new_read,
            ..
        } = self.next;
        let whole = |number: i64| Some(number.to_string());
        let at = |at: Option<i64>| at.map(iso).transpose();
        let of = [
            Some(self.of.connection.to_owned()),
            Some(status.to_owned()),
            at(Some(due))?,
            total.and_then(whole),
            whole(checked),
            whole(offset),
            Some(self.at.to_owned()),
            Some(flag(is_listing).to_owned()),
            whole(failures),
            Some(flag(has_gap).to_owned()),
            last_total.and_then(whole),
            Some(flag(told.is_answer()).to_owned()),
            at(rescan)?,
            at(new_due)?,
            whole(new_offset),
            Some(flag(new_read).to_owned()),
        ];
        let of = of.each_ref().map(|text| Said(text.as_deref()));
        self.db.execute(SETTLE, &Said::all(&of)).await?;
        Ok(())
    }

    /// The orders of a pass are listed. Once each is read or given up, the pass is over and the next one is due in an
    /// hour. How the scan stands then, and when its next read is due, is told.
    async fn pass(&mut self) -> Result<(&'static str, i64), Refusal> {
        let of = self.of;
        let oldest = iso(self.now - FOLLOWED_MS)?;
        let followed = [of.connection, &self.was.id, of.account, &oldest];
        if self.was.is_listing && !self.next.has_gap {
            let (before, most) = (iso(self.now - FOLLOWED_AGAIN_MS)?, FOLLOWED.to_string());
            let [connection, scan, account, oldest] = followed;
            let asks = [connection, scan, account, oldest, &before, &most].map(Said::from);
            self.db.execute(FOLLOW, &Said::all(&asks)).await?;
        }
        let scan = [of.connection, &self.was.id].map(Said::from);
        let counts = read_on(self.db, COUNTS, &Said::all(&scan)).await?;
        let counts = counts.first().ok_or_else(rows::unread)?;
        let (total, missing) = (count(counts, "total")?, count(counts, "missing")?);
        let was_over = self.was.is_idle();
        self.next.checked = count(counts, "checked")?;
        self.next.total = Some(total);
        let waits = self.next.checked + missing < total;
        if !was_over && waits {
            return Ok(("importing", self.now));
        }
        self.next.total = None;
        let status = match self.next.has_gap || missing > 0 {
            true => "gaps",
            false => "sampled",
        };
        let rescan = match self.next.rescan {
            Some(rescan) if was_over => rescan,
            _ => self.now + PASS_MS,
        };
        self.next.rescan = Some(rescan);
        if !was_over && !self.next.has_gap {
            let of = followed.map(Said::from);
            self.db.execute(FORGET, &Said::all(&of)).await?;
        }
        Ok((status, if waits { self.now } else { rescan }))
    }
}

/// `settleHistory`. The lock of the cutoff comes first, as where the seller turns automatic sales on or off: an order is
/// judged by the cutoff that stands, and none is taken for read that is to be read again.
async fn settle(db: &mut Session, of: Scope<'_>, read: Read) -> Result<(), Refusal> {
    let Read { lease, mut told } = read;
    let at = now();
    let lock = js::stringify(&json!(["channels.order-absorption", of.connection]));
    db.query(LOCK, &Said::all(&[(&*lock).into()])).await?;
    opens(db, of.account).await?;
    let asked = [of.connection, of.account, of.pairing, &lease, &at].map(Said::from);
    let scan = read_on(db, SCAN, &Said::all(&asked)).await?;
    let was = Scan::of(scan.first().ok_or(Refusal::Conflict)?)?;
    let turn = (format!("history:{lease}"), &*lease);
    if !rest(db, of, (&turn.0, turn.1), told.rests(), &at).await? {
        return Err(Refusal::Conflict);
    }
    if let Some(seller) = told.seller() {
        // That another seller is signed in is kept, and nothing of theirs is.
        if !binds(db, of, seller, &at).await? {
            told = Told::WrongSeller;
        }
    }
    let mut next = was.clone();
    next.new_read &= !matches!(told, Told::SignIn | Told::WrongSeller);
    let mut turn = Turn {
        db,
        of,
        now: millis(&at)?,
        at: &at,
        was,
        next,
    };
    let goes_on = turn.take(&told).await?;
    turn.end(&told, goes_on).await
}

/// `lockTcgplayerSellerAccount`: nothing is taken for an account that closes, and none closes meanwhile.
pub async fn opens(db: &mut Session, account: &str) -> Result<(), Refusal> {
    let account = [Said::from(account)];
    db.execute(upload::SELLER, &Said::all(&account)).await?;
    let seller = read_on(db, upload::CLOSED, &Said::all(&account)).await?;
    let is_closed = seller.first().and_then(|row| row["closed"].as_bool());
    match is_closed.ok_or_else(rows::unread)? {
        true => Err(Refusal::NotAllowed),
        false => Ok(()),
    }
}

/// `bindTcgplayerSeller`: whether the connection is this seller's, as it is from the first read on.
pub async fn binds(
    db: &mut Session,
    of: Scope<'_>,
    seller: &str,
    at: &str,
) -> Result<bool, Refusal> {
    let is = [of.connection, of.account, seller, at].map(Said::from);
    let bound = read_on(db, SELLER, &Said::all(&is)).await?;
    let bound = bound.first().ok_or_else(rows::unread)?;
    Ok(text(bound, "seller_digest")? == seller)
}
impl Connector {
    /// Takes what an extension has read of a seller's orders.
    pub async fn read(
        &self,
        which: Which<'_>,
        by: (&str, &Grant),
        read: Read,
        identity: &mut Identity,
    ) -> Result<(), Refusal> {
        let of = Scope {
            connection: which.id,
            pairing: by.1.binding()?.pairing,
            grant: by.1.id()?,
            account: which.account,
        };
        let mut held = self.hold(which).await?;
        let taken = async {
            self.let_in(&mut held, which, by, identity).await?;
            if !held.standing.is_active() {
                return Err(Refusal::NotAllowed);
            }
            settle(&mut held.db, of, read).await
        };
        let taken = taken.await;
        finish(held.db, taken).await
    }
}
