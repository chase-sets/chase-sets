//! `listing-json-columns.ts`: Discovery market listings store
//! `product_measure_snapshot` and `graded_card` as `jsonb` objects, or SQL
//! NULL. Rows that listing creation once wrote as a `jsonb` string holding
//! the object's JSON text are read through the same parse.
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};

/// A text `serde_json` refuses. `JSON.parse` refuses most of them too, but
/// reads a lone surrogate escape or a number beyond a double that
/// `serde_json` rejects, so the port stalls rather than guess.
#[derive(Debug, PartialEq, Eq)]
pub struct Unparsed;

/// `listingJsonObject`: the object, parsing a legacy JSON text; `None` for
/// any other value.
pub fn listing_json_object(value: Option<&Value>) -> Result<Option<Map<String, Value>>, Unparsed> {
    Ok(match value {
        Some(Value::Object(object)) => Some(object.clone()),
        Some(Value::String(text)) => {
            match serde_json::from_str::<Value>(text).map_err(|_| Unparsed)? {
                Value::Object(object) => Some(object),
                _ => None,
            }
        }
        _ => None,
    })
}

/// `listingJsonObjectParameter`: the object's `JSON.stringify` text for an
/// uncast `jsonb` placeholder, or `None` for SQL NULL.
pub fn listing_json_object_parameter(value: Option<&Value>) -> Result<Option<String>, Unparsed> {
    Ok(listing_json_object(value)?.map(|object| js::stringify(&Value::Object(object))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_objects_and_their_legacy_text_and_nothing_else() {
        let object = json!({"weightOunces": 1, "productId": "prd_1"});
        let parsed = |v: Value| listing_json_object(Some(&v)).unwrap().map(Value::Object);
        assert_eq!(parsed(object.clone()), Some(object.clone()));
        assert_eq!(
            parsed(Value::String(js::stringify(&object))),
            Some(object.clone())
        );
        for other in [
            json!(null),
            json!([1]),
            json!(3),
            json!(true),
            json!("null"),
            json!("[1]"),
            json!("\"x\""),
        ] {
            assert_eq!(parsed(other.clone()), None, "{other}");
        }
        assert_eq!(listing_json_object(None), Ok(None));
    }

    #[test]
    fn stalls_on_text_serde_refuses() {
        for text in ["{", "not json", "{\"a\":1e400}"] {
            assert_eq!(
                listing_json_object(Some(&json!(text))),
                Err(Unparsed),
                "{text}"
            );
        }
    }

    #[test]
    fn binds_the_object_text_or_sql_null() {
        let object = json!({"z": 1, "ab": [true]});
        assert_eq!(
            listing_json_object_parameter(Some(&Value::String(js::stringify(&object)))),
            Ok(Some("{\"z\":1,\"ab\":[true]}".to_owned()))
        );
        assert_eq!(listing_json_object_parameter(Some(&json!(null))), Ok(None));
        assert_eq!(listing_json_object_parameter(Some(&json!([]))), Ok(None));
        assert_eq!(listing_json_object_parameter(None), Ok(None));
    }
}
