//! Whether a call's arguments fit what the catalog says of its tool: `validateToolArguments`.

use serde_json::{Map, Value};

/// What does not fit, in the TypeScript API's words. None for arguments that do.
pub fn refusal(schema: &Value, arguments: Option<&Value>) -> Option<String> {
    let mut issues = Vec::new();
    match arguments {
        None => object(&Map::new(), schema, "", &mut issues),
        Some(Value::Object(arguments)) => object(arguments, schema, "", &mut issues),
        Some(other) => issues.push(Issue::expected("$", "object", kind(other))),
    }
    if issues.is_empty() {
        return None;
    }
    let mut told = super::calls::INVALID.to_owned();
    for Issue {
        path,
        message,
        expected,
        actual,
    } in issues
    {
        told.push_str(&format!(" {path}: {message}"));
        for (word, said) in [("Expected", expected), ("Actual", actual)] {
            if !said.is_empty() {
                told.push_str(&format!(" {word} {said}."));
            }
        }
    }
    Some(told)
}

struct Issue {
    path: String,
    message: String,
    /// Empty where nothing is said of it.
    expected: String,
    actual: String,
}

impl Issue {
    fn expected(path: &str, expected: &str, actual: &str) -> Self {
        Self {
            path: path.into(),
            message: format!("Expected {expected}."),
            expected: expected.into(),
            actual: actual.into(),
        }
    }
}

/// `typeName`
fn kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn is_whole(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.fract() == 0.0)
}

fn texts(list: &Value) -> Vec<&str> {
    let list = list.as_array().into_iter().flatten();
    list.filter_map(Value::as_str).collect()
}

/// `validateSchemaProperty`
fn property(value: &Value, schema: &Value, path: &str, issues: &mut Vec<Issue>) {
    if let Some(shapes) = schema["anyOf"].as_array() {
        let fits = |shape: &Value| {
            let mut issues = Vec::new();
            property(value, shape, path, &mut issues);
            issues.is_empty()
        };
        if !shapes.iter().any(fits) {
            issues.push(Issue {
                path: path.into(),
                message: schema["description"].as_str().unwrap_or("undefined").into(),
                expected: "one of the allowed shapes".into(),
                actual: kind(value).into(),
            });
            return;
        }
    }
    // One that may be null has two types, and that is the second.
    let (wanted, may_be_null) = match &schema["type"] {
        Value::String(one) => (one.as_str(), false),
        Value::Array(two) => (two[0].as_str().unwrap_or_default(), true),
        _ => return,
    };
    if value.is_null() && may_be_null {
        return;
    }
    let fits = match wanted {
        "integer" => is_whole(value),
        other => kind(value) == other,
    };
    if !fits {
        let or = if may_be_null { " or null" } else { "" };
        issues.push(Issue::expected(path, &format!("{wanted}{or}"), kind(value)));
        return;
    }
    if let (Value::Array(_), Some(said)) = (&schema["enum"], value.as_str()) {
        let allowed = texts(&schema["enum"]);
        if !allowed.contains(&said) {
            issues.push(Issue {
                path: path.into(),
                message: format!("Expected one of: {}.", allowed.join(", ")),
                expected: allowed.join(" | "),
                actual: said.into(),
            });
        }
    }
    if let (Value::Array(items), Some(schema)) = (value, schema.get("items")) {
        for (at, item) in items.iter().enumerate() {
            property(item, schema, &format!("{path}[{at}]"), issues);
        }
    }
    if let Value::Object(value) = value
        && ["properties", "additionalProperties"]
            .iter()
            .any(|name| schema.get(name).is_some())
    {
        object(value, schema, path, issues);
    }
}

/// `validateObjectProperties`
fn object(value: &Map<String, Value>, schema: &Value, base: &str, issues: &mut Vec<Issue>) {
    let at = |field: &str| match base {
        "" => field.to_owned(),
        base => format!("{base}.{field}"),
    };
    let none = Map::new();
    let known = schema["properties"].as_object().unwrap_or(&none);
    for field in texts(&schema["required"]) {
        if !value.contains_key(field) {
            issues.push(Issue {
                path: at(field),
                message: "Required field is missing.".into(),
                expected: "present".into(),
                actual: "missing".into(),
            });
        }
    }
    let others = &schema["additionalProperties"];
    if *others == false || others.is_object() {
        for field in in_order(value) {
            if known.contains_key(field) {
                continue;
            }
            if others.is_object() {
                property(&value[field], others, &at(field), issues);
            } else {
                issues.push(Issue {
                    path: at(field),
                    message: "Unexpected field.".into(),
                    expected: String::new(),
                    actual: String::new(),
                });
            }
        }
    }
    for (field, schema) in known {
        if let Some(value) = value.get(field) {
            property(value, schema, &at(field), issues);
        }
    }
}

