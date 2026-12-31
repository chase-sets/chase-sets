//! How a user wants pages shown: `getUserPreferences` of `preferences/api/runtime.ts`.

use crate::{history, some};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Stored};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const PREFERENCES: &str = "SELECT user_id AS \"userId\", color_mode AS \"colorMode\", density, \
    reduced_motion AS \"reducedMotion\", locale, time_zone AS \"timeZone\" \
    FROM identity_user_preferences WHERE user_id = $1";

/// `GET /preferences`. What was said last counts at once. A row is told only where nothing was ever said in
/// a stream.
pub async fn own(db: &Pool, user: &str) -> Result<Answer, Failed> {
    let stream = format!("identity.user-preferences-{user}");
    if let Some(told) = said(user, &history::events(db, &stream).await?)? {
        return Ok(Answer::ok(told));
    }
    let row = rows::all(db, PREFERENCES, &[Bind::Text(user)]).await?.pop();
    Ok(Answer::ok(match row {
        Some(row) => row.into(),
        None => usual(user),
    }))
}

/// What the last event says, where all of them are such events.
fn said(user: &str, events: &[Stored]) -> Result<Option<Value>, Failed> {
    let mut told = None;
    for event in events {
        let is_one = event.kind == "identity.user-preferences.updated";
        let next = is_one.then(|| canonical(user, &event.payload)).flatten();
        // No stream is named: its id is a person's.
        told = Some(next.ok_or_else(|| Failed("preferences cannot be read".into()))?);
    }
    Ok(told)
}

/// `canonicalPreferences`, but that a language and a time zone are taken as they were stored.
fn canonical(user: &str, payload: &Value) -> Option<Value> {
    let mut told = usual(user);
    let given = payload.as_object()?;
    let fields = told.as_object_mut()?;
    if given.len() != fields.len() || payload["userId"] != user {
        return None;
    }
    for (name, value) in fields.iter_mut().skip(1) {
        let text = some(given.get(name)).filter(|text| js::length(text) <= 128)?;
        let is_known = match name.as_str() {
            "colorMode" => ["system", "light", "dark"].contains(&text),
            "density" => ["comfortable", "compact"].contains(&text),
            "reducedMotion" => ["user", "always", "never"].contains(&text),
            _ => js::trim(text) == text,
        };
        if !is_known {
            return None;
        }
        *value = text.into();
    }
    Some(told)
}

/// `defaultUserPresentationPreferences`
pub fn usual(user: &str) -> serde_json::Value {
    json!({
        "userId": user,
        "colorMode": "system",
        "density": "comfortable",
        "reducedMotion": "user",
        "locale": "en",
        "timeZone": "UTC",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(kind: &str, payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: format!("identity.user-preferences.{kind}"),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    /// What they said, with the names in another order than they are told in.
    fn dark() -> Value {
        json!({
            "timeZone": "America/Chicago",
            "colorMode": "dark",
            "userId": "usr_1",
            "density": "compact",
            "reducedMotion": "never",
            "locale": "de-CH",
        })
    }

    #[test]
    fn what_was_said_last_is_told() {
        assert_eq!(said("usr_1", &[]), Ok(None));
        let first = stored("updated", usual("usr_1"));
        let told = said("usr_1", &[first, stored("updated", dark())]);
        assert_eq!(
            told.unwrap().unwrap().to_string(),
            r#"{"userId":"usr_1","colorMode":"dark","density":"compact","reducedMotion":"never","locale":"de-CH","timeZone":"America/Chicago"}"#
        );
    }

    #[test]
    fn a_history_that_says_anything_else_is_not_told() {
        assert!(said("usr_1", &[stored("renamed", dark())]).is_err());
        assert!(said("usr_2", &[stored("updated", dark())]).is_err());
        for (field, value) in [
            ("colorMode", json!("blue")),
            ("density", json!("Compact")),
            ("reducedMotion", json!(true)),
            ("locale", json!("")),
            ("timeZone", json!(" UTC")),
            ("timeZone", json!("x".repeat(129))),
            ("more", json!("x")),
        ] {
            let mut payload = dark();
            payload[field] = value;
            let events = [stored("updated", payload), stored("updated", dark())];
            assert!(said("usr_1", &events).is_err(), "{field}");
        }
        let mut less = dark();
        less.as_object_mut().unwrap().remove("locale");
        assert!(said("usr_1", &[stored("updated", less)]).is_err());
    }
}
