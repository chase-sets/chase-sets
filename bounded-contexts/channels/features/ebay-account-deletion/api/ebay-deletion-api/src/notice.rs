//! A notice as eBay writes it, and the text eBay signed of it (`ebay-account-deletion/domain/notice.ts`).

use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value};

/// What the bytes of a body are to JavaScript.
pub enum Text {
    Json(Value),
    /// It is no text.
    Garbled,
    /// It is an empty text.
    Empty,
    /// It is no JSON that this host reads. JavaScript may read it all the same: half a character, a number that no
    /// double holds, or very deep nesting.
    Unclear,
}

/// `JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))`
pub fn parse(bytes: &[u8]) -> Text {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Text::Garbled;
    };
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    match serde_json::from_str(text) {
        Ok(value) => Text::Json(value),
        Err(_) if text.is_empty() => Text::Empty,
        Err(_) => Text::Unclear,
    }
}

/// `JSON.stringify(JSON.parse(body))`, which is what eBay signs.
pub fn rewritten(value: &Value) -> String {
    js::stringify(&ordered(value))
}

/// JavaScript puts the members of an object that are named like places of a list first, in their order.
fn ordered(value: &Value) -> Value {
    match value {
        Value::Array(items) => items.iter().map(ordered).collect(),
        Value::Object(members) => {
            let place = |name: &String| {
                let place: u32 = name.parse().ok()?;
                (place < u32::MAX && place.to_string() == *name).then_some(place)
            };
            let mut members: Vec<_> = members.iter().collect();
            // The sort is stable, so the others keep the order they were written in.
            members.sort_by_key(|(name, _)| place(name).map_or((true, 0), |place| (false, place)));
            let members = members
                .into_iter()
                .map(|(name, it)| (name.clone(), ordered(it)));
            Value::Object(members.collect())
        }
        value => value.clone(),
    }
}

/// `EbayAccountDeletionNotice`. Its one topic is in the statement that keeps it.
#[derive(Debug, Eq, PartialEq)]
pub struct Notice {
    pub id: String,
    pub event_date: String,
    pub publish_date: String,
    pub attempt: i64,
    /// Whose account was closed. It is never told or logged.
    pub user: String,
}

pub const TOPIC: &str = "MARKETPLACE_ACCOUNT_DELETION";

impl Notice {
    /// `parseEbayAccountDeletionPayload`. Anything more or less than eBay documents is refused.
    pub fn read(payload: &Value) -> Option<Self> {
        let payload = closed(payload, &["metadata", "notification"])?;
        let about = closed(
            &payload["metadata"],
            &["topic", "schemaVersion", "deprecated"],
        )?;
        let told = closed(
            &payload["notification"],
            &[
                "notificationId",
                "eventDate",
                "publishDate",
                "publishAttemptCount",
                "data",
            ],
        )?;
        let of = closed(&told["data"], &["username", "userId", "eiasToken"])?;
        let is_short = |value: &Value, most: usize| {
            let text = value.as_str();
            text.is_some_and(|text| !text.is_empty() && js::length(text) <= most)
        };
        let is_documented = about["topic"] == TOPIC
            && about["deprecated"].is_boolean()
            && is_short(&about["schemaVersion"], 256)
            && is_short(&of["username"], 2048)
            && is_short(&of["eiasToken"], 2048);
        let attempt = told["publishAttemptCount"].as_f64()?;
        let is_count = attempt.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&attempt);
        if !is_documented || !is_count {
            return None;
        }
        Some(Self {
            id: subject(&told["notificationId"])?,
            event_date: instant(told["eventDate"].as_str()?)?,
            publish_date: instant(told["publishDate"].as_str()?)?,
            attempt: attempt as i64,
            user: subject(&of["userId"])?,
        })
    }
}

/// An object with these members and no other.
pub fn closed<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Map<String, Value>> {
    let members = value.as_object()?;
    let is_whole = members.len() == names.len() && names.iter().all(|it| members.contains_key(*it));
    is_whole.then_some(members)
}

/// `assertEbaySubject`
pub fn subject(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    chase_sets_channels_ebay::is_subject(text).then(|| text.to_owned())
}

