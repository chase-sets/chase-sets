//! The `@chase-sets/primitives/money` helpers the estimate decoder calls:
//! `normalizeMoneyAmount` (through `moneyToCents`) and `compareMoneyAmounts`,
//! which over two valid non-negative amounts compares their cents.
use chase_sets_projection_runner::js;

pub const MONEY_AMOUNT_MAX_CENTS: u64 = 999_999_999_999;

/// `tryMoneyToCents`: the trimmed text must match `^\d+(?:\.\d{1,2})?$`
/// with ASCII digits and stay at or below the maximum.
pub fn money_to_cents(text: &str) -> Option<u64> {
    let text = js::trim(text);
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (text, None),
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || fraction.is_some_and(|f| !digits(f) || f.len() > 2) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    // Any whole part longer than this is above the maximum.
    if whole.len() > 10 {
        return None;
    }
    let whole: u64 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let fraction: u64 = match fraction {
        None => 0,
        Some(f) if f.len() == 1 => f.parse::<u64>().ok()? * 10,
        Some(f) => f.parse().ok()?,
    };
    let cents = whole * 100 + fraction;
    (cents <= MONEY_AMOUNT_MAX_CENTS).then_some(cents)
}

/// `formatCents` of a non-negative amount.
pub fn format_cents(cents: u64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}
