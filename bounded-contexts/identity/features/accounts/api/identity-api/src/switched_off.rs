//! The ways to sign in that somebody switched off for a person: `users/api/switched-off-methods.ts`.

use crate::owners::Kind;
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Pool, read_stream};
use serde_json::Value;
use std::collections::BTreeMap;

/// Who records what Identity does by itself: `IDENTITY_BOOTSTRAP_USER_ID`.
const SYSTEM: &str = "usr_identity_system";
const PASSKEY: &str = "passkey";

/// Each with who did.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SwitchedOff(BTreeMap<String, String>);

impl SwitchedOff {
    /// One more event of that person. Whatever it is not about, it leaves as it was.
    pub fn take(&mut self, kind: &str, payload: &Value, by: &str) {
        let way = payload["authMethod"].as_str().unwrap_or_default();
        match kind {
            "identity.user.auth-method-enabled" => {
                self.0.remove(way);
            }
            "identity.user.auth-method-disabled" if !is_last_passkey_gone(kind, payload, by) => {
                self.0.insert(way.to_owned(), by.to_owned());
            }
            _ => {}
        }
    }

    /// Who switched this one off.
    pub fn by(&self, way: &str) -> Option<&str> {
        self.0.get(way).map(String::as_str)
    }

    pub fn has(&self, way: &str) -> bool {
        self.0.contains_key(way)
    }
}

/// Whether it says that no passkey is left. The system records that, whoever removed the last one, and nobody
/// switched anything off by it.
pub fn is_last_passkey_gone(kind: &str, payload: &Value, by: &str) -> bool {
    kind == "identity.user.auth-method-disabled" && payload["authMethod"] == PASSKEY && by == SYSTEM
}

/// `readSwitchedOffAuthMethods`: from the person's own stream in Identity's database, so it is never behind.
pub async fn switched_off(identity: &Pool, user: &str) -> Result<SwitchedOff, Failed> {
    let stream = Kind::User.stream(user);
    let history = read_stream(&mut identity.session().await?, &stream, usize::MAX).await?;
    let mut off = SwitchedOff::default();
    for event in &history {
        off.take(&event.kind, &event.payload, &event.performed_by_user_id);
    }
    Ok(off)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_way_is_off_until_it_is_on_again_and_the_last_to_switch_it_off_counts() {
        let on = "identity.user.auth-method-enabled";
        let off = "identity.user.auth-method-disabled";
        let mut ways = SwitchedOff::default();
        let mut take = |kind: &str, way: &str, by: &str| {
            ways.take(kind, &json!({ "authMethod": way }), by);
            ways.by(way).map(str::to_owned)
        };
        assert_eq!(take(on, "password", "usr_1"), None);
        assert_eq!(take(off, "password", "usr_1").as_deref(), Some("usr_1"));
        assert_eq!(take(off, "password", "usr_2").as_deref(), Some("usr_2"));
        assert_eq!(take(on, "password", "usr_1"), None);
        assert_eq!(take(off, "password", SYSTEM).as_deref(), Some(SYSTEM));
        // That no passkey is left switches none off, and does not switch one on that was off.
        assert_eq!(take(off, "passkey", SYSTEM), None);
        assert_eq!(take(off, "passkey", "usr_2").as_deref(), Some("usr_2"));
        assert_eq!(take(off, "passkey", SYSTEM).as_deref(), Some("usr_2"));
        assert_eq!(
            take("identity.user.suspended", "passkey", "usr_1").as_deref(),
            Some("usr_2")
        );
        assert!(ways.has("passkey") && !ways.has("magic-link"));
    }
}
