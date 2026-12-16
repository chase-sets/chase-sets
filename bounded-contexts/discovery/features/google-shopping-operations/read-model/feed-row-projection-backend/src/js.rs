//! The JavaScript conversions the incumbent applies to projection rows.
//! Each one matches ECMAScript for the inputs a JSON row can supply.
use serde_json::Value;

/// `String.prototype.trim` and regex `\s`: WhiteSpace and LineTerminator.
/// Unlike Rust's `char::is_whitespace`, U+FEFF is included and U+0085 is not.
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{d}'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// The incumbent's `trimToNull`.
pub fn trim_to_null(s: Option<&str>) -> Option<&str> {
    s.map(trim).filter(|s| !s.is_empty())
}

/// `Number(string)`: StringToNumber, including radix prefixes and Infinity.
pub fn string_to_number(s: &str) -> f64 {
    let t = trim(s);
    match t {
        "" => return 0.0,
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let b = t.as_bytes();
    if b.len() > 2 && b[0] == b'0' {
        let radix = match b[1] {
            b'x' | b'X' => 16,
            b'o' | b'O' => 8,
            b'b' | b'B' => 2,
            _ => 0,
        };
        if radix != 0 {
            return radix_integer(&t[2..], radix);
        }
    }
    if decimal_literal(b) {
        t.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

// StrDecimalLiteral. Rust's parser also accepts inf and nan, which JS does not.
fn decimal_literal(b: &[u8]) -> bool {
    fn digits(b: &[u8], i: &mut usize) -> usize {
        let start = *i;
        while b.get(*i).is_some_and(u8::is_ascii_digit) {
            *i += 1;
        }
        *i - start
    }
    let mut i = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    let mut count = digits(b, &mut i);
    if b.get(i) == Some(&b'.') {
        i += 1;
        count += digits(b, &mut i);
    }
    if count == 0 {
        return false;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(b.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        if digits(b, &mut i) == 0 {
            return false;
        }
    }
    i == b.len()
}

// A binary, octal or hex integer, rounded once to the nearest double.
fn radix_integer(s: &str, radix: u32) -> f64 {
    let bits = radix.trailing_zeros();
    let (mut mantissa, mut shift, mut sticky) = (0u128, 0i32, false);
    for c in s.chars() {
        let Some(digit) = c.to_digit(radix) else {
            return f64::NAN;
        };
        if mantissa >> 120 == 0 {
            mantissa = (mantissa << bits) | u128::from(digit);
        } else {
            shift = shift.saturating_add(bits as i32);
            sticky |= digit != 0;
        }
    }
    if sticky {
        // Far below the rounding bit, so it only breaks an exact tie.
        mantissa |= 1;
    }
    if shift == 0 {
        mantissa as f64
    } else {
        mantissa as f64 * 2f64.powi(shift)
    }
}

/// ToNumber of a JSON value; `None` is undefined.
pub fn to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => string_to_number(s),
        Some(Value::Array(_)) => string_to_number(&to_js_string(value.unwrap())),
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// ToString, where arrays join their members and objects are `[object Object]`.
fn to_js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_to_string(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => to_js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

pub fn number_to_string(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}

/// `Number.prototype.toFixed(2)`: the exact binary value, ties away from zero,
/// and plain `ToString` from 1e21.
pub fn to_fixed_2(x: f64) -> String {
    if !x.is_finite() || x.abs() >= 1e21 {
        return number_to_string(x);
    }
    if x < 0.0 {
        return format!("-{}", to_fixed_2(-x));
    }
    // Negative zero is not below zero, so it prints unsigned.
    let x = x.abs();
    // Rust's fixed precision formatting is exact; 1100 places cover any double.
    let exact = format!("{x:.1100}");
    let (whole, fraction) = exact.split_once('.').expect("fixed formatting has a point");
    let mut digits: Vec<u8> = whole.bytes().chain(fraction.bytes().take(2)).collect();
    if fraction.as_bytes()[2] >= b'5' {
        let mut i = digits.len();
        loop {
            if i == 0 {
                digits.insert(0, b'1');
                break;
            }
            i -= 1;
            if digits[i] == b'9' {
                digits[i] = b'0';
            } else {
                digits[i] += 1;
                break;
            }
        }
    }
    let point = digits.len() - 2;
    let text = String::from_utf8(digits).expect("ascii digits");
    format!("{}.{}", &text[..point], &text[point..])
}

/// `encodeURIComponent` of a well-formed string.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for byte in s.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ")`.
pub fn normalize_token(value: &str) -> String {
    let lower = trim(value).to_lowercase();
    let mut dashed = String::with_capacity(lower.len());
    let mut in_dash = false;
    for c in lower.chars() {
        let dash = matches!(c, '_' | '-');
        if !dash {
            dashed.push(c);
        } else if !in_dash {
            dashed.push(' ');
        }
        in_dash = dash;
    }
    let mut out = String::with_capacity(dashed.len());
    let mut in_space = false;
    for c in dashed.chars() {
        if is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `/\bword\b/` without the `u` flag: ASCII word characters only.
pub fn contains_word(text: &str, word: &str) -> bool {
    let bytes = text.as_bytes();
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    text.match_indices(word).any(|(i, _)| {
        let end = i + word.len();
        (i == 0 || !is_word(bytes[i - 1])) && bytes.get(end).is_none_or(|b| !is_word(*b))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn converts_strings_like_number() {
        for (input, expected) in [
            ("", 0.0),
            (" \u{feff}\u{a0}12.5\u{2029}", 12.5),
            ("0x1F", 31.0),
            ("0B101", 5.0),
            ("0o17", 15.0),
            ("+.5", 0.5),
            ("5.", 5.0),
            ("-1e3", -1000.0),
            ("1e400", f64::INFINITY),
            ("-Infinity", f64::NEG_INFINITY),
            ("0x1fffffffffffff1", 144115188075855860.0),
        ] {
            assert_eq!(string_to_number(input), expected, "{input:?}");
        }
        for input in [
            "\u{85}1", "inf", "NaN", "infinity", "0x", "-0x10", "1_000", "1e", ".", "e5", "1 2",
        ] {
            assert!(string_to_number(input).is_nan(), "{input:?}");
        }
        assert_eq!(
            string_to_number(&format!("0x{}", "f".repeat(40))),
            2f64.powi(160)
        );
    }

    #[test]
    fn rounds_the_exact_binary_value_half_up() {
        for (input, expected) in [
            (0.125, "0.13"),
            (0.375, "0.38"),
            (1.005, "1.00"),
            (2.675, "2.67"),
            (999.995, "1000.00"),
            (99.999, "100.00"),
            (0.0, "0.00"),
            (-0.0, "0.00"),
            (-1.255, "-1.25"),
            (1e21, "1e+21"),
            (1.5e300, "1.5e+300"),
            (123456789012345680000.0, "123456789012345683968.00"),
            (f64::INFINITY, "Infinity"),
        ] {
            assert_eq!(to_fixed_2(input), expected, "{input:?}");
        }
    }

    #[test]
    fn coerces_json_like_relational_operators() {
        assert!(to_number(None).is_nan());
        assert_eq!(to_number(Some(&json!(null))), 0.0);
        assert_eq!(to_number(Some(&json!(true))), 1.0);
        assert_eq!(to_number(Some(&json!(" 50 "))), 50.0);
        assert_eq!(to_number(Some(&json!([50]))), 50.0);
        assert_eq!(to_number(Some(&json!([]))), 0.0);
        assert_eq!(to_number(Some(&json!([null]))), 0.0);
        assert!(to_number(Some(&json!([1, 2]))).is_nan());
        assert!(to_number(Some(&json!({}))).is_nan());
    }

    #[test]
    fn encodes_and_normalizes_like_the_incumbent() {
        assert_eq!(
            encode_uri_component("Café/ß a~*'()!"),
            "Caf%C3%A9%2F%C3%9F%20a~*'()!"
        );
        assert_eq!(
            normalize_token(" \u{feff}Near__Mint-\u{a0}\tFoil \u{85}"),
            "near mint foil \u{85}"
        );
        assert!(contains_word("brand new", "new"));
        assert!(contains_word("new", "new"));
        assert!(contains_word("é new.", "new"));
        assert!(!contains_word("renewed", "new"));
        assert!(!contains_word("new1", "new"));
        assert!(contains_word("newnew new", "new"));
    }
}
