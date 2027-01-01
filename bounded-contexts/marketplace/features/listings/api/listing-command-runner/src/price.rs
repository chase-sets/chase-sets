//! `UpdateListingPrice`: what a price command makes of its listing.
use crate::{Decision, Listed, Price, create::CREATED};
use chase_sets_marketplace_inventory_supply_runner::listing::{Listing, Status};
use chase_sets_marketplace_listing_stock_runner::{
    Stop,
    terms::{Cents, Terms, Unquoted, requote},
};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

pub const UPDATED: &str = "marketplace.listing.price-updated";
pub const CAPPED: &str = "marketplace.listing.quantity-cap-updated";

pub(crate) const NOT_FOUND: &str = "Listing not found.";
pub(crate) const CHANNEL_ONLY: &str = "Native commands are not allowed for a channel-only Listing.";
pub(crate) const UNPRICED: &str = "Listing price is missing.";
pub(crate) const WITHDRAWN: &str = "Withdrawn listings cannot be updated.";
pub(crate) const UNCOVERED: &str = "Price edit fee locks must cover listed quantity.";
pub(crate) const CURRENCY: &str = "Price currency code must be a three-letter ISO-4217 code.";
/// The incumbent puts the amount's name before the end of it.
pub(crate) const FREE: &str = "Price amount must be greater than zero.";
/// What a price is told before the terms in force are asked for a new listing.
pub(crate) const UNREADABLE: &str =
    "Listing price must use dollars and cents within the supported money range.";
pub(crate) const NOTHING: &str = "Listing price must be greater than zero.";
/// For a price that is less than its own fee.
pub const BELOW_FEE: &str = "The sales fee is more than this price, so a sale would cost \
                                    you money. Enter a higher price.";
/// For any other `CommercialTermsDomainError`, whose own text names the account.
pub const TERMS: &str = "We couldn't work out the sales fee for this price, so nothing was \
                                changed. Check the price or contact support.";

/// What a listing says of its price.
pub(crate) struct Priced<'a> {
    item: &'a Value,
    pub amount: &'a Value,
    pub currency: &'a Value,
    locks: &'a Value,
}

impl<'a> Priced<'a> {
    /// `None` for a listing that was never created.
    fn fold(history: &'a [Fact]) -> Option<Self> {
        let mut found: Option<Self> = None;
        for event in history {
            let data = &event.payload;
            if event.kind == CREATED {
                found = Some(Self {
                    item: &data["inventoryItemId"],
                    amount: &data["priceAmount"],
                    currency: &data["priceCurrencyCode"],
                    locks: &data["feeLocks"],
                });
                continue;
            }
            let Some(found) = found.as_mut() else {
                continue;
            };
            match event.kind.as_str() {
                UPDATED => {
                    found.amount = &data["priceAmount"];
                    found.currency = &data["priceCurrencyCode"];
                    found.locks = &data["feeLocks"];
                }
                CAPPED => found.locks = &data["feeLocks"],
                _ => {}
            }
        }
        found
    }
}

/// `loadOwnedListing`: `None` for a listing that was never created or that is not
/// the seller `account`'s, `Unknown` for one that cannot be read.
pub(crate) fn owned<'a>(
    history: &'a [Fact],
    id: &str,
    account: &str,
) -> Result<Option<(Priced<'a>, Listing)>, Decision> {
    let Some(stored) = Priced::fold(history) else {
        return Ok(None);
    };
    let item = stored.item.as_str().ok_or(Decision::Unknown)?;
    let listing = Listing::fold(history, id, item).map_err(|_| Decision::Unknown)?;
    let listing = listing.filter(|listing| listing.account == account);
    Ok(listing.map(|listing| (stored, listing)))
}

/// The listing `id` as its seller `account` has it.
pub fn listed(history: &[Fact], id: &str, account: &str) -> Result<Option<Listed>, Decision> {
    let Some((stored, listing)) = owned(history, id, account)? else {
        return Ok(None);
    };
    let text = |value: &Value| match value {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text.clone())),
        _ => Err(Decision::Unknown),
    };
    Ok(Some(Listed {
        version: history.last().map_or(0, |event| event.version),
        amount: text(stored.amount)?,
        currency: text(stored.currency)?,
        cap: listing.cap,
        withdrawn: listing.status == Status::Withdrawn,
    }))
}

/// `normalizePriceAmount`, which a new listing's price is held against before its fee
/// is worked out.
pub(crate) fn check(amount: &str) -> Result<(), Decision> {
    match Cents::parse(amount) {
        Ok(Cents::ZERO) => Err(Decision::refused(NOTHING)),
        Ok(_) => Ok(()),
        Err(_) => Err(Decision::refused(UNREADABLE)),
    }
}

