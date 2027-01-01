//! What does not fit a number, a list or a text, as an agent is told it: the issues of the TypeScript's schemas.

use crate::SAFE;
use serde_json::{Value, json};

/// The most and the least of a number, as they are told: a name, and how a number beyond it is.
const MOST: [&str; 3] = ["too_big", "maximum", "Too big: expected"];
const LEAST: [&str; 3] = ["too_small", "minimum", "Too small: expected"];

/// All issues of what was given, or None without any.
pub fn told(issues: &[Value]) -> Option<String> {
    let told = (!issues.is_empty()).then(|| serde_json::to_string_pretty(issues));
    told?.ok()
}

fn beyond([code, bound, words]: [&str; 3], origin: &str, limit: i64, path: &Value) -> Value {
    let (sign, unit) = match (code, origin) {
        ("too_big", "string") => ("<=", " characters"),
        ("too_big", _) => ("<=", ""),
        (_, "string") => (">=", " characters"),
        (_, "array") => (">=", " items"),
        _ => (">=", ""),
    };
    let expected = match unit {
        "" => format!("to be {sign}{limit}"),
        unit => format!("to have {sign}{limit}{unit}"),
    };
    json!({
        "origin": origin,
        "code": code,
        bound: limit,
        "inclusive": true,
        "path": path,
        "message": format!("{words} {origin} {expected}"),
    })
}

/// A whole number that is not counted one by one any more.
fn uncounted(number: f64, path: &Value) -> Option<Value> {
    let ([code, bound, words], sign, limit) = match number > 0.0 {
        _ if number.abs() <= SAFE => return None,
        true => (MOST, "<=", SAFE as i64),
        false => (LEAST, ">=", -(SAFE as i64)),
    };
    Some(json!({
        "code": code,
        bound: limit,
        "note": "Integers must be within the safe integer range.",
        "origin": "int",
        "inclusive": true,
        "path": path,
        "message": format!("{words} int to be {sign}{limit}"),
    }))
}

/// A whole number of at least `least`, and of no more than `most`.
pub fn whole(number: f64, least: i64, most: Option<i64>, path: &Value) -> Vec<Value> {
    let beyond = match most {
        _ if number < least as f64 => Some(beyond(LEAST, "number", least, path)),
        Some(most) if number > most as f64 => Some(beyond(MOST, "number", most, path)),
        _ => None,
    };
    uncounted(number, path).into_iter().chain(beyond).collect()
}

/// A whole number above zero.
pub fn positive(number: f64) -> Vec<Value> {
    let path = json!([]);
    let below = (number <= 0.0).then(|| {
        json!({
            "origin": "number",
            "code": "too_small",
            "minimum": 0,
            "inclusive": false,
            "path": path,
            "message": "Too small: expected number to be >0",
        })
    });
    uncounted(number, &path).into_iter().chain(below).collect()
}

/// A list or a text with nothing in it.
pub fn empty(origin: &str, path: &Value) -> Value {
    beyond(LEAST, origin, 1, path)
}

/// A text that is longer than `most`.
pub fn long(most: i64, path: &Value) -> Value {
    beyond(MOST, "string", most, path)
}

/// A text that is not written like `pattern`.
pub fn odd(pattern: &str, path: &Value) -> Value {
    json!({
        "origin": "string",
        "code": "invalid_format",
        "format": "regex",
        "pattern": pattern,
        "path": path,
        "message": format!("Invalid string: must match pattern {pattern}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(issues: &[Value]) -> Vec<String> {
        let messages = issues
            .iter()
            .map(|issue| issue["message"].as_str().unwrap());
        messages.map(str::to_owned).collect()
    }

    #[test]
    fn a_number_can_be_wrong_in_two_ways() {
        let none = Vec::<String>::new();
        let at = &json!(["limit"]);
        assert_eq!(told(&whole(200.0, 1, Some(200), at)), None);
        assert_eq!(said(&whole(1e300, 0, None, at)).len(), 1);
        assert_eq!(said(&positive(1.0)), none);
        assert_eq!(
            said(&positive(0.0)),
            ["Too small: expected number to be >0"]
        );
        assert_eq!(
            said(&positive(-1e300)),
            [
                "Too small: expected int to be >=-9007199254740991",
                "Too small: expected number to be >0"
            ]
        );
    }

    #[test]
    fn a_text_or_a_list_says_what_it_should_have() {
        let [at, item] = [json!([]), json!([0, "inventoryItemId"])];
        assert_eq!(
            said(&[
                empty("array", &at),
                empty("string", &item),
                long(1024, &at),
                odd("/^a$/", &at)
            ]),
            [
                "Too small: expected array to have >=1 items",
                "Too small: expected string to have >=1 characters",
                "Too big: expected string to have <=1024 characters",
                "Invalid string: must match pattern /^a$/"
            ]
        );
        let written = r#"[
  {
    "origin": "string",
    "code": "too_small",
    "minimum": 1,
    "inclusive": true,
    "path": [
      0,
      "inventoryItemId"
    ],
    "message": "Too small: expected string to have >=1 characters"
  }
]"#;
        assert_eq!(told(&[empty("string", &item)]).as_deref(), Some(written));
    }
}
