//! The JavaScript behaviour the mirror's plan reproduces. These are the
//! shared projection runner's `js` functions, which this pure crate cannot
//! depend on; each consumer's tests check that the two agree.
use serde_json::Value;

/// `JSON.stringify` of a parsed value. Numbers are doubles, as `JSON.parse`
/// reads them.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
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

/// JavaScript's WhiteSpace and LineTerminator, which `String.prototype.trim`
/// removes: Unicode White_Space without U+0085, plus U+FEFF.
pub fn is_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_whitespace)
}

/// JavaScript's `String(n)`.
pub fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}
