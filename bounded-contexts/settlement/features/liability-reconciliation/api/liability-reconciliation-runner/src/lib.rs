//! Settlement's `settlement.liability-reconciliation` as a leased scheduled job.
//! It compares what the platform owes its sellers with what Stripe holds
//! available for it and records the result. It never moves money. See the README
//! for what differs from the incumbent.

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// `MONEY_AMOUNT_MAX` in cents: no amount or sum may be further from zero.
const LARGEST: i64 = 999_999_999_999;

/// `DEFAULT_LIABILITY_RECONCILIATION_TOLERANCE_AMOUNT` in cents.
const TOLERANCE: i64 = 100;

/// One comparison, its amounts as the incumbent writes them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reconciliation {
    pub available: String,
    pub obligation: String,
    /// What is available beyond the obligation. Below zero is a shortfall.
    pub drift: String,
    pub tolerance: String,
    /// Whether the shortfall is larger than the tolerance.
    pub short: bool,
}

impl Reconciliation {
    pub fn status(&self) -> &'static str {
        if self.short { "shortfall-alarm" } else { "ok" }
    }

    /// What the incumbent logs of a run, under its names.
    pub fn amounts(&self) -> Vec<(&'static str, String)> {
        vec![
            ("expectedObligationAmount", self.obligation.clone()),
            ("providerAvailableAmount", self.available.clone()),
            ("driftAmount", self.drift.clone()),
        ]
    }
}

/// `evaluateLiabilityReconciliation` over the two totals as Postgres writes them
/// and Stripe's balance in cents. None where the incumbent refuses an amount.
pub fn reconcile(wallets: &str, payouts: &str, available: i64) -> Option<Reconciliation> {
    let available = bounded(available)?;
    let obligation = bounded(cents(wallets)? + cents(payouts)?)?;
    let drift = bounded(available - obligation)?;
    let covered = bounded(available + TOLERANCE)?;
    Some(Reconciliation {
        available: amount(available),
        obligation: amount(obligation),
        drift: amount(drift),
        tolerance: amount(TOLERANCE),
        short: obligation > covered,
    })
}

fn bounded(cents: i64) -> Option<i64> {
    (-LARGEST..=LARGEST).contains(&cents).then_some(cents)
}

/// The cents of a `numeric(18, 2)` as Postgres writes it.
fn cents(text: &str) -> Option<i64> {
    let (sign, digits) = match text.strip_prefix('-') {
        Some(digits) => (-1, digits),
        None => (1, text),
    };
    let (whole, part) = digits.split_once('.')?;
    let all_digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    if !all_digits(whole) || !all_digits(part) || part.len() != 2 {
        return None;
    }
    let whole: i64 = whole.parse().ok()?;
    let part: i64 = part.parse().ok()?;
    bounded(sign * whole.checked_mul(100)?.checked_add(part)?)
}

fn amount(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let cents = cents.unsigned_abs();
    format!("{sign}{}.{:02}", cents / 100, cents % 100)
}
