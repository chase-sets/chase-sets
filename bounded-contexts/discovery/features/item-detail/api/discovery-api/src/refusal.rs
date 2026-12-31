//! Why a change is not made: with words for its caller, or without.

use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_event_store::{DbError, StoreError};
use http::StatusCode;
use serde_json::{Value, json};

/// What the event store says when another writer was first.
const OVERTAKEN: &str = "Expected stream version does not match current version.";

#[derive(Debug, Eq, PartialEq)]
pub enum Stop {
    /// 400 with these words.
    Said(String),
    /// 409: another change of the same was first.
    Overtaken,
    Failed(Failed),
}

impl Stop {
    pub fn said(words: &str) -> Self {
        Self::Said(words.to_owned())
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            error => Self::Failed(error.into()),
        }
    }
}

/// What a caller is told.
pub fn told(made: Result<Answer, Stop>) -> Result<Answer, Failed> {
    match made {
        Ok(answer) => Ok(answer),
        Err(Stop::Said(why)) => Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            &why,
        )),
        Err(Stop::Overtaken) => Ok(Answer::error(StatusCode::CONFLICT, "conflict", OVERTAKEN)),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// What a request says. One that is not JSON says nothing.
pub async fn members(body: Body) -> Result<Value, Answer> {
    let body = body.read().await?;
    Ok(coerce::parse(&body).unwrap_or_else(|| json!({})))
}

/// `String(value ?? "")`. A value that cannot become a text is a failure and no refusal.
pub fn text(value: Option<&Value>) -> Result<String, Stop> {
    let text = coerce::text(value);
    text.ok_or_else(|| Failed("a value of a request is no text".into()).into())
}

/// `value == null ? null : String(value)`
pub fn maybe(value: Option<&Value>) -> Result<Option<String>, Stop> {
    let value = value.filter(|value| !value.is_null());
    value.map(|value| text(Some(value))).transpose()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_body_that_is_not_json_says_nothing() {
        let read = async |body: &'static str| {
            let body = Body::new(async move { Ok(body.into()) });
            members(body).await
        };
        for (body, told) in [
            ("", json!({})),
            ("{", json!({})),
            ("{}", json!({})),
            ("[1]", json!([1])),
            ("null", json!(null)),
        ] {
            assert_eq!(read(body).await, Ok(told), "{body}");
        }
    }

    #[test]
    fn a_conflict_is_told_and_a_lost_database_is_not() {
        let told = |error| told(Err(Stop::from(error)));
        let conflict = told(StoreError::Conflict).unwrap();
        assert_eq!(conflict.status, StatusCode::CONFLICT);
        assert_eq!(conflict.body["error"]["code"], "conflict");
        assert_eq!(conflict.body["error"]["message"], OVERTAKEN);
        assert!(told(StoreError::History).is_err());
    }

    #[test]
    fn a_value_is_a_text_or_is_not_there() {
        assert_eq!(maybe(None), Ok(None));
        assert_eq!(maybe(Some(&Value::Null)), Ok(None));
        assert_eq!(maybe(Some(&json!(""))), Ok(Some(String::new())));
        assert_eq!(maybe(Some(&json!(5))), Ok(Some("5".into())));
        assert_eq!(text(None), Ok(String::new()));
        let odd = json!({ "toString": 1 });
        assert!(matches!(text(Some(&odd)), Err(Stop::Failed(_))));
    }
}
