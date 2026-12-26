//! What an account has turned off: `preferences.ts`, and its store in `services.ts`.

use chase_sets_api_mounts::coerce;
use chase_sets_event_store::{DbError, Row, Session, Type, column, now};
use serde_json::{Value, json};

/// The settings an account can change. Each is on until it is turned off.
const KEYS: [&str; 3] = ["web", "email", "product-alerts"];

const SAVED: &str =
    "SELECT preference_key, enabled FROM notification_preferences WHERE account_id = $1";

const SAVE: &str = "INSERT INTO notification_preferences (account_id, preference_key, enabled, updated_at) \
    VALUES ($1, $2, $3, $4::timestamptz) ON CONFLICT (account_id, preference_key) \
    DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at";

/// None for a setting there is not.
pub fn key(name: &str) -> Option<&'static str> {
    KEYS.into_iter().find(|key| *key == name)
}

/// What a body turns a setting to. None unless all of it is JSON and it says `true` or `false`.
pub fn enabled(sent: &[u8]) -> Option<bool> {
    coerce::parse(sent)?.get("enabled")?.as_bool()
}

pub async fn list(db: &mut Session, account: &str) -> Result<Vec<Value>, DbError> {
    let rows = db.query(SAVED, &[(&account, Type::TEXT)]).await?;
    let saved = |row: &Row| Ok::<_, DbError>((column::<String>(row, 0)?, column::<bool>(row, 1)?));
    let saved = rows.iter().map(saved).collect::<Result<Vec<_>, _>>()?;
    let shown = KEYS.iter().map(|key| {
        let found = saved.iter().find(|(name, _)| name == key);
        json!({ "key": key, "enabled": found.is_none_or(|(_, enabled)| *enabled) })
    });
    Ok(shown.collect())
}

pub async fn set(db: &mut Session, account: &str, key: &str, enabled: bool) -> Result<(), DbError> {
    db.execute(
        SAVE,
        &[
            (&account, Type::TEXT),
            (&key, Type::TEXT),
            (&enabled, Type::BOOL),
            (&now(), Type::TEXT),
        ],
    )
    .await
    .map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_setting_is_known_by_its_own_name_only() {
        for name in KEYS {
            assert_eq!(key(name), Some(name));
        }
        for name in ["sms", "rcs", "Web", "web ", ""] {
            assert_eq!(key(name), None, "{name}");
        }
    }

    #[test]
    fn a_body_has_to_say_true_or_false() {
        for (body, says) in [
            (r#"{"enabled":true}"#, true),
            (r#"{"enabled":false}"#, false),
            (r#"{"enabled":false,"enabled":true}"#, true),
            ("\u{feff}{\"enabled\":true, \"key\":\"email\"}\n", true),
        ] {
            assert_eq!(enabled(body.as_bytes()), Some(says), "{body}");
        }
        for neither in [
            "null",
            "true",
            "{}",
            "",
            r#"{"enabled":1}"#,
            r#"{"enabled":"false"}"#,
            r#"{"enabled":null}"#,
            r#"{"Enabled":true}"#,
            r#"{"__proto__":{"enabled":true}}"#,
            r#"[{"enabled":true}]"#,
            r#"{"enabled":tr"#,
            r#"{"enabled":true"#,
            r#"{"enabled":true}}"#,
            r#"{"enabled":true,"since":1e999}"#,
            "enabled=true",
        ] {
            assert_eq!(enabled(neither.as_bytes()), None, "{neither}");
        }
    }
}
