//! Why a change is not made: with words for its caller, or without.

use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_event_store::StoreError;
use http::StatusCode;
use serde_json::{Value, json};

/// What the event store says when another writer was first.
const OVERTAKEN: &str = "Expected stream version does not match current version.";
/// What JavaScript says of a value that cannot become a text.
const NO_TEXT: &str = "Cannot convert object to primitive value";
/// What the database says of a text that no column holds.
const NOT_STORED: &str = "invalid byte sequence for encoding \"UTF8\": 0x00";

#[derive(Debug, Eq, PartialEq)]
pub enum Stop {
    /// 400 with these words.
    Said(String),
    Failed(Failed),
}

impl Stop {
    pub fn said(words: &str) -> Self {
        Self::Said(words.to_owned())
    }

    /// Refuses a text just before it is sent to the database.
    pub fn unless_stored(text: &str) -> Result<(), Self> {
        match text.contains('\0') {
            true => Err(Self::said(NOT_STORED)),
            false => Ok(()),
        }
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::said(OVERTAKEN),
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
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// A body whose members can be read. One that is not JSON has none. `first` is the member the TypeScript
/// reads first, and so names when it finds no body at all.
pub async fn members(body: Body, first: &str) -> Result<Result<Value, Answer>, Stop> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or_else(|| json!({})),
        Err(refused) => return Ok(Err(refused)),
    };
    if body.is_null() {
        let why = format!("Cannot read properties of null (reading '{first}')");
        return Err(Stop::Said(why));
    }
    Ok(Ok(body))
}

/// `String(value ?? "")`
pub fn text(value: Option<&Value>) -> Result<String, Stop> {
    coerce::text(value).ok_or_else(|| Stop::said(NO_TEXT))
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
    async fn a_body_has_members_or_says_why_not() {
        let read = async |body: &'static str| {
            let body = Body::new(async move { Ok(body.into()) });
            members(body, "side").await
        };
        for none in ["", "{", "{}"] {
            assert_eq!(read(none).await, Ok(Ok(json!({}))), "{none}");
        }
        assert_eq!(read("[1]").await, Ok(Ok(json!([1]))));
        let why = "Cannot read properties of null (reading 'side')";
        assert_eq!(read("null").await, Err(Stop::said(why)));
    }

    #[test]
    fn a_conflict_is_told_and_a_lost_database_is_not() {
        let told = |error| told(Err(Stop::from(error)));
        let conflict = told(StoreError::Conflict).unwrap();
        assert_eq!(conflict.status, StatusCode::BAD_REQUEST);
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
        assert_eq!(text(Some(&odd)), Err(Stop::said(NO_TEXT)));
    }
}
