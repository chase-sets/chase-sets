//! One order, or the summary of one pull of orders, as a seller's connector sent
//! it: the closed shape the incumbent admits (`assertTcgplayerOrderRecord`) and
//! the reference it was admitted under.
use chase_sets_channels_observation_retry_runner::observation::{
    canonical, quoted, rfc3339, sha256,
};
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value};
use std::collections::HashSet;

const SIZE_LIMIT: usize = 262_144;
const LINES: usize = 500;
const PAGES: usize = 1_000;
const ORDERS: i64 = 100_000;
const UNKNOWN: [&str; 4] = [
    "page-cap",
    "detail-missing",
    "pagination-drift",
    "request-failed",
];

/// `historyAbsorptionPullId`: the pull of the orders Channels composes itself,
/// from the order history the connector read. A connector may not claim it.
pub const HISTORY_PULL: &str = "history-absorption.v1";
const CANARY: &str = "ready-to-ship-canary:";

#[derive(Debug, Clone, PartialEq)]
pub enum Record<'v> {
    Order(Order<'v>),
    Summary(Summary<'v>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Order<'v> {
    pub pull: &'v str,
    pub number: &'v str,
    /// `Date.parse(soldAt)`, which `toISOString` can render.
    pub sold: i64,
    pub cancelled: bool,
    pub lines: Vec<Line<'v>>,
}

/// What TCGplayer did not say about a card is None.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Line<'v> {
    pub product: Option<&'v str>,
    pub sku: Option<&'v str>,
    pub unit_price: &'v str,
    pub quantity: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Summary<'v> {
    pub pull: &'v str,
    pub orders: i64,
    /// `pullSummaryGap`: why the pull may not have shown every order.
    pub gap: Option<&'static str>,
}

impl<'v> Record<'v> {
    /// None is a record that is refused.
    pub fn read(value: &'v Value) -> Option<Self> {
        let data = value.as_object()?;
        let record = match data.get("kind")?.as_str()? {
            "order" => Self::Order(order(data)?),
            "summary" => Self::Summary(summary(data)?),
            _ => return None,
        };
        let whole =
            data.get("version")?.as_f64()? == 1.0 && js::stringify(value).len() <= SIZE_LIMIT;
        whole.then_some(record)
    }

    pub fn pull(&self) -> &'v str {
        match self {
            Self::Order(order) => order.pull,
            Self::Summary(summary) => summary.pull,
        }
    }

    /// `composeTcgplayerOrderInbound`'s reference for `value`, which this is read
    /// from.
    pub fn reference(&self, value: &Value) -> String {
        let (kind, basis) = match self {
            Self::Order(order) => (
                "tcgo",
                format!(
                    "[\"tcgplayer-order-admission/v1\",{},{},{}]",
                    quoted(order.pull),
                    quoted(order.number),
                    canonical(value)
                ),
            ),
            Self::Summary(summary) => (
                "tcgp",
                format!(
                    "[\"tcgplayer-pull-summary/v1\",{},{}]",
                    quoted(summary.pull),
                    canonical(value)
                ),
            ),
        };
        format!("{kind}.v1:{}", sha256(&basis))
    }
}

/// `canaryPageClaim`: the page an order was read from ahead of its pull.
pub fn canary(pull: &str) -> Option<&str> {
    pull.strip_prefix(CANARY)
}

/// What was read of the orders one pull showed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Orders {
    pub reads: i64,
    /// Reads of different orders.
    pub orders: i64,
    /// Outcomes that leave something undone.
    pub gaps: i64,
    /// A read is not completed.
    pub unsettled: bool,
}

impl Orders {
    /// Why a pull may not have shown every order, or has one that is not
    /// settled. `summaries` holds the first two of the pull.
    pub fn incomplete(self, summaries: &[Summary<'_>]) -> Option<&'static str> {
        let summary = match summaries {
            [] => return Some("summary-missing"),
            [summary] => summary,
            _ => return Some("summary-conflict"),
        };
        if summary.gap.is_some() {
            summary.gap
        } else if self.orders != self.reads {
            Some("order-repeated")
        } else if self.orders != summary.orders {
            Some("detail-missing")
        } else if self.unsettled {
            Some("interpretation-pending")
        } else {
            (self.gaps > 0).then_some("line-gaps")
        }
    }
}

fn order(data: &Map<String, Value>) -> Option<Order<'_>> {
    closed(
        data,
        &[
            "version",
            "kind",
            "pullId",
            "orderNumber",
            "soldAt",
            "cancelled",
            "lines",
        ],
    )?;
    let lines = data.get("lines")?.as_array()?;
    if lines.len() > LINES {
        return None;
    }
    Some(Order {
        pull: name(data, "pullId")?,
        number: name(data, "orderNumber")?,
        sold: instant(data.get("soldAt")?.as_str()?)?,
        cancelled: data.get("cancelled")?.as_bool()?,
        lines: lines.iter().map(line).collect::<Option<_>>()?,
    })
}

fn line(value: &Value) -> Option<Line<'_>> {
    let line = value.as_object()?;
    closed(line, &["productId", "skuId", "quantity", "unitPriceAmount"])?;
    Some(Line {
        product: number_id(line.get("productId")?)?,
        sku: number_id(line.get("skuId")?)?,
        quantity: integer(line, "quantity", 1, 1_000_000)?,
        unit_price: amount(line.get("unitPriceAmount")?.as_str()?)?,
    })
}

