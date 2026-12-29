//! The text rules under the incumbent's identities, hashes and matches.
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{cmp::Ordering, fmt::Write, sync::OnceLock};
use unicode_normalization::UnicodeNormalization;

/// `String.prototype.localeCompare` in the worker's default locale: V8 resolves an
/// unset or POSIX one to en-US.
pub fn compare(left: &str, right: &str) -> Ordering {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| {
            Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
                .expect("the collation data is compiled in")
        })
        .compare(left, right)
}

/// `trim().toLowerCase()`, as every key is stored.
pub fn key(text: &str) -> String {
    js::trim(text).to_lowercase()
}

/// Trimmed text. None where nothing is left.
pub fn filled(text: &str) -> Option<&str> {
    Some(js::trim(text)).filter(|text| !text.is_empty())
}

/// `normalizedList`: each value trimmed, once, in `localeCompare` order.
pub fn list<'a>(values: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut kept: Vec<String> = Vec::new();
    for value in values.into_iter().filter_map(filled) {
        if !kept.iter().any(|other| other == value) {
            kept.push(value.to_owned());
        }
    }
    kept.sort_by(|left, right| compare(left, right));
    kept
}

/// `normalizeScopeMatchKey`: the Latin letters and digits a name is matched by.
pub fn match_key(text: &str) -> String {
    let mut key = String::new();
    for c in text.to_lowercase().nfkd() {
        match c {
            'a'..='z' | '0'..='9' => key.push(c),
            '\u{300}'..='\u{36f}' => {}
            _ if key.is_empty() || key.ends_with(' ') => {}
            _ => key.push(' '),
        }
    }
    key.truncate(key.trim_end().len());
    key
}

/// `normalizeScopeIdentifierKey`.
pub fn identifier_key(text: &str) -> String {
    match_key(text).replace(' ', "")
}

/// A `YYYY-MM-DD` on the calendar, as days since 1970-01-01.
pub fn days(date: &str) -> Option<i64> {
    let b = date.as_bytes();
    let digits = |from: usize, to: usize| {
        b[from..to].iter().try_fold(0i64, |n, d| {
            d.is_ascii_digit().then(|| n * 10 + i64::from(d - b'0'))
        })
    };
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let (year, month, day) = (digits(0, 4)?, digits(5, 7)?, digits(8, 10)?);
    (year > 0 && (1..=12).contains(&month) && (1..=time::days_in_month(year, month)).contains(&day))
        .then(|| time::days_from_civil(year, month, day))
}

/// The date of a provider's release text: its first ten characters, where they are a
/// calendar date and the whole text is that date or a time on it.
pub fn date(text: &str) -> Option<&str> {
    let date = text.get(..10)?;
    days(date)?;
    // A time often names no zone. `time::parse` wants one.
    let time = |zone| matches!(time::parse(&format!("{text}{zone}")), Parsed::Ms(_));
    (text.len() == 10 || time("") || time("Z") || time("+00")).then_some(date)
}

/// The hex SHA-256 of a text.
pub fn sha256(text: &str) -> String {
    Sha256::digest(text)
        .iter()
        .fold(String::with_capacity(64), |mut hex, byte| {
            let _ = write!(hex, "{byte:02x}");
            hex
        })
}

/// `JSON.stringify` of a string.
pub fn quoted(text: &str) -> String {
    js::stringify(&Value::from(text))
}

/// `JSON.stringify` of a string or null.
pub fn quoted_or_null(text: Option<&str>) -> String {
    text.map_or_else(|| "null".into(), quoted)
}

/// `JSON.stringify` of strings.
pub fn array(items: &[String]) -> String {
    let items: Vec<_> = items.iter().map(|item| quoted(item)).collect();
    format!("[{}]", items.join(","))
}

/// `JSON.stringify` of an object whose members stand in this order, each rendered
/// already. A hash depends on the order, which a parsed object does not keep.
pub fn object<const N: usize>(members: [(&str, String); N]) -> String {
    let members = members.map(|(name, value)| format!("{}:{value}", quoted(name)));
    format!("{{{}}}", members.join(","))
}

/// `JSON.stringify` of `normalizeJsonValue(value)`: each object's members in
/// `localeCompare` order, after those JavaScript puts first because they are array
/// indexes.
pub fn collated(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let items: Vec<_> = items.iter().map(collated).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(members) => {
            let mut members: Vec<_> = members.iter().collect();
            members.sort_by(|(left, _), (right, _)| match (index(left), index(right)) {
                (Some(left), Some(right)) => left.cmp(&right),
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (None, None) => compare(left, right),
            });
            let members: Vec<_> = members
                .into_iter()
                .map(|(name, value)| format!("{}:{}", quoted(name), collated(value)))
                .collect();
            format!("{{{}}}", members.join(","))
        }
        scalar => js::stringify(scalar),
    }
}

/// The array index a member's name is, which JavaScript keeps before every other name.
pub fn index(name: &str) -> Option<u32> {
    name.parse()
        .ok()
        .filter(|n: &u32| *n != u32::MAX && n.to_string() == name)
}
