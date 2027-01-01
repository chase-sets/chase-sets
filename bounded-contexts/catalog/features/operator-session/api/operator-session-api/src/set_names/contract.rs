//! What the extension sends of a product line's sets: `parseTcgplayerSetNameObservationPost` of `contract.ts`.
//! Nothing that does not fit is stored or repeated to anybody.

use chase_sets_catalog_provider_scope_refresh_runner::postgres::extension::{LINES, SetName};
use serde_json::{Map, Value};
use std::collections::HashSet;

/// What one answer may hold, in bytes and in sets.
pub const LARGEST: usize = 2 * 1024 * 1024;
pub const MOST: usize = 5_000;
const NAME: usize = 128;
const URL_NAME: usize = 160;
const ABBREVIATION: usize = 32;

const MEMBERS: [&str; 4] = ["contractVersion", "productLineId", "observedAt", "sets"];
const SET_MEMBERS: [&str; 9] = [
    "setNameId",
    "categoryId",
    "name",
    "cleanSetName",
    "urlName",
    "abbreviation",
    "releaseDate",
    "isSupplemental",
    "active",
];

/// The sets of a line that TCGplayer shows as active, in the order they came.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listed {
    pub line: i32,
    pub sets: Vec<SetName>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unfit {
    Body,
    /// Everything fits, but nobody wants the sets of this line.
    Line,
}

pub fn listed(value: &Value) -> Result<Listed, Unfit> {
    let listed = read(value).ok_or(Unfit::Body)?;
    let is_known = LINES.iter().any(|(line, ..)| *line == listed.line);
    is_known.then_some(listed).ok_or(Unfit::Line)
}

fn read(value: &Value) -> Option<Listed> {
    let sent = closed(value, &MEMBERS)?;
    if sent["contractVersion"].as_f64() != Some(1.0) {
        return None;
    }
    let line = id(&sent["productLineId"])?;
    if !is_millisecond(sent["observedAt"].as_str()?) {
        return None;
    }
    let all = sent["sets"].as_array()?;
    if all.is_empty() || all.len() > MOST {
        return None;
    }
    let (mut ids, mut names, mut sets) = (HashSet::new(), HashSet::new(), Vec::new());
    for one in all {
        let (set, is_active) = set(one, line)?;
        if !ids.insert(set.id) || !names.insert(set.clean_name.clone()) {
            return None;
        }
        if is_active {
            sets.push(set);
        }
    }
    Some(Listed { line, sets })
}

fn set(value: &Value, line: i32) -> Option<(SetName, bool)> {
    let sent = closed(value, &SET_MEMBERS)?;
    let maybe = |name: &str| match &sent[name] {
        Value::Null => Some(None),
        given => given.as_str().map(Some),
    };
    let released = maybe("releaseDate")?;
    if id(&sent["categoryId"])? != line || !released.is_none_or(is_released) {
        return None;
    }
    let abbreviation = maybe("abbreviation")?;
    let set = SetName {
        id: id(&sent["setNameId"])?.into(),
        name: text(sent["name"].as_str()?, 1, NAME)?,
        clean_name: text(sent["cleanSetName"].as_str()?, 1, NAME)?,
        url_name: text(sent["urlName"].as_str()?, 1, URL_NAME)?,
        abbreviation: match abbreviation {
            Some(given) => Some(text(given, 0, ABBREVIATION)?),
            None => None,
        },
        released: released.map(str::to_owned),
        is_supplemental: sent["isSupplemental"].as_bool()?,
    };
    Some((set, sent["active"].as_bool()?))
}

/// `closed`: an object with these members and no other.
pub fn closed<'a>(value: &'a Value, members: &[&str]) -> Option<&'a Map<String, Value>> {
    let sent = value.as_object()?;
    let is_closed =
        sent.len() == members.len() && members.iter().all(|member| sent.contains_key(*member));
    is_closed.then_some(sent)
}

/// A number JavaScript holds as a whole one, however it was written.
fn id(value: &Value) -> Option<i32> {
    let number = value.as_f64()?;
    let is_id = number.fract() == 0.0 && (1.0..=f64::from(i32::MAX)).contains(&number);
    is_id.then_some(number as i32)
}

/// A provider's text as it came. PostgreSQL can't keep a null character.
fn text(given: &str, least: usize, most: usize) -> Option<String> {
    let length = given.chars().take(most + 1).count();
    let fits = (least..=most).contains(&length) && !given.contains('\0');
    fits.then(|| given.to_owned())
}

/// A day, a time without an offset, which stays a text, or an instant.
fn is_released(given: &str) -> bool {
    if has_form(given, "0000-00-00") {
        return is_day(given);
    }
    let Some((local, rest)) = given.split_at_checked(19) else {
        return false;
    };
    if !is_local(local) {
        return false;
    }
    let offset = match rest.strip_prefix('.') {
        Some(fraction) => {
            let offset = fraction.trim_start_matches(|digit: char| digit.is_ascii_digit());
            if !(1..=9).contains(&(fraction.len() - offset.len())) {
                return false;
            }
            offset
        }
        None if rest.is_empty() => return true,
        None => rest,
    };
    let is_offset = has_form(offset, "+00:00") || has_form(offset, "-00:00");
    offset == "Z" || is_offset && number(offset, 1..3) <= 23 && number(offset, 4..6) <= 59
}

pub(crate) fn is_millisecond(given: &str) -> bool {
    let parts = given.split_at_checked(19);
    parts.is_some_and(|(local, rest)| is_local(local) && has_form(rest, ".000Z"))
}

