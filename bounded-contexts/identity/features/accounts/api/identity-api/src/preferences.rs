//! How a user wants pages shown: `getUserPreferences` of `preferences/api/runtime.ts`.

use crate::{history, some};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Stored};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// `USER_PREFERENCES_COLOR_MODE_COOKIE_NAME`
pub const COOKIE: &str = "chase_sets_color_mode";
/// What somebody said last of all five.
pub const UPDATED: &str = "identity.user-preferences.updated";

const PREFERENCES: &str = "SELECT user_id AS \"userId\", color_mode AS \"colorMode\", density, \
    reduced_motion AS \"reducedMotion\", locale, time_zone AS \"timeZone\" \
    FROM identity_user_preferences WHERE user_id = $1";

/// `GET /preferences`. What was said last counts at once. A row is told only where nothing was ever said in
/// a stream.
pub async fn own(db: &Pool, user: &str) -> Result<Answer, Failed> {
    let stream = format!("identity.user-preferences-{user}");
    let mut states = states(user, &history::events(db, &stream).await?)?;
    if states.len() > 1 {
        return Ok(Answer::ok(states.pop().unwrap_or_default()));
    }
    let row = rows::all(db, PREFERENCES, &[Bind::Text(user)]).await?.pop();
    Ok(Answer::ok(match row {
        Some(row) => row.into(),
        None => usual(user),
    }))
}

/// What holds from the beginning on and after each event, where all of them are such events.
pub fn states(user: &str, events: &[Stored]) -> Result<Vec<Value>, Failed> {
    let said = events.iter().map(|event| {
        let is_one = event.kind == UPDATED;
        let next = is_one.then(|| canonical(user, &event.payload)).flatten();
        // No stream is named: its id is a person's.
        next.ok_or_else(|| Failed("preferences cannot be read".into()))
    });
    std::iter::once(Ok(usual(user))).chain(said).collect()
}

/// What may be chosen, where that is one of a few.
pub fn choices(name: &str) -> Option<&'static [&'static str]> {
    Some(match name {
        "colorMode" => &["system", "light", "dark"],
        "density" => &["comfortable", "compact"],
        "reducedMotion" => &["user", "always", "never"],
        _ => return None,
    })
}

/// Whether a text may have been stored under this name. A language and a time zone are taken as they were.
pub fn is_one(name: &str, text: &str) -> bool {
    match choices(name) {
        Some(choices) => choices.contains(&text),
        None => (1..=128).contains(&js::length(text)) && js::trim(text) == text,
    }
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
        let text = some(given.get(name)).filter(|text| is_one(name, text))?;
        *value = text.into();
    }
    Some(told)
}

/// `defaultUserPresentationPreferences`
pub fn usual(user: &str) -> Value {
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
        assert_eq!(states("usr_1", &[]), Ok(vec![usual("usr_1")]));
        let first = stored("updated", usual("usr_1"));
        let told = states("usr_1", &[first, stored("updated", dark())]).unwrap();
        assert_eq!(told[..2], [usual("usr_1"), usual("usr_1")]);
        assert_eq!(
            told[2].to_string(),
            r#"{"userId":"usr_1","colorMode":"dark","density":"compact","reducedMotion":"never","locale":"de-CH","timeZone":"America/Chicago"}"#
        );
    }

    #[test]
    fn a_history_that_says_anything_else_is_not_told() {
        assert!(states("usr_1", &[stored("renamed", dark())]).is_err());
        assert!(states("usr_2", &[stored("updated", dark())]).is_err());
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
            assert!(states("usr_1", &events).is_err(), "{field}");
        }
        let mut less = dark();
        less.as_object_mut().unwrap().remove("locale");
        assert!(states("usr_1", &[stored("updated", less)]).is_err());
    }
}
