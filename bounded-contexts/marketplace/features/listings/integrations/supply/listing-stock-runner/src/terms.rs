//! `resolveListingTerms`, the fee-lock tranche it gives added units and a stored
//! lock at another price.
use crate::Stop;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::fmt;

/// `MONEY_AMOUNT_MAX_CENTS`.
const MAX: i128 = 999_999_999_999;
/// `DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS`.
const SHIPPING: i64 = 500;

/// A `MoneyAmount`, in whole cents.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Cents(i128);

impl Cents {
    pub const ZERO: Self = Self(0);

    /// `centsToMoneyAmount`'s range.
    fn new(cents: i128) -> Result<Self, Stop> {
        let within = (0..=MAX).contains(&cents);
        within.then_some(Self(cents)).ok_or(Stop::Poison)
    }

    /// `normalizeMoneyAmount` with `allowZero`.
    pub fn parse(text: &str) -> Result<Self, Stop> {
        let text = js::trim(text);
        let (whole, fraction) = text.split_once('.').unwrap_or((text, "00"));
        let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
        if !digits(whole) || !digits(fraction) || fraction.len() > 2 {
            return Err(Stop::Poison);
        }
        // More digits than this reads is over the limit too.
        let cents = format!("{whole}{fraction:0<2}").parse();
        Self::new(cents.map_err(|_| Stop::Poison)?)
    }

    pub fn count(self) -> i128 {
        self.0
    }
}

impl fmt::Display for Cents {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{:02}", self.0 / 100, self.0 % 100)
    }
}

/// Why a price has no lock.
#[derive(Debug, PartialEq, Eq)]
pub enum Unquoted {
    /// `SalesFeeExceedsPriceError`: the fee is more than the price.
    Fee,
    Stopped(Stop),
}

impl From<Stop> for Unquoted {
    fn from(stop: Stop) -> Self {
        Self::Stopped(stop)
    }
}

impl From<Unquoted> for Stop {
    fn from(unquoted: Unquoted) -> Self {
        match unquoted {
            Unquoted::Fee => Self::Poison,
            Unquoted::Stopped(stop) => stop,
        }
    }
}

/// The seller's `commercial_terms_account_pages` row.
#[derive(Clone, Debug, Default)]
pub struct Account {
    pub kind: Option<String>,
    pub status: Option<String>,
    /// The founders window, in PostgreSQL's text.
    pub founders: (Option<String>, Option<String>),
}

/// An active fee schedule or agreement. An agreement has no cap.
#[derive(Clone, Debug, Default)]
pub struct Policy {
    pub id: String,
    pub bps: Option<i32>,
    pub fixed: Option<String>,
    pub cap: Option<String>,
    pub shipping: Option<i32>,
}

/// Whether a founders window covers `at`: its start is in it and its end is not.
/// The end is read once the window has begun.
fn covers((start, end): &(Option<String>, Option<String>), at: &str) -> Result<bool, Stop> {
    let ms = |text: &str| match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN => Err(Stop::Poison),
        Parsed::Unknown => Err(Stop::Stall),
    };
    let (Some(start), Some(end)) = (start, end) else {
        return Ok(false);
    };
    let at = ms(at)?;
    Ok(ms(start)? <= at && ms(end)? > at)
}

/// What Commercial Terms has for a seller at one moment.
#[derive(Clone, Debug, Default)]
pub struct Terms {
    /// `None` for an account Commercial Terms does not have yet.
    pub account: Option<Account>,
    pub schedules: Vec<Policy>,
    pub agreements: Vec<Policy>,
}

impl Terms {
    /// `tranche` for `seller`. Overlapping terms are refused.
    pub fn tranche(
        &self,
        units: i64,
        price: &str,
        seller: &Account,
        at: &str,
    ) -> Result<Value, Unquoted> {
        if self.schedules.len() > 1 || self.agreements.len() > 1 {
            return Err(Stop::Poison.into());
        }
        let (schedule, agreement) = (self.schedules.first(), self.agreements.first());
        tranche(units, price, seller, schedule, agreement, at)
    }
}