fn summary(data: &Map<String, Value>) -> Option<Summary<'_>> {
    closed(
        data,
        &[
            "version",
            "kind",
            "pullId",
            "totalOrders",
            "pages",
            "range",
            "filter",
            "completion",
            "unknownReason",
        ],
    )?;
    let orders = integer(data, "totalOrders", 0, ORDERS)?;
    let pages = data.get("pages")?.as_array()?;
    if pages.len() > PAGES {
        return None;
    }
    let pages: Vec<Page> = pages.iter().map(page).collect::<Option<_>>()?;
    let range = data.get("range")?.as_object()?;
    closed(range, &["from", "to"])?;
    let end = |name| instant(range.get(name)?.as_str()?);
    let filter = data.get("filter")?.as_str()?;
    if end("from")? > end("to")? || !["all", "unshipped", "shipped"].contains(&filter) {
        return None;
    }
    let unknown = data.get("unknownReason")?;
    let gap = match data.get("completion")?.as_str()? {
        "complete" if unknown.is_null() => missed(orders, &pages),
        "unknown" => {
            let named = |known: &&str| unknown.as_str() == Some(*known);
            Some(UNKNOWN.into_iter().find(named)?)
        }
        _ => return None,
    };
    Some(Summary {
        pull: name(data, "pullId")?,
        orders,
        gap,
    })
}

struct Page {
    offset: i64,
    count: i64,
    orders: i64,
}

fn page(value: &Value) -> Option<Page> {
    let page = value.as_object()?;
    closed(page, &["offset", "count", "totalOrders"])?;
    Some(Page {
        offset: integer(page, "offset", 0, ORDERS)?,
        count: integer(page, "count", 0, ORDERS)?,
        orders: integer(page, "totalOrders", 0, ORDERS)?,
    })
}

/// What the pages of a pull that ended leave out.
fn missed(orders: i64, pages: &[Page]) -> Option<&'static str> {
    let mut offset = 0;
    let mut seen = HashSet::new();
    for page in pages {
        if !seen.insert(page.offset)
            || page.offset != offset
            || page.orders != orders
            || (page.count == 0 && orders != 0)
        {
            return Some("pagination-drift");
        }
        offset += page.count;
    }
    (pages.is_empty() || offset != orders).then_some("missing-page")
}

/// `assertClosedRecord`'s keys. One that is missing is refused where it is read.
fn closed(record: &Map<String, Value>, allowed: &[&str]) -> Option<()> {
    let known = |key: &String| allowed.contains(&key.as_str());
    record.keys().all(known).then_some(())
}

/// `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`.
fn name<'v>(record: &'v Map<String, Value>, key: &str) -> Option<&'v str> {
    let text = record.get(key)?.as_str()?;
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"._:-".contains(&b);
    ((1..=128).contains(&text.len())
        && text.as_bytes()[0].is_ascii_alphanumeric()
        && text.bytes().all(plain))
    .then_some(text)
}

/// Null, or `/^[1-9]\d{0,19}$/`.
fn number_id(value: &Value) -> Option<Option<&str>> {
    if value.is_null() {
        return Some(None);
    }
    let text = value.as_str()?;
    ((1..=20).contains(&text.len())
        && text.bytes().all(|b| b.is_ascii_digit())
        && !text.starts_with('0'))
    .then_some(Some(text))
}

/// `/^(0|[1-9]\d{0,9})\.\d{2}$/`.
fn amount(text: &str) -> Option<&str> {
    let (whole, cents) = text.split_once('.')?;
    let digits = |text: &str| text.bytes().all(|b| b.is_ascii_digit());
    (cents.len() == 2
        && digits(cents)
        && (1..=10).contains(&whole.len())
        && digits(whole)
        && (whole == "0" || !whole.starts_with('0')))
    .then_some(text)
}

fn integer(record: &Map<String, Value>, key: &str, least: i64, most: i64) -> Option<i64> {
    let value = record.get(key)?.as_f64()?;
    (value.fract() == 0.0 && value >= least as f64 && value <= most as f64).then_some(value as i64)
}

/// `assertRfc3339Instant` and `Date.parse`, to milliseconds. As V8 has it, a day
/// after its month's last goes on into the next month, 24:00:00 is the next
/// midnight and a fraction keeps its first three digits. None is also a time its
/// zone takes out of the years 0 to 9999.
fn instant(text: &str) -> Option<i64> {
    let ([year, month, day, hour, minute, second], fraction, zone) = rfc3339(text)?;
    let digits = fraction.bytes().skip(1);
    let midnight = (hour, minute, second) == (24, 0, 0) && digits.clone().all(|b| b == b'0');
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(hour < 24 || midnight)
        || minute > 59
        || second > 59
    {
        return None;
    }
    let kept = digits.chain(*b"000").take(3);
    let millis = kept.fold(0, |millis, digit| millis * 10 + i64::from(digit - b'0'));
    let offset = match zone.as_bytes() {
        [sign, zone @ ..] if zone.len() == 5 => {
            let two = |at: usize| i64::from(zone[at] - b'0') * 10 + i64::from(zone[at + 1] - b'0');
            let (hours, minutes) = (two(0), two(3));
            if hours > 23 || minutes > 59 {
                return None;
            }
            (hours * 60 + minutes) * if *sign == b'-' { -1 } else { 1 }
        }
        _ => 0,
    };
    let minutes = (time::days_from_civil(year, month, day) * 24 + hour) * 60 + minute - offset;
    let at = (minutes * 60 + second) * 1000 + millis;
    time::iso(at).map(|_| at)
}
