//! Which lines of an order record a sale, and what the seller is asked about it.
use crate::record::{Line, Order};

/// `snapshotIntervalLeadMs` counts in the cutoff the seller's switch stored, so
/// only the lead of a stock count is applied here: `stockCountLeadMs`.
pub(crate) const COUNT_LEAD_MS: i64 = 3_600_000;
/// The most one line's quantity can say.
const UNITS: i64 = 1_000_000;

pub const UNIDENTIFIED: &str = "tcgplayer-order-identity-ambiguous";
pub const REFUSED: &str = "tcgplayer-order-recording-refused";
pub const UNMAPPED: &str = "tcgplayer-order-unmapped";
pub const BACKDATED: &str = "backdated-sale";
const CANCELLED: &str = "tcgplayer-order-cancelled";
const IN_INTERVAL: &str = "tcgplayer-order-in-snapshot-interval";

/// `SaleAbsorptionClass`: what the connection's cutoff allows an order from the
/// seller's history to record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Absorbed {
    Sale,
    /// Made while the seller's stock was being read, so it may be counted already.
    Interval,
    /// Older than that.
    History,
    /// The seller has automatic sales turned off.
    Off,
}

/// `classifySaleAbsorption`, for a cutoff and the start of the interval before
/// it, in milliseconds.
pub fn absorbed(from: Option<i64>, interval: Option<i64>, sold: i64) -> Absorbed {
    match (from, interval) {
        (None, _) => Absorbed::Off,
        (Some(from), _) if sold >= from => Absorbed::Sale,
        (_, Some(interval)) if sold >= interval => Absorbed::Interval,
        _ => Absorbed::History,
    }
}

/// `StockCountClass`: whether stock counted since a sale leaves its units out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Counted {
    No,
    /// Only the seller knows.
    Unsure,
    Yes,
}

/// `classifyStockCount`.
pub fn counted(counted: i64, corrected: Option<i64>, sold: i64) -> Counted {
    if sold < counted - COUNT_LEAD_MS {
        Counted::Yes
    } else if sold < counted || corrected.is_some_and(|corrected| sold < corrected) {
        Counted::Unsure
    } else {
        Counted::No
    }
}

/// What one line of an order does: `SaleLineStep`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// It has no usable product and SKU.
    Unidentified,
    /// Its sale is recorded with these facts.
    Recorded,
    /// Its sale is recorded with others, and is never written again.
    Changed,
    Record,
    /// It records nothing.
    Leave,
    /// The order began recording from a read with other lines.
    Refused,
}

/// What `saleLineStep` decides a line from.
#[derive(Debug, Clone, Copy)]
pub struct Known {
    pub ambiguous: bool,
    pub cancelled: bool,
    /// None when no sale is recorded for it; otherwise whether its facts are these.
    pub recorded: Option<bool>,
    /// None for an order a connector sent.
    pub absorbed: Option<Absorbed>,
    /// The order began recording from a read whose lines differ.
    pub reread: bool,
    /// This read marked the line before an earlier attempt stopped.
    pub started: bool,
}

impl Known {
    pub fn step(self) -> Step {
        let admits = matches!(self.absorbed, None | Some(Absorbed::Sale));
        match self.recorded {
            _ if self.ambiguous => {
                let hopeless = self.cancelled || self.reread || !admits;
                if self.absorbed.is_some() && hopeless {
                    Step::Leave
                } else {
                    Step::Unidentified
                }
            }
            Some(true) => Step::Recorded,
            Some(false) => Step::Changed,
            // Inventory may already hold its sale.
            None if self.started => Step::Record,
            None if self.cancelled => Step::Leave,
            None if self.reread => Step::Refused,
            None if admits => Step::Record,
            None => Step::Leave,
        }
    }
}

/// What `orderLevelOutcomes` decides an order from, beside its lines.
#[derive(Debug, Clone, Copy, Default)]
pub struct Whole {
    pub cancelled: bool,
    pub lines: usize,
    /// Lines with a recorded sale, or one that some read began recording.
    pub recorded: usize,
    /// Lines the cutoff left without a sale.
    pub left: usize,
    /// Lines only the seller can tell from a count of their stock.
    pub unsure: usize,
    /// The seller settled the stock of the lines without a sale.
    pub settled: bool,
    /// A line an earlier read recorded is not in this one.
    pub missing: bool,
    pub reread: bool,
    /// None for an order a connector sent.
    pub absorbed: Option<Absorbed>,
}

/// Whether an outcome leaves something undone, and what the seller is asked.
pub type Said = (bool, Option<&'static str>);

impl Whole {
    pub fn outcomes(self) -> Vec<Said> {
        let mut said = Vec::new();
        let empty = self.absorbed.is_none() && self.lines == 0;
        if self.cancelled && (self.recorded > 0 || self.settled || empty) {
            said.push((false, Some(CANCELLED)));
        }
        if self.unsure > 0 || (self.left > 0 && self.absorbed == Some(Absorbed::Interval)) {
            said.push((false, Some(IN_INTERVAL)));
        }
        if self.absorbed.is_some() && !self.cancelled && (self.missing || self.reread) {
            said.push((true, Some(REFUSED)));
        }
        if self.left > 0 && self.absorbed == Some(Absorbed::Off) {
            said.push((true, None));
        }
        said
    }
}

/// `ambiguousLineIndexes`: lines TCGplayer did not identify, or named twice.
pub fn ambiguous(lines: &[Line<'_>], at: usize) -> bool {
    let Line { product, sku, .. } = lines[at];
    let same = |line: &&Line<'_>| (line.product, line.sku) == (product, sku);
    product.is_none() || sku.is_none() || lines.iter().filter(same).count() > 1
}

/// What a read sold, whether or not it was cancelled later: equal for two reads
/// when `absorbedLineFacts` renders the same text for both.
#[derive(Debug, PartialEq, Eq)]
pub struct Facts<'v> {
    sold: i64,
    lines: Vec<Line<'v>>,
}

impl<'v> Facts<'v> {
    pub fn of(order: &Order<'v>) -> Self {
        let mut lines = merged(&order.lines);
        lines.sort_unstable();
        let sold = order.sold;
        Self { sold, lines }
    }
}

/// `mergeRepeatedSaleLines`: rows of one product, SKU and price are one line of
/// their summed quantity, as far as a line can say it.
pub(crate) fn merged<'v>(lines: &[Line<'v>]) -> Vec<Line<'v>> {
    let mut merged: Vec<Line<'v>> = Vec::with_capacity(lines.len());
    for line in lines {
        let known = line.product.is_some() && line.sku.is_some();
        let first = merged.iter_mut().find(|first| {
            known
                && (first.product, first.sku, first.unit_price)
                    == (line.product, line.sku, line.unit_price)
        });
        match first {
            Some(first) if first.quantity + line.quantity <= UNITS => {
                first.quantity += line.quantity;
            }
            _ => merged.push(*line),
        }
    }
    merged
}
