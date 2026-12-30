//! A message as staff write it: `readPromoBarMessageBody` of `api.ts` and `normalizeInput` of
//! `promo-bar/read-model/queries.ts`.

use chase_sets_api_mounts::{coerce, rows::Bind};
use chase_sets_projection_runner::{
    js,
    time::{days_from_civil, days_in_month, iso},
};
use serde_json::Value;

pub const NO_TITLE: &str = "Promo bar title is required.";
pub const NO_TIME: &str = "Promo bar dates must be valid dates with a time zone.";
pub const BACKWARDS: &str = "Promo bar end date must be after the start date.";
pub const NO_LINK: &str = "Promo bar links must be internal paths or HTTPS URLs.";
pub const NO_ORDER: &str =
    "Promo bar display order must be a number from -2,147,483,648 to 2,147,483,647.";
pub const NO_TEXT: &str = "Promo bar texts must not hold a null character.";

pub const TONES: [&str; 3] = ["info", "success", "warning"];
/// Where a message stands unless it is told.
pub const ORDER: f64 = 100.0;

/// What a row holds of a message, besides its id and when it was written.
#[derive(Debug, PartialEq)]
pub struct Message {
    title: String,
    description: Option<String>,
    href: Option<String>,
    link_label: Option<String>,
    tone: &'static str,
    is_active: bool,
    display_order: i64,
    starts_at: Option<String>,
    ends_at: Option<String>,
}

impl Message {
    /// Reads a body, or says why it is no message. What is no text where one belongs is as if it were
    /// absent, but for the title.
    pub fn of(body: &Value) -> Result<Self, &'static str> {
        let text = |name: &str| body.get(name).and_then(Value::as_str).unwrap_or_default();
        let title = coerce::text(body.get("title")).ok_or(NO_TITLE)?;
        let display_order = match body.get("displayOrder") {
            None | Some(Value::Null) => ORDER,
            Some(order) => coerce::number(order).ok_or(NO_ORDER)?,
        };
        let title = cut(&title, 140).ok_or(NO_TITLE)?;
        let [starts_at, ends_at] = ["startsAt", "endsAt"].map(|name| match js::trim(text(name)) {
            "" => Ok(None),
            at => moment(at).map(Some).ok_or(NO_TIME),
        });
        let (starts_at, ends_at) = (starts_at?, ends_at?);
        if starts_at.zip(ends_at).is_some_and(|(from, to)| from >= to) {
            return Err(BACKWARDS);
        }
        let href = cut(text("href"), 240);
        let leads = |href: &String| href.starts_with('/') || href.starts_with("https://");
        if !href.as_ref().is_none_or(leads) {
            return Err(NO_LINK);
        }
        let display_order = match display_order.is_finite() {
            true => display_order.trunc(),
            false => ORDER,
        };
        if !(f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&display_order) {
            return Err(NO_ORDER);
        }
        let message = Self {
            title,
            description: cut(text("description"), 260),
            href,
            link_label: cut(text("linkLabel"), 80),
            tone: TONES
                .into_iter()
                .find(|tone| *tone == text("tone"))
                .unwrap_or(TONES[0]),
            is_active: body
                .get("isActive")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            display_order: display_order as i64,
            starts_at: starts_at.and_then(iso),
            ends_at: ends_at.and_then(iso),
        };
        // No text of the database holds this one.
        let texts = [
            Some(&message.title),
            message.description.as_ref(),
            message.href.as_ref(),
            message.link_label.as_ref(),
        ];
        let is_stored = !texts.into_iter().flatten().any(|text| text.contains('\0'));
        is_stored.then_some(message).ok_or(NO_TEXT)
    }

    /// In the order a row has them.
    pub fn binds(&self) -> [Bind<'_>; 9] {
        [
            Bind::Text(&self.title),
            Bind::Maybe(self.description.as_deref()),
            Bind::Maybe(self.href.as_deref()),
            Bind::Maybe(self.link_label.as_deref()),
            Bind::Text(self.tone),
            Bind::Flag(self.is_active),
            Bind::Whole(self.display_order),
            Bind::Maybe(self.starts_at.as_deref()),
            Bind::Maybe(self.ends_at.as_deref()),
        ]
    }
}

/// `text.trim().slice(0, most)`, where that leaves anything. Half of a character at the end is stored as the
/// one that stands for what cannot be read, as node-postgres sends it.
fn cut(text: &str, most: usize) -> Option<String> {
    let text = js::trim(text);
    let kept: Vec<u16> = text.encode_utf16().take(most).collect();
    (!kept.is_empty()).then(|| String::from_utf16_lossy(&kept))
}

/// The number a text of digits is.
fn digits(text: &str) -> Option<i64> {
    let is_number = text.bytes().all(|digit| digit.is_ascii_digit());
    is_number.then(|| text.parse().ok())?
}

