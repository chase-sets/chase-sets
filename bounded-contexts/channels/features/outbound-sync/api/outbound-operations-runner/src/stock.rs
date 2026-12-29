//! What eBay's own sold count says of a listing's stock
//! (`ebay-publication/domain/stock.ts`). Times are milliseconds since the epoch.

const DAY: i64 = 86_400_000;
/// Sales eBay counts but no order explains are accepted as settled after this long.
pub const UNEXPLAINED_FOR: i64 = 7 * DAY;
/// While a sale is still unread, the listing is compared again this often.
pub const RECHECK: i64 = DAY / 4;

/// `EbaySalesLedger`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ledger {
    /// The part of eBay's sold count that needs no order.
    pub base: i64,
    /// Units of read orders already taken out of stock.
    pub counted: i64,
    /// Units of read orders that are still in Chase Sets' stock count.
    pub open: i64,
    pub unexplained: Option<Unexplained>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unexplained {
    pub quantity: i64,
    pub since: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Weighed {
    pub ledger: Ledger,
    /// How many units eBay sold that Chase Sets' own count still includes, so they
    /// are never offered a second time.
    pub unread: i64,
    /// Whether eBay's count can be trusted to say that nothing just sold.
    pub known: bool,
}

/// `weighEbaySales`.
pub fn weigh(ledger: Ledger, sold: Option<i64>, now: i64) -> Weighed {
    let Ledger { counted, open, .. } = ledger;
    let mut base = ledger.base;
    if sold.is_none() && base + counted > 0 {
        return Weighed {
            ledger,
            unread: open,
            known: false,
        };
    }
    let mut quantity = (sold.unwrap_or(0) - base - counted - open).max(0);
    let before = ledger.unexplained;
    let mut unexplained = (quantity > 0).then(|| Unexplained {
        quantity: before.map_or(quantity, |before| before.quantity.min(quantity)),
        since: before.map_or(now, |before| before.since),
    });
    if let Some(settled) = unexplained.filter(|sales| now - sales.since >= UNEXPLAINED_FOR) {
        base += settled.quantity;
        quantity -= settled.quantity;
        unexplained = (quantity > 0).then_some(Unexplained {
            quantity,
            since: now,
        });
    }
    Weighed {
        ledger: Ledger {
            base,
            unexplained,
            ..ledger
        },
        unread: open + quantity,
        known: true,
    }
}

/// `ebayQuantityToShow`. Taking a listing off sale is left to the delist that
/// follows.
pub fn to_show(wanted: i64, available: Option<i64>, unread: i64, known: bool) -> i64 {
    let quantity = (wanted - unread).max(0);
    let Some(available) = available else {
        return quantity;
    };
    if !known && quantity > available {
        return available;
    }
    if quantity > 0 {
        quantity
    } else {
        available.min(1)
    }
}
