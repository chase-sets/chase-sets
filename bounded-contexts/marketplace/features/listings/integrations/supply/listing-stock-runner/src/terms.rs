//! `resolveListingTerms` and the fee-lock tranche it gives added units.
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
}

impl fmt::Display for Cents {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{:02}", self.0 / 100, self.0 % 100)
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
    ) -> Result<Value, Stop> {
        if self.schedules.len() > 1 || self.agreements.len() > 1 {
            return Err(Stop::Poison);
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
) -> Result<Value, Stop> {
    let sells = matches!(
        account.kind.as_deref(),
        Some("personal" | "business" | "enterprise")
    ) && account.status.as_deref() == Some("active");
    if !sells || (schedule.is_none() && agreement.is_none()) {
        return Err(Stop::Poison);
    }
    let free = |p: &Policy| p.bps == Some(0) && p.fixed.as_deref() == Some("0.00");
    if covers(&account.founders, at)? && !agreement.is_some_and(free) {
        return Err(Stop::Poison);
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
    let fixed = Cents::parse(fixed.as_deref().unwrap_or("0.00"))?;
    let cap = match agreement {
        Some(_) => None,
        None => schedule.and_then(|p| p.cap.as_deref()),
    };
    let cap = cap.map(Cents::parse).transpose()?;
    if cap == Some(Cents(0)) {
        return Err(Stop::Poison);
    }

    let amount = Cents::parse(price)?;
    // `applyFeeFormula`: the share rounds up to a whole cent.
    let share = Cents::new((amount.0 * i128::from(bps) + 9_999) / 10_000)?;
    let fee = Cents::new(share.0 + fixed.0)?;
    let fee = cap.map_or(fee, |cap| fee.min(cap));
    let net = Cents::new(amount.0 - fee.0)?;
    let (schedule, agreement) = (schedule.map(|p| &*p.id), agreement.map(|p| &*p.id));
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