/// The lock of `units` at `amount` by the terms in force for the seller.
pub fn quote(terms: &Terms, units: i64, amount: &str, at: &str) -> Result<Value, Decision> {
    let seller = terms.account.as_ref().ok_or(Decision::Unknown)?;
    let lock = terms.tranche(units, amount, seller, at);
    lock.map_err(|unquoted| match unquoted {
        Unquoted::Fee => Decision::refused(BELOW_FEE),
        Unquoted::Stopped(Stop::Poison) => Decision::refused(TERMS),
        Unquoted::Stopped(Stop::Stall) => Decision::Unknown,
    })
}

/// `quote` for a price of a batch, which is refused for a seller Commercial Terms does
/// not have yet: the batch keeps that answer, and its seller is told that nothing was
/// changed.
pub(crate) fn quoted(terms: &Terms, amount: &str, at: &str) -> Result<(), Decision> {
    if terms.account.is_none() {
        return Err(Decision::refused(TERMS));
    }
    quote(terms, 1, amount, at).map(|_| ())
}

/// A stored lock at another amount.
fn requoted(lock: &Value, amount: Cents) -> Result<Value, Decision> {
    requote(lock, amount).map_err(|unquoted| match unquoted {
        Unquoted::Fee => Decision::refused(BELOW_FEE),
        Unquoted::Stopped(_) => Decision::Unknown,
    })
}

/// The stored `locks` of a listing at another price, each by its own terms.
pub fn relocked(locks: &[Value], amount: &str) -> Result<Vec<Value>, Decision> {
    let amount = Cents::parse(amount).map_err(|_| Decision::refused(TERMS))?;
    locks.iter().map(|lock| requoted(lock, amount)).collect()
}

/// The payload of the event `price` makes of the listing with this `history`, or
/// `None` where it changes nothing. Each unit keeps the terms it was listed at.
///
/// `quoted` is why the terms in force for the seller `account` do not allow the
/// price. The incumbent asks that first, and does no more with a quote it gets.
pub fn decide(
    history: &[Fact],
    account: &str,
    price: &Price,
    quoted: Result<(), Decision>,
) -> Result<Option<Value>, Decision> {
    let owned = owned(history, &price.listing, account)?;
    let (stored, listing) = owned.ok_or_else(|| Decision::refused(NOT_FOUND))?;
    if !listing.native {
        return Err(Decision::refused(CHANNEL_ONLY));
    }
    if stored.amount.is_null() {
        return Err(Decision::refused(UNPRICED));
    }

    quoted?;
    let amount = Cents::parse(&price.amount).map_err(|_| Decision::refused(TERMS))?;
    let locks = stored.locks.as_array().ok_or(Decision::Unknown)?;
    let requoted = relocked(locks, &price.amount)?;

    if listing.status == Status::Withdrawn {
        return Err(Decision::refused(WITHDRAWN));
    }
    let units: Option<i64> = requoted.iter().map(|lock| lock["unitCount"].as_i64()).sum();
    let covering = requoted.last().filter(|_| units == Some(listing.cap));
    let current = covering.ok_or_else(|| Decision::refused(UNCOVERED))?;
    if amount == Cents::ZERO {
        return Err(Decision::refused(FREE));
    }
    let currency = currency(&price.currency).ok_or_else(|| Decision::refused(CURRENCY))?;

    let standing = cents(stored.amount)? == amount && *stored.currency == *currency;
    if standing && unchanged(locks, &requoted)? {
        return Ok(None);
    }
    let mut payload = json!({
        "priceAmount": amount.to_string(),
        "priceCurrencyCode": currency,
        "feeLocks": requoted,
    });
    for (name, value) in projected(current) {
        payload[name] = value;
    }
    Ok(Some(payload))
}

/// `areFeeLockQuotesUnchanged`.
fn unchanged(locks: &[Value], next: &[Value]) -> Result<bool, Decision> {
    for (lock, next) in locks.iter().zip(next) {
        for name in ["marketplaceSalesFeeUnitAmount", "sellerNetUnitAmount"] {
            if cents(&lock[name])? != cents(&next[name])? {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

pub(crate) fn cents(amount: &Value) -> Result<Cents, Decision> {
    let cents = amount.as_str().map(Cents::parse);
    cents.and_then(Result::ok).ok_or(Decision::Unknown)
}

/// `normalizeListingPriceCurrencyCode`.
pub(crate) fn currency(code: &str) -> Option<String> {
    let code = js::trim(code).to_uppercase();
    let plain = code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase());
    plain.then_some(code)
}

/// `feeLockProjectionFields` of a listing's last lock, without the locks.
pub fn projected(lock: &Value) -> [(&'static str, Value); 7] {
    let of = |name: &'static str| (name, lock[name].clone());
    let term = |name: &'static str| (name, lock["terms"][name].clone());
    [
        of("marketplaceSalesFeeUnitAmount"),
        of("sellerNetUnitAmount"),
        term("shippingAllowancePercentageBps"),
        term("termsScheduleId"),
        term("termsAgreementId"),
        term("termsResolvedAt"),
        of("feeQuoteFingerprint"),
    ]
}
