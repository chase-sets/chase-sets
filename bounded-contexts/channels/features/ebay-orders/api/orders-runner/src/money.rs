//! US dollars as text and as cents (`contracts/primitives/money.ts`).
use chase_sets_projection_runner::js;

/// The largest amount that is read or written at all.
pub const MOST: i64 = 999_999_999_999;

/// `tryMoneyToCents`
pub fn cents(text: &str) -> Option<i64> {
    unsigned(js::trim(text))
}

/// `trySignedMoneyToCents`
pub fn signed(text: &str) -> Option<i64> {
    let text = js::trim(text);
    match text.strip_prefix('-') {
        Some(text) => unsigned(text).map(|cents| -cents),
        None => unsigned(text),
    }
}

/// `centsToMoneyAmount` of an amount that was read here.
pub fn amount(cents: i64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

fn unsigned(text: &str) -> Option<i64> {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let (whole, part) = text.split_once('.').unwrap_or((text, "00"));
    if !digits(whole) || !digits(part) || part.len() > 2 {
        return None;
    }
    let part = part.parse::<i64>().ok()? * if part.len() == 1 { 10 } else { 1 };
    let cents = whole.parse::<i64>().ok()?.checked_mul(100)? + part;
    (cents <= MOST).then_some(cents)
}
