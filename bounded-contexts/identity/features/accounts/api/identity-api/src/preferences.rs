//! How a user wants pages shown: `preferences/read-model/queries.ts`.

use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::json;

const PREFERENCES: &str = "SELECT user_id AS \"userId\", color_mode AS \"colorMode\", density, \
    reduced_motion AS \"reducedMotion\", locale, time_zone AS \"timeZone\" \
    FROM identity_user_preferences WHERE user_id = $1";

/// `GET /preferences`
pub async fn own(db: &Pool, user: &str) -> Result<Answer, Failed> {
    let row = rows::all(db, PREFERENCES, &[Bind::Text(user)]).await?.pop();
    Ok(Answer::ok(match row {
        Some(row) => row.into(),
        None => usual(user),
    }))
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
