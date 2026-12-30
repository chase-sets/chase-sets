use std::collections::HashMap;

use chase_sets_pricing_economics_override_runner::{FACT_NAMES, SET, plan};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

use crate::{Refused, Result, fact::hash, instant::Instant};

/// `economicsScopeKey` of the marketplace.
const SCOPE_KEY: &str = "native-marketplace";
const UNREADABLE: Refused = Refused("override-history");

/// `economicsOverrideStreamId` of a seller's marketplace overrides.
pub(crate) fn stream_id(account_id: &str, currency: &str) -> String {
    let key = json!({ "accountId": account_id, "scopeKey": SCOPE_KEY, "currency": currency });
    let hash = hash(&key);
    format!("pricing.economics-overrides-{}", &hash["sha256:".len()..])
}

/// `EconomicsOverridesState`: the facts a seller has replaced on the
/// marketplace, in one currency.
#[derive(Debug, Default)]
pub(crate) struct Overrides {
    version: i64,
    entries: HashMap<String, Value>,
}

impl Overrides {
    /// `loadEconomicsOverridesAt`: what the whole history of `stream_id` says
    /// by `at`.
    pub fn replay(
        account_id: &str,
        currency: &str,
        history: &[(String, Value)],
        at: &Instant,
    ) -> Result<Self> {
        let mut due = Vec::new();
        for (kind, data) in history {
            let changed_at = data.get("occurredAt").and_then(Value::as_str);
            let changed_at = changed_at.and_then(Instant::parse).ok_or(UNREADABLE)?;
            if changed_at.ms() <= at.ms() {
                due.push((kind, data));
            }
        }
        let mut own = Self::default();
        for (kind, data) in due {
            if !readable(kind, data)
                || data["accountId"] != account_id
                || data["scopeKey"] != SCOPE_KEY
                || data["currency"] != currency
            {
                return Err(UNREADABLE);
            }
            own.version += 1;
            let set = kind == SET;
            let name = data["factName"].as_str().ok_or(UNREADABLE)?;
            // As JavaScript reads it, `28.0` is a whole number.
            let value: Value =
                serde_json::from_str(&js::stringify(&data["value"])).map_err(|_| UNREADABLE)?;
            let entry = json!({
                "factName": name,
                "kind": if set { "active" } else { "cleared" },
                "revision": own.version,
                "value": value,
                "setAt": set.then_some(&data["occurredAt"]),
                "clearedAt": (!set).then_some(&data["occurredAt"]),
            });
            own.entries.insert(name.to_owned(), entry);
        }
        Ok(own)
    }

    /// `applyEconomicsOverrideToFact`.
    pub fn apply(&self, name: &str, mut fact: Value) -> Value {
        if let Some(entry) = self
            .entries
            .get(name)
            .filter(|entry| entry["kind"] == "active")
        {
            fact["effectiveValue"] = entry["value"].clone();
            fact["override"] = json!({
                "value": entry["value"],
                "revision": entry["revision"],
                "setAt": entry["setAt"],
            });
        }
        fact
    }

    /// `economicsOverrideRevisionMaterial`.
    pub fn material(&self) -> Value {
        let facts: Vec<_> = FACT_NAMES
            .iter()
            .map(|name| {
                self.entries.get(*name).cloned().unwrap_or_else(|| {
                    json!({
                        "factName": name,
                        "kind": "absent",
                        "revision": 0,
                        "value": null,
                        "setAt": null,
                        "clearedAt": null,
                    })
                })
            })
            .collect();
        json!({ "version": self.version, "facts": facts })
    }
}

/// Whether the projection takes the event. Its checks are the aggregate's too.
fn readable(kind: &str, data: &Value) -> bool {
    let event = Fact {
        id: String::new(),
        stream: String::new(),
        version: 1,
        position: 1,
        kind: kind.to_owned(),
        payload: data.clone(),
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    };
    matches!(plan(&event), Ok(Some(_)))
}
