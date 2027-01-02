//! JavaScript's conversions of a value from a body or a header, so that both hosts read the same
//! text and the same number.

use chase_sets_projection_runner::js;
use serde::de::IgnoredAny;
use serde_json::Value;
use std::fmt::Write as _;

/// `JSON.parse` of a body's text: decoded as a `Response` does, with bad bytes replaced and a byte
/// order mark dropped. Refused too: half of a surrogate pair, a number no double holds, and more
/// than 128 levels of nesting.
pub fn parse(bytes: &[u8]) -> Option<Value> {
    let text = String::from_utf8_lossy(bytes);
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()
}

/// Whether `JSON.parse` refuses a body's text as well. What [`parse`] refuses besides, it reads.
pub fn is_no_json(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    serde_json::from_str::<IgnoredAny>(text).is_err()
}

/// A value as `JSON.parse` keeps it: an object's members that are named by a whole number come first, in
/// their order.
pub fn ordered(value: &Value) -> Value {
    let place = |name: &str| {
        let is_plain = name == "0" || !name.starts_with(['0', '+']);
        let place = name.parse::<u32>().ok().filter(|_| is_plain);
        place.filter(|place| *place < u32::MAX)
    };
    match value {
        Value::Array(items) => items.iter().map(ordered).collect(),
        Value::Object(fields) => {
            let mut fields: Vec<_> = fields.iter().collect();
            // A stable sort, so the others stay as they came.
            fields.sort_by_key(|(name, _)| place(name).map_or(u64::MAX, u64::from));
            let fields = fields.into_iter();
            fields
                .map(|(name, value)| (name.clone(), ordered(value)))
                .collect()
        }
        value => value.clone(),
    }
}

/// `isGuestOwnerId`: whether an id names one guest. Its prefix alone names nobody.
pub fn is_guest(id: &str) -> bool {
    let named = id.strip_prefix("anon_");
    named.is_some_and(|name| name.starts_with(|first| !js::is_whitespace(first)))
}

/// `decodeURIComponent`. None where it throws.
pub fn decode_uri_component(text: &str) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut run = Vec::new();
    let mut rest = text;
    while let Some(next) = rest.chars().next() {
        if next == '%' {
            let digits = rest.get(1..3)?;
            if !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return None;
            }
            run.push(u8::from_str_radix(digits, 16).ok()?);
            rest = &rest[3..];
            continue;
        }
        out.push_str(std::str::from_utf8(&run).ok()?);
        run.clear();
        out.push(next);
        rest = &rest[next.len_utf8()..];
    }
    out.push_str(std::str::from_utf8(&run).ok()?);
    Some(out)
}

/// `encodeURIComponent`.
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 2);
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// `String(value)`. None where it throws: an object with a `toString` of its own, at any depth
/// of an array.
pub fn string(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Array(items) => {
            let items = items.iter().map(|item| match item {
                Value::Null => Some(String::new()),
                item => string(item),
            });
            Some(items.collect::<Option<Vec<_>>>()?.join(","))
        }
        Value::Object(fields) => {
            (!fields.contains_key("toString")).then(|| "[object Object]".to_owned())
        }
        Value::Number(number) if number.as_f64() == Some(0.0) => Some("0".to_owned()),
        value => Some(js::stringify(value)),
    }
}

/// `String(value ?? "")`.
pub fn text(value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => Some(String::new()),
        Some(value) => string(value),
    }
}

/// `Number(value)`, which is NaN for what is no number. None where it throws, as `string` does.
pub fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Null => Some(0.0),
        Value::Bool(value) => Some(f64::from(u8::from(*value))),
        Value::Number(number) => number.as_f64(),
        value => string(value).map(|text| number_of(&text)),
    }
}

/// The number nearest to a whole one written in a radix that is a power of two. Of the digits past
/// the first 120 bits it matters only whether one is not zero.
fn whole(digits: &str, radix: u32) -> f64 {
    let bits = radix.trailing_zeros();
    let (mut head, mut dropped) = (0_u128, 0_i32);
    for digit in digits.chars().filter_map(|digit| digit.to_digit(radix)) {
        if head >> 120 == 0 {
            head = head << bits | u128::from(digit);
        } else {
            head |= u128::from(digit != 0);
            dropped = dropped.saturating_add(bits as i32);
        }
    }
    head as f64 * 2_f64.powi(dropped)
}