/// The moment of a date and time that names its zone, from the year 1000 to the year 9999: a day of the
/// calendar, `T` or a space, hours and minutes, seconds and a part of one if there are any, and `Z` or
/// how far ahead the zone is. After a space a zone may be hours alone, as PostgreSQL writes it.
fn moment(text: &str) -> Option<i64> {
    let is = |place: usize, any: &[u8]| {
        let byte = text.as_bytes().get(place);
        byte.is_some_and(|byte| any.contains(byte))
    };
    if !(is(4, b"-") && is(7, b"-") && is(10, b"Tt ") && is(13, b":")) {
        return None;
    }
    let at = |from: usize, length: usize| digits(text.get(from..from + length)?);
    let (year, month, day) = (at(0, 4)?, at(5, 2)?, at(8, 2)?);
    let (hour, minute) = (at(11, 2)?, at(14, 2)?);
    let mut rest = text.get(16..)?;
    let (mut second, mut part) = (0, "");
    if let Some(more) = rest.strip_prefix(':') {
        second = digits(more.get(..2)?)?;
        rest = more.get(2..)?;
        if let Some(more) = rest.strip_prefix('.') {
            let length = more.bytes().take_while(u8::is_ascii_digit).count();
            (part, rest) = more.split_at(length);
            if part.is_empty() {
                return None;
            }
        }
    }
    let ahead = match rest.split_at_checked(1)? {
        ("Z" | "z", "") => 0,
        (sign @ ("+" | "-"), zone) => {
            let (hours, minutes) = match zone.len() {
                2 if is(10, b" ") => (zone, "0"),
                4 => zone.split_at_checked(2)?,
                5 => zone.split_once(':').filter(|(hours, _)| hours.len() == 2)?,
                _ => return None,
            };
            let (hours, minutes) = (digits(hours)?, digits(minutes)?);
            if hours > 23 || minutes > 59 {
                return None;
            }
            let ahead = hours * 60 + minutes;
            if sign == "-" { -ahead } else { ahead }
        }
        _ => return None,
    };
    let is_day = year >= 1000
        && (1..=12).contains(&month)
        && (1..=days_in_month(year, month)).contains(&day);
    let ends_a_day = (hour, minute, second) == (24, 0, 0) && part.bytes().all(|it| it == b'0');
    let is_time = minute < 60 && second < 60 && (hour < 24 || ends_a_day);
    if !(is_day && is_time) {
        return None;
    }
    let thousandths = part.bytes().chain([b'0'; 3]).take(3);
    let thousandths = thousandths.fold(0, |all, digit| all * 10 + i64::from(digit - b'0'));
    let minutes = (days_from_civil(year, month, day) * 24 + hour) * 60 + minute - ahead;
    let ms = minutes * 60_000 + second * 1_000 + thousandths;
    iso(ms).map(|_| ms)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The moments are Node 24's.
    #[test]
    fn a_time_is_the_moment_it_is_in_javascript() {
        for (text, at) in [
            ("2026-01-01T10:00Z", "2026-01-01T10:00:00.000Z"),
            ("2026-01-01t10:00z", "2026-01-01T10:00:00.000Z"),
            ("2026-01-01 10:00:59z", "2026-01-01T10:00:59.000Z"),
            (
                "2026-01-01T10:00:00.1239999999999Z",
                "2026-01-01T10:00:00.123Z",
            ),
            ("2026-01-01 10:00:00.1Z", "2026-01-01T10:00:00.100Z"),
            ("2026-01-01 10:00+05", "2026-01-01T05:00:00.000Z"),
            ("2026-01-01 10:00-0530", "2026-01-01T15:30:00.000Z"),
            ("2026-01-01T10:00-0530", "2026-01-01T15:30:00.000Z"),
            ("2026-01-01T10:00+23:59", "2025-12-31T10:01:00.000Z"),
            ("2026-01-01T10:00-00:00", "2026-01-01T10:00:00.000Z"),
            ("2026-01-01T24:00Z", "2026-01-02T00:00:00.000Z"),
            ("2026-01-01 24:00:00.000Z", "2026-01-02T00:00:00.000Z"),
            ("2024-02-29T00:00Z", "2024-02-29T00:00:00.000Z"),
            ("1000-01-01T00:00+05:00", "0999-12-31T19:00:00.000Z"),
            ("9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z"),
        ] {
            assert_eq!(moment(text).and_then(iso).as_deref(), Some(at), "{text}");
        }
        for text in [
            "2026-01-01",
            "2026-01-01T10:00",
            "2026-01-01T10Z",
            "2026-01-01T10:00:Z",
            "2026-01-01T10:00:00.Z",
            "2026-01-01T10:00+05",
            "2026-01-01T10:00+5:00",
            "2026-01-01T10:00+05:60",
            "2026-01-01T10:00+24:00",
            "2026-01-01T10:00+005:0",
            "2026-01-01T10:00 Z",
            "2026-01-01T10:00ZZ",
            "2026-01-01T10:60Z",
            "2026-01-01T10:00:60Z",
            "2026-01-01T24:01Z",
            "2026-01-01T24:00:00.0001Z",
            "2026-01-01T25:00Z",
            "2026-01-00T00:00Z",
            "2026-00-01T00:00Z",
            "2026-13-01T00:00Z",
            "2026-02-29T00:00Z",
            "0999-12-31T00:00Z",
            "9999-12-31T23:59-05:00",
            "+2026-01-01T10:00Z",
            "2026/01/01T10:00Z",
            "2026-01-01T1\u{e9}:0Z",
            "2026-01-01T10:00+\u{e9}0",
            "soon",
        ] {
            assert_eq!(moment(text), None, "{text}");
        }
    }

    #[test]
    fn a_message_is_what_the_body_says_and_the_usual_for_the_rest() {
        let least = Message {
            title: "a".into(),
            description: None,
            href: None,
            link_label: None,
            tone: "info",
            is_active: true,
            display_order: 100,
            starts_at: None,
            ends_at: None,
        };
        assert_eq!(Message::of(&json!({ "title": " a\u{feff}" })), Ok(least));
        let long = "\u{1f0cf}".repeat(200);
        let told = Message::of(&json!({
            "title": long,
            "description": format!("{}b", "a".repeat(260)),
            "href": format!("https://{long}"),
            "linkLabel": format!("a{long}"),
            "tone": "warning",
            "isActive": false,
            "displayOrder": "-1.9",
            "startsAt": " 2026-01-01T00:00:00+02:00 ",
            "endsAt": "2026-01-01 00:00Z",
        }));
        let told = told.unwrap();
        assert_eq!(told.title, "\u{1f0cf}".repeat(70));
        assert_eq!(told.description.unwrap(), "a".repeat(260));
        assert_eq!(js::length(&told.href.unwrap()), 240);
        // Half of the last one is left.
        let label = format!("a{}\u{fffd}", "\u{1f0cf}".repeat(39));
        assert_eq!(told.link_label, Some(label));
        assert_eq!((told.tone, told.is_active), ("warning", false));
        assert_eq!(told.display_order, -1);
        let at = |hour| Some(format!("2025-12-31T{hour}:00:00.000Z"));
        assert_eq!(told.starts_at, at("22"));
        assert_eq!(told.ends_at.as_deref(), Some("2026-01-01T00:00:00.000Z"));
    }

    #[test]
    fn a_body_that_is_no_message_says_why() {
        let with = |name: &str, value: Value| {
            let mut body = json!({ "title": "a" });
            body[name] = value;
            Message::of(&body).err()
        };
        for body in [
            json!(null),
            json!([]),
            json!("a"),
            json!({}),
            json!({ "title": " " }),
            json!({ "title": null }),
            json!({ "title": { "toString": 1 }, "startsAt": "soon" }),
        ] {
            assert_eq!(Message::of(&body), Err(NO_TITLE), "{body}");
        }
        for (name, value, told) in [
            ("startsAt", json!("soon"), Some(NO_TIME)),
            ("endsAt", json!("2026-01-01T10:00"), Some(NO_TIME)),
            ("endsAt", json!(1), None),
            ("href", json!("http://example.test"), Some(NO_LINK)),
            ("href", json!("javascript:alert(1)"), Some(NO_LINK)),
            ("href", json!(" /a"), None),
            ("href", json!(["x"]), None),
            ("displayOrder", json!(2_147_483_648_i64), Some(NO_ORDER)),
            ("displayOrder", json!(-2_147_483_649_i64), Some(NO_ORDER)),
            ("displayOrder", json!(2_147_483_647.9), None),
            ("displayOrder", json!({ "toString": 1 }), Some(NO_ORDER)),
            ("displayOrder", json!("many"), None),
            ("description", json!("a\0"), Some(NO_TEXT)),
            ("description", json!(1), None),
        ] {
            assert_eq!(with(name, value.clone()), told, "{name} {value}");
        }
        // What no number can be made of comes before all that is wrong with the rest, but for a title of its kind.
        let unread = json!({ "toString": 1 });
        for (title, told) in [(json!(" "), NO_ORDER), (unread.clone(), NO_TITLE)] {
            let body = json!({ "title": title, "startsAt": "soon", "displayOrder": unread });
            assert_eq!(Message::of(&body), Err(told), "{body}");
        }
        let window =
            json!({ "title": "a", "startsAt": "2026-01-01T00:00Z", "endsAt": "2026-01-01T00:00Z" });
        assert_eq!(Message::of(&window), Err(BACKWARDS));
        let past = json!({ "title": "a", "description": format!("{}\0", "a".repeat(260)) });
        assert!(Message::of(&past).is_ok());
    }
}
