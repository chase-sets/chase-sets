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

/// A string's `length`: its UTF-16 code units.
pub fn length(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `Array.prototype.sort` without a comparator: by UTF-16 code units.
pub fn sort(items: &mut [String]) {
    items.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let mut items = vec!["\u{ff61}".to_owned(), "\u{1f600}".to_owned(), "b".into()];
        sort(&mut items);
        assert_eq!(items, ["b", "\u{1f600}", "\u{ff61}"]);
    }
}
