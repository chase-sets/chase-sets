//! The JavaScript conversions the incumbent applies to a fact's members, as
//! the Google Shopping feed-row backend ports them. Each matches ECMAScript
//! for the inputs a JSON payload can supply.
use serde_json::Value;

/// `String.prototype.trim` and regex `\s`: WhiteSpace and LineTerminator.
/// Unlike Rust's `char::is_whitespace`, U+FEFF is included and U+0085 is not.
fn is_space(c: char) -> bool {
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

fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `Number(string)`: StringToNumber, including radix prefixes and Infinity.
fn string_to_number(s: &str) -> f64 {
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