fn is_local(given: &str) -> bool {
    has_form(given, "0000-00-00T00:00:00")
        && is_day(given)
        && number(given, 11..13) <= 23
        && number(given, 14..16) <= 59
        && number(given, 17..19) <= 59
}

/// Whether the calendar has the day a text of digits begins with.
fn is_day(given: &str) -> bool {
    let (year, month, day) = (
        number(given, 0..4),
        number(given, 5..7),
        number(given, 8..10),
    );
    let is_leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 if is_leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return false,
    };
    year >= 1 && (1..=days).contains(&day)
}

/// Whether a text is a form's, in which a 0 stands for any digit.
fn has_form(given: &str, form: &str) -> bool {
    given.len() == form.len()
        && given.bytes().zip(form.bytes()).all(|(given, form)| {
            given == form && form != b'0' || form == b'0' && given.is_ascii_digit()
        })
}

fn number(given: &str, at: std::ops::Range<usize>) -> u32 {
    given[at].parse().unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn one(number: i64) -> Value {
        json!({
            "setNameId": number,
            "categoryId": 3,
            "name": format!("Set {number}"),
            "cleanSetName": format!("set {number}"),
            "urlName": format!("set-{number}"),
            "abbreviation": null,
            "releaseDate": null,
            "isSupplemental": false,
            "active": true,
        })
    }

    fn sent(sets: Vec<Value>) -> Value {
        json!({
            "contractVersion": 1,
            "productLineId": 3,
            "observedAt": "2026-12-31T23:59:59.000Z",
            "sets": sets,
        })
    }

    #[test]
    fn only_active_sets_are_kept_and_all_have_to_fit() {
        let mut second = one(2);
        second["active"] = false.into();
        let read = listed(&sent(vec![one(1), second.clone()])).unwrap();
        assert_eq!((read.line, read.sets.len()), (3, 1));
        second["cleanSetName"] = "set 1".into();
        assert_eq!(listed(&sent(vec![one(1), second])), Err(Unfit::Body));
        assert_eq!(listed(&sent(vec![one(1), one(1)])), Err(Unfit::Body));
        assert_eq!(listed(&sent(vec![])), Err(Unfit::Body));
        let many = |count: i64| listed(&sent((1..=count).map(one).collect()));
        assert!(many(5_000).is_ok());
        assert_eq!(many(5_001), Err(Unfit::Body));
    }

    #[test]
    fn members_are_neither_more_nor_less() {
        let whole = sent(vec![one(1)]);
        for member in MEMBERS {
            let mut less = whole.clone();
            less.as_object_mut().unwrap().remove(member);
            assert_eq!(listed(&less), Err(Unfit::Body), "{member}");
        }
        let mut more = whole.clone();
        more["more"] = Value::Null;
        assert_eq!(listed(&more), Err(Unfit::Body));
        for member in SET_MEMBERS {
            let mut less = whole.clone();
            let set = less["sets"][0].as_object_mut().unwrap();
            set.remove(member);
            assert_eq!(listed(&less), Err(Unfit::Body), "{member}");
        }
    }

    #[test]
    fn a_line_nobody_wants_is_told_only_of_what_fits() {
        let mut other = sent(vec![one(1)]);
        other["productLineId"] = 82.into();
        assert_eq!(listed(&other), Err(Unfit::Body));
        other["sets"][0]["categoryId"] = 82.0.into();
        assert_eq!(listed(&other), Err(Unfit::Line));
    }

    #[test]
    fn a_text_is_measured_in_characters() {
        assert!(text(&"\u{1f0a1}".repeat(128), 1, 128).is_some());
        assert_eq!(text(&"\u{1f0a1}".repeat(129), 1, 128), None);
        assert_eq!(text("", 1, 128), None);
        assert_eq!(text("", 0, 32).as_deref(), Some(""));
        assert_eq!(text("a\0", 1, 128), None);
    }

    #[test]
    fn a_number_is_whole_and_within_what_a_column_holds() {
        for (given, expected) in [
            (json!(1), Some(1)),
            (json!(1.0), Some(1)),
            (json!(2_147_483_647_i64), Some(i32::MAX)),
            (json!(2_147_483_648_i64), None),
            (json!(0), None),
            (json!(1.5), None),
            (json!("1"), None),
        ] {
            assert_eq!(id(&given), expected, "{given}");
        }
    }

    #[test]
    fn a_release_is_a_day_a_local_time_or_an_instant() {
        for (given, expected) in [
            ("2024-02-29", true),
            ("2023-02-29", false),
            ("0000-01-01", false),
            ("2026-13-01", false),
            ("2026-01-02T03:04:05", true),
            ("2026-01-02T24:04:05", false),
            ("2026-01-02T03:04:05.", false),
            ("2026-01-02T03:04:05.1", false),
            ("2026-01-02T03:04:05.123456789Z", true),
            ("2026-01-02T03:04:05.1234567890Z", false),
            ("2026-01-02T03:04:05+23:59", true),
            ("2026-01-02T03:04:05+24:00", false),
            ("2026-01-02T03:04:05-01:60", false),
            ("2026-01-02T03:04:05z", false),
            ("2026-01-02T03:04:5\u{e9}", false),
            ("", false),
        ] {
            assert_eq!(is_released(given), expected, "{given}");
        }
        assert!(is_millisecond("2026-01-02T03:04:05.678Z"));
        assert!(!is_millisecond("2026-01-02T03:04:05Z"));
        assert!(!is_millisecond("2026-01-02T03:04:05.6789Z"));
    }
}