/// `Object.keys`: names that are an index of a list come first, by their number.
fn in_order(value: &Map<String, Value>) -> Vec<&str> {
    let index = |name: &str| {
        let number: u32 = name.parse().ok()?;
        (number != u32::MAX && number.to_string() == name).then_some(number)
    };
    let mut names: Vec<&str> = value.keys().map(String::as_str).collect();
    names.sort_by_key(|name| index(name).map_or(u64::MAX, u64::from));
    names
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn schema() -> Value {
        json!({
            "type": "object", "additionalProperties": false, "required": ["name"],
            "properties": {
                "name": { "type": "string" },
                "sort": { "type": "string", "enum": ["up", "down"] },
                "count": { "type": "integer" },
                "share": { "type": "number" },
                "note": { "type": ["string", "null"] },
                "lines": { "type": "array", "items": {
                    "type": "object", "required": ["id"], "properties": { "id": { "type": "string" } },
                } },
                "tags": { "type": "object", "additionalProperties": { "type": "boolean" } },
                "any": { "type": "object" },
                "when": { "description": "A day or a number.", "anyOf": [
                    { "type": "string" }, { "type": "integer" },
                ] },
            },
        })
    }

    #[test]
    fn arguments_that_fit_are_let_through() {
        for arguments in [
            json!({ "name": "" }),
            json!({ "name": "a", "sort": "up", "count": 2.0, "share": 0.5, "note": null }),
            json!({ "name": "a", "lines": [], "tags": { "x": true }, "any": { "x": [1] }, "when": 1 }),
            json!({ "name": "a", "lines": [{ "id": "1", "more": 1 }], "when": "today" }),
        ] {
            assert_eq!(refusal(&schema(), Some(&arguments)), None, "{arguments}");
        }
    }

    #[test]
    fn each_thing_that_does_not_fit_is_named() {
        for (arguments, expected) in [
            (
                None,
                "name: Required field is missing. Expected present. Actual missing.",
            ),
            (
                Some(json!(null)),
                "$: Expected object. Expected object. Actual null.",
            ),
            (
                Some(json!([])),
                "$: Expected object. Expected object. Actual array.",
            ),
            (
                Some(json!({ "b": 1, "10": 1, "2": 1, "02": 1, "name": 7 })),
                "2: Unexpected field. 10: Unexpected field. b: Unexpected field. 02: Unexpected field. \
                 name: Expected string. Expected string. Actual number.",
            ),
            (
                Some(json!({ "name": "a", "count": 1.5, "sort": "x", "note": 1 })),
                "sort: Expected one of: up, down. Expected up | down. Actual x. \
                 count: Expected integer. Expected integer. Actual number. \
                 note: Expected string or null. Expected string or null. Actual number.",
            ),
            (
                Some(json!({ "name": "a", "sort": "" })),
                "sort: Expected one of: up, down. Expected up | down.",
            ),
            (
                Some(json!({ "name": "a", "lines": [{ "id": "1" }, { "id": 2 }, 3, {}] })),
                "lines[1].id: Expected string. Expected string. Actual number. \
                 lines[2]: Expected object. Expected object. Actual number. \
                 lines[3].id: Required field is missing. Expected present. Actual missing.",
            ),
            (
                Some(json!({ "name": "a", "tags": { "x": 1 }, "when": true })),
                "tags.x: Expected boolean. Expected boolean. Actual number. \
                 when: A day or a number. Expected one of the allowed shapes. Actual boolean.",
            ),
        ] {
            let told = refusal(&schema(), arguments.as_ref()).unwrap();
            assert_eq!(told, format!("Invalid MCP tool arguments. {expected}"));
        }
    }
}
