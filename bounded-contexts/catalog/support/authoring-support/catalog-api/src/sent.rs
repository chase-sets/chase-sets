//! What a request's body says. A member that is not there and a body that is no object read alike.

use crate::{Refused, Stop, must};
use chase_sets_api_mounts::{Answer, Body, coerce};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::Value;

/// The body of a command, which has to be JSON.
pub async fn json(body: Body) -> Result<Value, Stop> {
    let sent = any(body).await?;
    Ok(sent.ok_or_else(|| Refused("The request body must be JSON.".into()))?)
}

/// A body that may be something else than JSON, which is then None.
pub async fn any(body: Body) -> Result<Option<Value>, Stop> {
    let bytes = body.read().await.map_err(Stop::Told)?;
    let sent = coerce::parse(&bytes);
    without_nul(sent.as_ref().unwrap_or(&Value::Null))?;
    Ok(sent)
}

/// What was sent, for a command that says why it takes nothing but an object.
pub fn object(sent: Option<&Value>) -> Result<&Value, Stop> {
    let refused = |told| {
        let code = "invalid_json_body";
        Stop::Told(Answer::error(StatusCode::BAD_REQUEST, code, told))
    };
    let sent = sent.ok_or_else(|| refused("Expected a valid JSON object request body."))?;
    let sent = Some(sent).filter(|sent| sent.is_object());
    sent.ok_or_else(|| refused("Expected a JSON object request body."))
}

/// PostgreSQL keeps no text with a NUL, so one is refused here rather than by a statement.
pub fn without_nul(sent: &Value) -> Result<(), Refused> {
    must(!holds_nul(sent), "Text cannot hold the character NUL.")
}

fn holds_nul(sent: &Value) -> bool {
    match sent {
        Value::String(text) => text.contains('\0'),
        Value::Array(items) => items.iter().any(holds_nul),
        Value::Object(members) => members
            .iter()
            .any(|(name, value)| name.contains('\0') || holds_nul(value)),
        _ => false,
    }
}

/// A member that is there and is not null.
pub fn given<'a>(sent: &'a Value, name: &str) -> Option<&'a Value> {
    sent.get(name).filter(|value| !value.is_null())
}

/// A member that has to be text, without the blanks around it.
pub fn text(sent: &Value, name: &str) -> Result<String, Refused> {
    let text = sent.get(name).and_then(Value::as_str);
    let text = text.ok_or_else(|| Refused(format!("{name} must be text.")))?;
    Ok(js::trim(text).to_owned())
}

/// A text as it was written. One that is not there or is null is an empty one.
pub fn text_or_none(sent: &Value, name: &str) -> Result<String, Refused> {
    let text = given(sent, name).map_or(Some(""), Value::as_str);
    let text = text.ok_or_else(|| Refused(format!("{name} must be text.")))?;
    Ok(text.to_owned())
}

/// A member that has to be a list of texts, each as it was written.
pub fn texts(sent: &Value, name: &str) -> Result<Vec<String>, Refused> {
    let texts = sent.get(name).and_then(Value::as_array);
    let texts = texts.and_then(|texts| {
        let texts = texts.iter().map(|text| text.as_str().map(str::to_owned));
        texts.collect()
    });
    texts.ok_or_else(|| Refused(format!("{name} must be a list of texts.")))
}

/// `Number.isSafeInteger`, for a version, which is never below 0.
pub fn version(sent: &Value) -> Option<i64> {
    const MOST: f64 = 9_007_199_254_740_991.0;
    let version = sent.as_f64()?;
    let is_one = version.fract() == 0.0 && (0.0..=MOST).contains(&version);
    is_one.then_some(version as i64)
}

/// A value as JavaScript writes it back: 5.0 is 5, and a number like a big id loses its last digits.
pub fn as_written(value: &Value) -> Value {
    serde_json::from_str(&js::stringify(value)).unwrap_or_default()
}

/// `parseTypedIdBoundary`: only the kind of an id is looked at.
pub fn id(given: Option<&str>, prefix: &str, name: &str) -> Result<String, Refused> {
    let id = js::trim(given.unwrap_or_default());
    let is_one = id
        .strip_prefix(prefix)
        .is_some_and(|rest| rest.starts_with('_'));
    is_one
        .then(|| id.to_owned())
        .ok_or_else(|| Refused(format!("{name} must start with {prefix}_.")))
}