/// `Number(text)`.
pub fn number_of(text: &str) -> f64 {
    let text = js::trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (radix, prefixes) in [(16, ["0x", "0X"]), (8, ["0o", "0O"]), (2, ["0b", "0B"])] {
        if let Some(digits) = prefixes.iter().find_map(|prefix| text.strip_prefix(prefix)) {
            if digits.is_empty() || !digits.chars().all(|digit| digit.is_digit(radix)) {
                return f64::NAN;
            }
            return whole(digits, radix);
        }
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    // Rust also reads `inf`, `nan` and every other casing of `Infinity`.
    if unsigned != "Infinity" && !unsigned.starts_with(|c: char| c.is_ascii_digit() || c == '.') {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn same(left: f64, right: f64) -> bool {
        left == right || (left.is_nan() && right.is_nan())
    }

    /// The expected values are Node 24's.
    #[test]
    fn a_value_becomes_the_text_and_the_number_it_is_in_javascript() {
        for (given, text, value) in [
            ("null", "null", 0.0),
            ("true", "true", 1.0),
            ("1.50", "1.5", 1.5),
            ("1e21", "1e+21", 1e21),
            ("-0", "0", 0.0),
            (r#""a""#, "a", f64::NAN),
            ("[]", "", 0.0),
            (r#"[1,[2,null],"x"]"#, "1,2,,x", f64::NAN),
            ("[7]", "7", 7.0),
            ("{}", "[object Object]", f64::NAN),
            (r#"{"valueOf":1}"#, "[object Object]", f64::NAN),
        ] {
            let given: Value = serde_json::from_str(given).unwrap();
            assert_eq!(string(&given).as_deref(), Some(text));
            assert!(same(number(&given).unwrap(), value), "{given}");
        }
        for throws in [r#"{"toString":1}"#, r#"[{"toString":1}]"#] {
            let throws: Value = serde_json::from_str(throws).unwrap();
            assert_eq!((string(&throws), number(&throws)), (None, None));
        }
        assert_eq!(text(None).as_deref(), Some(""));
        assert_eq!(text(Some(&Value::Null)).as_deref(), Some(""));
    }

    #[test]
    fn a_text_becomes_the_number_it_is_in_javascript() {
        let nan = f64::NAN;
        for (text, value) in [
            ("", 0.0),
            ("  ", 0.0),
            (" 12 ", 12.0),
            ("+5", 5.0),
            ("-5", -5.0),
            ("1_000", nan),
            ("0x1F", 31.0),
            ("-0x1", nan),
            ("0b11", 3.0),
            ("0o17", 15.0),
            ("0x", nan),
            ("0x+1", nan),
            ("0b2", nan),
            ("0x1FFFFFFFFFFFFFF", 144_115_188_075_855_870.0),
            ("0xfffffffffffffffffffffffffffffffff", 5.444517870735016e39),
            ("Infinity", f64::INFINITY),
            ("-Infinity", f64::NEG_INFINITY),
            ("infinity", nan),
            ("inf", nan),
            ("nan", nan),
            ("1e3", 1000.0),
            (".5", 0.5),
            ("5.", 5.0),
            (".", nan),
            ("1e", nan),
            ("\u{feff}7", 7.0),
            ("1 2", nan),
            ("1e999", f64::INFINITY),
        ] {
            assert!(same(number_of(text), value), "{text:?} {}", number_of(text));
        }
        // Halfway between two numbers, and just above it.
        let zeros = "0".repeat(20);
        let half = 2_f64.powi(53) * 2_f64.powi(84);
        assert!(same(number_of(&format!("0x20000000000001{zeros}0")), half));
        let above = (2_f64.powi(53) + 2.0) * 2_f64.powi(84);
        assert!(same(number_of(&format!("0x20000000000001{zeros}1")), above));
        let huge = format!("0b1{}", "0".repeat(1100));
        assert!(same(number_of(&huge), f64::INFINITY));
        let padded = format!("0x{}1F", "0".repeat(200));
        assert!(same(number_of(&padded), 31.0));
    }

    #[test]
    fn a_body_is_read_as_its_text() {
        assert_eq!(
            parse(b"\xef\xbb\xbf{\"a\":\"\xff\"}").unwrap()["a"],
            "\u{fffd}"
        );
        for refused in [
            "",
            "{",
            "{'a':1}",
            "[1,]",
            "1 2",
            r#"{"a":"\ud800"}"#,
            "1e999",
        ] {
            assert_eq!(parse(refused.as_bytes()), None, "{refused}");
        }
        assert_eq!(parse(b" 1 "), Some(serde_json::json!(1)));
    }

    #[test]
    fn an_escape_is_decoded_or_refused() {
        for (text, decoded) in [
            ("a%20b", Some("a b")),
            ("%E2%82%AC\u{e9}", Some("\u{20ac}\u{e9}")),
            ("a+b", Some("a+b")),
            ("%", None),
            ("%4", None),
            ("%4\u{e9}", None),
            ("%zz", None),
            ("%+1", None),
            ("%E2%82", None),
            ("%E2x%82%AC", None),
            ("%ED%A0%80", None),
        ] {
            assert_eq!(decode_uri_component(text).as_deref(), decoded, "{text}");
        }
    }

    #[test]
    fn a_text_is_escaped_as_in_javascript() {
        for (text, escaped) in [
            ("aZ09-_.!~*'()", "aZ09-_.!~*'()"),
            ("a:b/c d%", "a%3Ab%2Fc%20d%25"),
            ("\u{e9}\u{20ac}\0", "%C3%A9%E2%82%AC%00"),
        ] {
            assert_eq!(encode_uri_component(text), escaped);
            assert_eq!(decode_uri_component(escaped).as_deref(), Some(text));
        }
    }

    #[test]
    fn an_id_names_a_guest_by_more_than_its_prefix() {
        for id in ["anon_1", "anon__", "anon_\u{85}", "anon_\u{1f409} x"] {
            assert!(is_guest(id), "{id:?}");
        }
        for id in [
            "",
            "anon_",
            "anon_ 1",
            "anon_\u{feff}1",
            "anon_\u{a0}",
            " anon_1",
            "Anon_1",
            "acc_1",
        ] {
            assert!(!is_guest(id), "{id:?}");
        }
    }

    #[test]
    fn what_javascript_cannot_read_either_is_no_json() {
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        for only_there in [r#""\ud800""#, "1e999", &deep] {
            let sent = only_there.as_bytes();
            assert_eq!((parse(sent), is_no_json(sent)), (None, false), "{sent:?}");
        }
        for read in ["\u{feff}{}", " [1] ", "null"] {
            assert!(!is_no_json(read.as_bytes()), "{read}");
        }
        for not in [
            "",
            " ",
            "{",
            "{}{}",
            "01",
            "NaN",
            "'a'",
            "[1,]",
            "\"a\nb\"",
            r#""\ud8""#,
            "\u{feff}\u{feff}1",
        ] {
            assert!(is_no_json(not.as_bytes()), "{not}");
        }
    }

    #[test]
    fn members_named_by_a_number_come_first() {
        for (given, expected) in [
            (
                r#"{"b":1,"10":2,"2":3,"a":4}"#,
                r#"{"2":3,"10":2,"b":1,"a":4}"#,
            ),
            (
                r#"[{"x":{"b":1,"0":2}},"1"]"#,
                r#"[{"x":{"0":2,"b":1}},"1"]"#,
            ),
            (
                r#"{"b":1,"01":2,"+1":3,"-1":4,"4294967295":5,"4294967294":6}"#,
                r#"{"4294967294":6,"b":1,"01":2,"+1":3,"-1":4,"4294967295":5}"#,
            ),
        ] {
            let given = parse(given.as_bytes()).unwrap();
            assert_eq!(js::stringify(&ordered(&given)), expected);
        }
    }
}