/// `canonicalInstant`: a time in UTC, with as much of a second as eBay told and no less than milliseconds.
pub fn instant(text: &str) -> Option<String> {
    if text.len() > 40 || !text.is_ascii() {
        return None;
    }
    let (whole, rest) = text.split_at_checked(19)?;
    let shape = whole.bytes().zip("dddd-dd-ddTdd:dd:dd".bytes());
    let is_shaped = |(it, as_in): (u8, u8)| match as_in {
        b'd' => it.is_ascii_digit(),
        as_in => it.eq_ignore_ascii_case(&as_in),
    };
    let number = |at: usize, length: usize| whole.get(at..at + length)?.parse::<u32>().ok();
    if !{ shape }.all(is_shaped) {
        return None;
    }
    let (year, month, day) = (number(0, 4)?, number(5, 2)?, number(8, 2)?);
    let is_leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 if is_leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return None,
    };
    let (hour, minute, second) = (number(11, 2)?, number(14, 2)?, number(17, 2)?);
    if !(1..=days).contains(&day) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let (fraction, zone) = match rest.strip_prefix('.') {
        None => ("", rest),
        Some(rest) => {
            let end = rest.find(|it: char| !it.is_ascii_digit())?;
            (rest.get(..end).filter(|it| !it.is_empty())?, &rest[end..])
        }
    };
    let ahead = match zone {
        "Z" | "z" => 0,
        zone => offset(zone)?,
    };
    let days = time::days_from_civil(year.into(), month.into(), day.into());
    let minutes = i64::from(hour * 60 + minute) - ahead;
    let utc = time::iso(((days * 1440 + minutes) * 60 + i64::from(second)) * 1000)?;
    // A year has four digits and is not 0.
    if utc.as_bytes().get(4) != Some(&b'-') || utc.starts_with("0000") {
        return None;
    }
    let fraction = fraction.trim_end_matches('0');
    Some(format!("{}.{fraction:0<3}Z", utc.get(..19)?))
}

