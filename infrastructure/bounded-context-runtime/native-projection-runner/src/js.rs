//! JSON as JavaScript renders it, for texts and byte counts an incumbent wrote
//! with `JSON.stringify` over values node-postgres or `JSON.parse` produced.
use serde_json::Value;

/// `JSON.stringify` of a parsed value. Numbers are doubles, as `JSON.parse`
/// reads them; object key order does not change the text's length.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
}

/// `reservationIdentity` of event-core: `JSON.stringify` with each object's keys
/// in the order JavaScript sorts them, so the order jsonb keeps them in does not
/// count.
pub fn identity(value: &Value) -> String {
    let mut out = String::new();
    write_sorted(value, &mut out);
    out
}

fn write_sorted(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_sorted(item, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            let mut fields: Vec<_> = fields.iter().collect();
            fields.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, (key, item)) in fields.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                string(key, out);
                out.push(':');
                write_sorted(item, out);
            }
            out.push('}');
        }
        scalar => write(scalar, out),
    }
}

fn write(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_f64().filter(|f| f.is_finite()) {
            Some(f) => out.push_str(ryu_js::Buffer::new().format_finite(f)),
            None => out.push_str("null"),
        },
        Value::String(s) => string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(item, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            out.push('{');
            for (i, (key, item)) in fields.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                string(key, out);
                out.push(':');
                write(item, out);
            }
            out.push('}');
        }
    }
}

/// serde_json escapes a string as `JSON.stringify` does a well-formed one.
fn string(s: &str, out: &mut String) {
    out.push_str(&Value::String(s.to_owned()).to_string());
}

/// node-postgres's `prepareValue` for a parsed value, the text it sends for a
/// placeholder: NULL for null or undefined, a string itself, a number or
/// boolean's text, an object's `JSON.stringify` and an array the literal
/// `arrayString` writes. An object keeps its payload's order only in a crate
/// that turns on serde_json's `preserve_order`.
pub fn bound(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Array(items) => Some(array_string(items)),
        other => Some(stringify(&own_key_order(other))),
    }
}

/// `arrayString`: NULL for null, a nested array in braces, and any other
/// element its `prepareValue` text, quoted with backslash escapes.
fn array_string(items: &[Value]) -> String {
    let mut out = String::from("{");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match (item, bound(Some(item))) {
            (Value::Array(_), Some(nested)) => out.push_str(&nested),
            (_, Some(text)) => {
                out.push('"');
                out.push_str(&text.replace('\\', "\\\\").replace('"', "\\\""));
                out.push('"');
            }
            (_, None) => out.push_str("NULL"),
        }
    }
    out.push('}');
    out
}

/// A parsed value with each object's members in JavaScript's own-key order:
/// array-index keys ascending, then the rest in payload order.
fn own_key_order(value: &Value) -> Value {
    fn index(key: &str) -> Option<u32> {
        let canonical =
            key == "0" || (!key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
        key.parse::<u32>()
            .ok()
            .filter(|n| canonical && *n < u32::MAX)
    }
    match value {
        Value::Array(items) => Value::Array(items.iter().map(own_key_order).collect()),
        Value::Object(fields) => {
            let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
            let mut named = Vec::new();
            for (key, item) in fields {
                match index(key) {
                    Some(n) => indexed.push((n, key, item)),
                    None => named.push((key, item)),
                }
            }
            indexed.sort_by_key(|(n, _, _)| *n);
            Value::Object(
                indexed
                    .into_iter()
                    .map(|(_, k, v)| (k, v))
                    .chain(named)
                    .map(|(k, v)| (k.clone(), own_key_order(v)))
                    .collect(),
            )
        }
        other => other.clone(),
    }
}

/// JavaScript's WhiteSpace and LineTerminator, which `String.prototype.trim`
/// removes: Unicode White_Space without U+0085, plus U+FEFF.
pub fn is_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_whitespace)
}

/// A string's `length`: its UTF-16 code units. For a limit a zod schema sets, see `zod_length`.
pub fn length(s: &str) -> usize {
    s.encode_utf16().count()
}

/// A string's length as zod 4 counts it for `z.string()`'s `.min`, `.max` and `.length`: its
/// Unicode code points, so an emoji of one code point is one and not two.
pub fn zod_length(s: &str) -> usize {
    s.chars().count()
}