/// `addedUnitsFeeLock`: `units` at the terms in force `at`, for a listing at
/// `price`. An agreement comes before the schedule, one value at a time.
pub fn tranche(
    units: i64,
    price: &str,
    account: &Account,
    schedule: Option<&Policy>,
    agreement: Option<&Policy>,
    at: &str,
) -> Result<Value, Unquoted> {
    let sells = matches!(
        account.kind.as_deref(),
        Some("personal" | "business" | "enterprise")
    ) && account.status.as_deref() == Some("active");
    if !sells || (schedule.is_none() && agreement.is_none()) {
        return Err(Stop::Poison.into());
    }
    let free = |p: &Policy| p.bps == Some(0) && p.fixed.as_deref() == Some("0.00");
    if covers(&account.founders, at)? && !agreement.is_some_and(free) {
        return Err(Stop::Poison.into());
    }

    let share = |read: fn(&Policy) -> Option<i32>| {
        let value = agreement.and_then(read).or(schedule.and_then(read));
        match value.map(i64::from) {
            Some(bps) if !(0..=10_000).contains(&bps) => Err(Stop::Poison),
            bps => Ok(bps),
        }
    };
    let bps = share(|p| p.bps)?.unwrap_or(0);
    let shipping = share(|p| p.shipping)?.unwrap_or(SHIPPING);
    let fixed = |p: &Policy| p.fixed.clone();
    let fixed = agreement.and_then(fixed).or(schedule.and_then(fixed));
    let cap = match agreement {
        Some(_) => None,
        None => schedule.and_then(|p| p.cap.as_deref()),
    };
    let locked = Locked {
        bps,
        fixed: Cents::parse(fixed.as_deref().unwrap_or("0.00"))?,
        cap: cap.map(Cents::parse).transpose()?,
        shipping,
        schedule: schedule.map(|p| &*p.id),
        agreement: agreement.map(|p| &*p.id),
        at,
    };
    locked.quote(units, Cents::parse(price)?)
}

/// `requoteMarketplaceListingFeeLock`, normalized: the units of a stored lock at
/// `price`, by the terms they were locked at.
pub fn requote(lock: &Value, price: Cents) -> Result<Value, Unquoted> {
    let terms = &lock["terms"];
    let whole = |value: &Value| {
        let whole = value.as_f64().filter(|n| n.fract() == 0.0);
        whole.map(|n| n as i64).ok_or(Stop::Poison)
    };
    let share = |name: &str| {
        let bps = whole(&terms[name])?;
        let within = (0..=10_000).contains(&bps);
        within.then_some(bps).ok_or(Stop::Poison)
    };
    let money = |value: &Value| Cents::parse(value.as_str().ok_or(Stop::Poison)?);
    let text = |name: &str| terms[name].as_str();
    // The incumbent reads an amount in every cap that is not null, a missing one
    // too.
    let cap = match terms.get("marketplaceSalesFeeCapAmount") {
        None => return Err(Stop::Poison.into()),
        Some(Value::Null) => None,
        Some(cap) => Some(money(cap)?),
    };
    let units = whole(&lock["unitCount"])?;
    let at = js::trim(text("termsResolvedAt").unwrap_or_default());
    if units < 1 || at.is_empty() {
        return Err(Stop::Poison.into());
    }
    let locked = Locked {
        bps: share("marketplaceSalesFeePercentageBps")?,
        fixed: money(&terms["marketplaceSalesFeeFixedAmount"])?,
        cap,
        shipping: share("shippingAllowancePercentageBps")?,
        schedule: text("termsScheduleId"),
        agreement: text("termsAgreementId"),
        at,
    };
    locked.quote(units, price)
}

/// The terms a fee lock keeps.
struct Locked<'a> {
    bps: i64,
    fixed: Cents,
    cap: Option<Cents>,
    shipping: i64,
    schedule: Option<&'a str>,
    agreement: Option<&'a str>,
    at: &'a str,
}

impl Locked<'_> {
    /// The lock of `units` that sell at `amount`. A fee above it is refused.
    fn quote(self, units: i64, amount: Cents) -> Result<Value, Unquoted> {
        let Self {
            bps,
            fixed,
            cap,
            shipping,
            schedule,
            agreement,
            at,
        } = self;
        if cap == Some(Cents::ZERO) {
            return Err(Stop::Poison.into());
        }
        // `applyFeeFormula`: the share rounds up to a whole cent.
        let share = Cents::new((amount.0 * i128::from(bps) + 9_999) / 10_000)?;
        let fee = Cents::new(share.0 + fixed.0)?;
        let fee = cap.map_or(fee, |cap| fee.min(cap));
        let net = Cents::new(amount.0 - fee.0).map_err(|_| Unquoted::Fee)?;
        let fingerprint = format!(
            "{amount}|{fee}|{net}|{shipping}|{}|{}",
            schedule.unwrap_or_default(),
            agreement.unwrap_or_default()
        );
        // `normalizeOptionalText`.
        let named = |id: Option<&str>| {
            id.map(js::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        };
        Ok(json!({
            "unitCount": units,
            "terms": {
                "marketplaceSalesFeePercentageBps": bps,
                "marketplaceSalesFeeFixedAmount": fixed.to_string(),
                "marketplaceSalesFeeCapAmount": cap.map(|cap| cap.to_string()),
                "shippingAllowancePercentageBps": shipping,
                "termsScheduleId": named(schedule),
                "termsAgreementId": named(agreement),
                "termsResolvedAt": at,
            },
            "marketplaceSalesFeeUnitAmount": fee.to_string(),
            "sellerNetUnitAmount": net.to_string(),
            "feeQuoteFingerprint": js::trim(&fingerprint),
        }))
    }
}
