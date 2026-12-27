//! How far a connection's exports were read: the cursor of its row in
//! `channel_live_export_consumer`.
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Checkpoint {
    /// Where the sweep goes on while it is between two of its pages.
    pub after: Option<String>,
    /// Every export up to this one was read by a sweep that ended.
    pub horizon: i64,
}

impl Checkpoint {
    /// `readCheckpoint`. None is a cursor it refuses.
    pub fn read(cursor: Option<&str>) -> Option<Self> {
        let Some(cursor) = cursor else {
            return Some(Self {
                after: None,
                horizon: 0,
            });
        };
        let stored: Value = serde_json::from_str(cursor).ok()?;
        let stored = stored.as_object()?;
        let after = match stored.get("after")? {
            Value::Null => None,
            Value::String(after) => Some(after.clone()),
            _ => return None,
        };
        let horizon = stored.get("completedHorizon")?.as_str()?;
        let plain = !horizon.is_empty()
            && horizon.bytes().all(|digit| digit.is_ascii_digit())
            && (horizon == "0" || !horizon.starts_with('0'));
        let horizon = horizon.parse().ok().filter(|_| plain)?;
        Some(Self { after, horizon })
    }

    /// As the incumbent's `JSON.stringify` writes it, which the claim compares.
    pub fn write(&self) -> String {
        let after = json!(self.after);
        format!(
            "{{\"after\":{after},\"completedHorizon\":\"{}\"}}",
            self.horizon
        )
    }
}