/// `Array.prototype.sort` without a comparator: by UTF-16 code units.
pub fn sort(items: &mut [String]) {
    items.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

/// `Number.prototype.toFixed(4)` of a finite non-negative double below 1e21:
/// the integer n nearest to x * 10^4 on the double's exact value, the larger
/// on a tie, written with four fraction digits.
pub fn to_fixed_4(x: f64) -> String {
    debug_assert!((0.0..1e21).contains(&x));
    let bits = x.to_bits();
    let exponent = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & ((1 << 52) - 1);
    // x = mantissa * 2^shift exactly.
    let (mantissa, shift) = if exponent == 0 {
        (u128::from(fraction), -1074)
    } else {
        (u128::from(fraction | (1 << 52)), exponent - 1075)
    };
    let scaled = mantissa * 10_000;
    let n = if shift >= 0 {
        scaled << shift
    } else if -shift >= 120 {
        // Below 2^-67: nowhere near half of 10^-4.
        0
    } else {
        let s = (-shift) as u32;
        let q = scaled >> s;
        let r = scaled - (q << s);
        if r >= 1u128 << (s - 1) { q + 1 } else { q }
    };
    format!("{}.{:04}", n / 10_000, n % 10_000)
}

/// `Number.prototype.toFixed(2)` of a finite double: the exact binary value,
/// ties away from zero, and plain `ToString` from 1e21.
pub fn to_fixed_2(value: f64) -> String {
    if value.abs() >= 1e21 {
        return ryu_js::Buffer::new().format_finite(value).to_owned();
    }
    // Rust formats the exact value too, but rounds a tie to even. A tie is an
    // odd multiple of 1/8, so its cents never carry.
    if (value * 8.0).abs() % 2.0 != 1.0 {
        return format!("{value:.2}");
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let (whole, cents) = (value.abs().trunc(), (value.abs().fract() * 100.0).ceil());
    format!("{sign}{whole:.0}.{cents:02.0}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tie_rounds_away_from_zero() {
        for (value, text) in [
            (500.0, "500.00"),
            (500.125, "500.13"),
            (500.375, "500.38"),
            (500.25, "500.25"),
            (1.005, "1.00"),
            (612.4, "612.40"),
            (-1.125, "-1.13"),
            (1e21, "1e+21"),
        ] {
            assert_eq!(to_fixed_2(value), text);
        }
    }

    #[test]
    fn an_identity_sorts_every_object_s_keys_by_utf_16_units() {
        let value: Value = serde_json::from_str(
            "{\"\u{ff61}\":1.0,\"\u{1f600}\":[{\"b\":null,\"a\":\"x\"}],\"10\":true,\"9\":-0}",
        )
        .unwrap();
        assert_eq!(
            identity(&value),
            "{\"10\":true,\"9\":0,\"\u{1f600}\":[{\"a\":\"x\",\"b\":null}],\"\u{ff61}\":1}"
        );
    }

    #[test]
    fn a_value_is_bound_as_node_postgres_prepares_it() {
        assert_eq!(bound(None), None);
        for (input, text) in [
            ("null", None),
            ("\"a \\\"b\\\"\"", Some("a \"b\"")),
            ("7.50", Some("7.5")),
            ("false", Some("false")),
            ("[]", Some("{}")),
            (
                "[\"a\\\"b\\\\\",null,1.50,true,[\"c\",[]],{\"k\":\"x\"}]",
                Some(r#"{"a\"b\\",NULL,"1.5","true",{"c",{}},"{\"k\":\"x\"}"}"#),
            ),
            (r#"{"en":"x"}"#, Some(r#"{"en":"x"}"#)),
        ] {
            let value: Value = serde_json::from_str(input).unwrap();
            assert_eq!(bound(Some(&value)).as_deref(), text, "{input}");
        }
    }

    #[test]
    fn zod_counts_code_points_where_javascript_counts_units() {
        for (text, zod, units) in [
            ("", 0, 0),
            ("\u{e9}", 1, 1),
            ("a\u{1f409}", 2, 3),
            // What a reader sees as one picture is still several.
            ("\u{1f468}\u{200d}\u{1f467}", 3, 5),
            ("e\u{301}", 2, 2),
        ] {
            assert_eq!((zod_length(text), length(text)), (zod, units), "{text}");
        }
    }

    #[test]
    fn renders_numbers_strings_and_whitespace_as_javascript_does() {
        for (input, expected) in [
            ("1.0", "1"),
            ("-0", "0"),
            ("1e21", "1e+21"),
            ("1e-7", "1e-7"),
            ("0.9259338926496359", "0.9259338926496359"),
            ("12345678901234567890", "12345678901234567000"),
            ("\"a\\u001fb\\u2028\\\"\"", "\"a\\u001fb\u{2028}\\\"\""),
            ("[1.5,true,null]", "[1.5,true,null]"),
        ] {
            let value: Value = serde_json::from_str(input).unwrap();
            assert_eq!(stringify(&value), expected, "{input}");
        }
        assert_eq!(trim("\u{feff}\u{a0} a\u{3000}\n"), "a");
        assert_eq!(trim("\u{85}a"), "\u{85}a");
        assert_eq!(length("a\u{1f600}"), 3);
        // Exact ties round up, and doubles just below one round down.
        assert_eq!(to_fixed_4(1.0 / 32.0), "0.0313");
        assert_eq!(to_fixed_4(3.0 / 20_000.0), "0.0001");
        let mut items = vec!["\u{ff61}".to_owned(), "\u{1f600}".to_owned(), "b".into()];
        sort(&mut items);
        assert_eq!(items, ["b", "\u{1f600}", "\u{ff61}"]);
    }
}