/// `parseTypedIdArrayBoundary`
pub fn ids(given: Option<&Value>, prefix: &str, name: &str) -> Result<Vec<String>, Refused> {
    let Some(Value::Array(items)) = given else {
        return Err(Refused(format!("{name} must start with {prefix}_.")));
    };
    let items = items.iter().enumerate();
    items
        .map(|(at, item)| id(item.as_str(), prefix, &format!("{name}[{at}]")))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn told<T: std::fmt::Debug>(answer: Result<T, Refused>) -> String {
        answer.unwrap_err().0
    }

    #[test]
    fn a_nul_is_found_wherever_it_is() {
        for held in [
            json!("a\0"),
            json!([1, ["\0"]]),
            json!({ "name": { "values": { "en": "\0" } } }),
            json!({ "\0": 1 }),
        ] {
            assert!(holds_nul(&held), "{held}");
        }
        assert!(!holds_nul(&json!({ "a": ["0", null, 0, true, "\\u0000"] })));
    }

    #[test]
    fn an_id_is_trimmed_and_of_its_kind() {
        assert_eq!(
            id(Some("\u{feff} dim_a b "), "dim", "x").unwrap(),
            "dim_a b"
        );
        assert_eq!(id(Some("dim_"), "dim", "x").unwrap(), "dim_");
        for given in [None, Some(""), Some("dim"), Some("dimx_1"), Some("DIM_1")] {
            assert_eq!(told(id(given, "dim", "x")), "x must start with dim_.");
        }
    }

    #[test]
    fn a_list_of_ids_names_the_one_that_is_none() {
        let list = json!(["chc_1", " chc_1", 7]);
        assert_eq!(
            told(ids(Some(&list), "chc", "ids")),
            "ids[2] must start with chc_."
        );
        for none in [None, Some(&Value::Null), Some(&json!({ "0": "chc_1" }))] {
            assert_eq!(told(ids(none, "chc", "ids")), "ids must start with chc_.");
        }
        assert_eq!(
            ids(Some(&json!([" chc_1"])), "chc", "ids").unwrap(),
            ["chc_1"]
        );
    }

    #[test]
    fn a_text_is_trimmed_and_nothing_else_is_one() {
        assert_eq!(text(&json!({ "key": " \n" }), "key").unwrap(), "");
        for none in [
            json!({}),
            json!({ "key": null }),
            json!({ "key": 1 }),
            json!([]),
        ] {
            assert_eq!(told(text(&none, "key")), "key must be text.");
        }
    }

    #[test]
    fn a_text_that_may_be_missing_is_kept_as_it_was_written() {
        let sent = |body: Value| text_or_none(&body, "key");
        assert_eq!(sent(json!({ "key": " a\n" })).unwrap(), " a\n");
        for none in [json!({}), json!({ "key": null }), json!(null), json!([])] {
            assert_eq!(sent(none).unwrap(), "");
        }
        for none in [json!({ "key": 1 }), json!({ "key": ["a"] })] {
            assert_eq!(told(sent(none)), "key must be text.");
        }
    }

    #[test]
    fn a_list_of_texts_holds_nothing_else() {
        let sent = |tags: Value| texts(&json!({ "tags": tags }), "tags");
        assert_eq!(sent(json!([" a", "", " a"])).unwrap(), [" a", "", " a"]);
        assert!(sent(json!([])).unwrap().is_empty());
        for none in [json!(null), json!("a"), json!({}), json!(["a", 1])] {
            assert_eq!(told(sent(none)), "tags must be a list of texts.");
        }
    }

    #[test]
    fn a_number_is_written_back_as_javascript_writes_it() {
        let sent: Value =
            serde_json::from_str(r#"{ "a": [5.0, 1e21, 12345678901234567890], "b": "5.0" }"#)
                .unwrap();
        assert_eq!(
            as_written(&sent).to_string(),
            r#"{"a":[5,1e+21,12345678901234567000],"b":"5.0"}"#
        );
    }
}