/// How many minutes a zone is ahead of UTC: `+01:30`.
fn offset(zone: &str) -> Option<i64> {
    let (ahead, rest) = match zone.split_at_checked(1)? {
        ("+", rest) => (1, rest),
        ("-", rest) => (-1, rest),
        _ => return None,
    };
    let (hours, minutes) = rest.split_once(':')?;
    let number = |text: &str, most: i64| -> Option<i64> {
        let is_two = text.len() == 2 && text.bytes().all(|it| it.is_ascii_digit());
        let number = text.parse().ok().filter(|_| is_two);
        number.filter(|it| *it <= most)
    };
    Some(ahead * (number(hours, 23)? * 60 + number(minutes, 59)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn json_of(text: &str) -> Value {
        match parse(text.as_bytes()) {
            Text::Json(value) => value,
            _ => panic!("{text}"),
        }
    }

    /// The expected texts are Node 24's.
    #[test]
    fn a_body_is_written_again_as_javascript_writes_it() {
        for (sent, written) in [
            (
                r#"{ "b": 1, "a": [ true, null ] }"#,
                r#"{"b":1,"a":[true,null]}"#,
            ),
            (
                r#"{"a":1.0,"b":1e21,"c":-0,"d":0.1e1}"#,
                r#"{"a":1,"b":1e+21,"c":0,"d":1}"#,
            ),
            (
                r#"{"b":1,"2":2,"1":3,"01":4}"#,
                r#"{"1":3,"2":2,"b":1,"01":4}"#,
            ),
            (r#"{"a":1,"b":2,"a":3}"#, r#"{"a":3,"b":2}"#),
            (
                r#"{"4294967295":1,"4294967294":2}"#,
                r#"{"4294967294":2,"4294967295":1}"#,
            ),
            (r#""\u00e9\/\u0007\u2028""#, "\"\u{e9}/\\u0007\u{2028}\""),
            (
                r#"{"x":{"1":0,"y":0,"0":0}}"#,
                r#"{"x":{"0":0,"1":0,"y":0}}"#,
            ),
            ("\u{feff}[]", "[]"),
        ] {
            assert_eq!(rewritten(&json_of(sent)), written, "{sent}");
        }
        for unclear in [r#""\ud800""#, "1e999", "{", "[1,]"] {
            assert!(
                matches!(parse(unclear.as_bytes()), Text::Unclear),
                "{unclear}"
            );
        }
        for garbled in [&b"\xff"[..], b"\xed\xa0\x80"] {
            assert!(matches!(parse(garbled), Text::Garbled), "{garbled:?}");
        }
        for empty in ["", "\u{feff}"] {
            assert!(matches!(parse(empty.as_bytes()), Text::Empty), "{empty:?}");
        }
    }

    #[test]
    fn a_time_is_kept_in_utc_with_all_that_was_told() {
        for (told, kept) in [
            ("2026-10-11T00:00:00Z", Some("2026-10-11T00:00:00.000Z")),
            ("2026-10-11t00:00:00.1z", Some("2026-10-11T00:00:00.100Z")),
            (
                "2026-10-11T00:00:00.123456700Z",
                Some("2026-10-11T00:00:00.1234567Z"),
            ),
            (
                "2026-10-11T00:00:00.5+02:30",
                Some("2026-10-10T21:30:00.500Z"),
            ),
            (
                "2026-12-31T23:59:59-00:01",
                Some("2027-01-01T00:00:59.000Z"),
            ),
            ("2024-02-29T00:00:00Z", Some("2024-02-29T00:00:00.000Z")),
            (
                "1969-12-31T23:59:59.9999Z",
                Some("1969-12-31T23:59:59.9999Z"),
            ),
            ("0001-01-01T00:00:00Z", Some("0001-01-01T00:00:00.000Z")),
            ("0001-01-01T00:00:00+00:01", None),
            ("0000-06-01T00:00:00Z", None),
            ("9999-12-31T23:59:59-00:01", None),
            ("2026-02-29T00:00:00Z", None),
            ("2026-13-01T00:00:00Z", None),
            ("2026-10-11T24:00:00Z", None),
            ("2026-10-11T00:00:60Z", None),
            ("2026-10-11T00:00:00.Z", None),
            ("2026-10-11T00:00:00", None),
            ("2026-10-11T00:00:00+24:00", None),
            ("2026-10-11T00:00:00+0100", None),
            ("2026-10-11 00:00:00Z", None),
            ("2026-10-11", None),
            ("", None),
        ] {
            assert_eq!(instant(told).as_deref(), kept, "{told}");
        }
    }

    fn payload() -> Value {
        json!({
            "metadata": { "topic": TOPIC, "schemaVersion": "1.0", "deprecated": false },
            "notification": {
                "notificationId": "n", "eventDate": "2026-10-11T00:00:00Z",
                "publishDate": "2026-10-11T00:01:00Z", "publishAttemptCount": 1,
                "data": { "username": "a", "userId": "u", "eiasToken": "e" },
            },
        })
    }

    #[test]
    fn a_notice_is_what_ebay_documents_and_nothing_else() {
        let notice = Notice::read(&payload()).unwrap();
        assert_eq!(
            (notice.id.as_str(), notice.user.as_str(), notice.attempt),
            ("n", "u", 1)
        );
        for (at, value, is_read) in [
            ("/metadata/topic", json!("OTHER"), false),
            ("/metadata/schemaVersion", json!(""), false),
            ("/metadata/schemaVersion", json!("v".repeat(257)), false),
            ("/metadata/deprecated", json!("false"), false),
            ("/notification/publishAttemptCount", json!(2.0), true),
            ("/notification/publishAttemptCount", json!(0), false),
            ("/notification/publishAttemptCount", json!(1.5), false),
            ("/notification/publishAttemptCount", json!("1"), false),
            (
                "/notification/publishAttemptCount",
                json!(9_007_199_254_740_992_u64),
                false,
            ),
            (
                "/notification/notificationId",
                json!("\u{e9}".repeat(512)),
                true,
            ),
            (
                "/notification/notificationId",
                json!("\u{e9}".repeat(513)),
                false,
            ),
            ("/notification/eventDate", json!(1), false),
            ("/notification/data/userId", json!("a\0"), false),
            ("/notification/data/userId", json!(""), false),
            (
                "/notification/data/username",
                json!("\u{e9}".repeat(2048)),
                true,
            ),
            ("/notification/data/eiasToken", json!(null), false),
            (
                "/notification/data",
                json!({ "username": "a", "userId": "u" }),
                false,
            ),
            ("/metadata", json!([]), false),
        ] {
            let mut payload = payload();
            *payload.pointer_mut(at).unwrap() = value;
            assert_eq!(Notice::read(&payload).is_some(), is_read, "{at}");
        }
        let mut more = payload();
        more["more"] = json!(1);
        assert_eq!(Notice::read(&more), None);
    }
}
