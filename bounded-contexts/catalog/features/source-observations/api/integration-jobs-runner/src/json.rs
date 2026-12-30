//! JSON as `JSON.parse` keeps it.
use serde_json::{Map, Value};

/// `JSON.parse`. None for what it refuses, and for half of a surrogate pair, which it takes.
pub fn parse(text: &str) -> Option<Value> {
    serde_json::from_str(text).ok().map(ordered)
}

/// The value with each object's members in the order JavaScript lists them: those that are named
/// by an index first, by number, and the others as they came.
pub fn ordered(value: Value) -> Value {
    match value {
        Value::Array(items) => items.into_iter().map(ordered).collect(),
        Value::Object(members) => {
            let (mut indexed, named): (Vec<_>, Vec<_>) = members
                .into_iter()
                .map(|(name, value)| (index(&name), name, ordered(value)))
                .partition(|(index, ..)| index.is_some());
            indexed.sort_by_key(|(index, ..)| *index);
            let members = indexed.into_iter().chain(named);
            let members: Map<_, _> = members.map(|(_, name, value)| (name, value)).collect();
            members.into()
        }
        value => value,
    }
}

/// The number of a name that is an array index as it is written.
fn index(name: &str) -> Option<u32> {
    let is_plain = name == "0" || !name.starts_with('0');
    let is_digits = name.bytes().all(|byte| byte.is_ascii_digit());
    let index = (is_plain && is_digits).then(|| name.parse().ok())?;
    index.filter(|index| *index != u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::js;

    #[test]
    fn members_are_listed_as_javascript_lists_them() {
        for (text, listed) in [
            (
                r#"{"b":1,"10":2,"9":{"z":0,"1":0},"01":3,"a":4,"-1":5}"#,
                r#"{"9":{"1":0,"z":0},"10":2,"b":1,"01":3,"a":4,"-1":5}"#,
            ),
            // The first place of a name and its last value.
            (r#"{"a":1,"b":2,"a":3}"#, r#"{"a":3,"b":2}"#),
            (
                r#"[{"4294967295":1,"4294967294":2,"0":3}]"#,
                r#"[{"0":3,"4294967294":2,"4294967295":1}]"#,
            ),
        ] {
            assert_eq!(js::stringify(&parse(text).unwrap()), listed);
        }
        assert_eq!(parse(r#""\ud83d""#), None);
        assert_eq!(parse("{"), None);
    }
}
