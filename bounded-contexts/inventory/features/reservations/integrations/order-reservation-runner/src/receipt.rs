//! The receipts of `createInventoryMutationRuntime`: an attempt made from the
//! source event runs once, and a repeated one returns what the first recorded.
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// A command as its receipt identifies it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attempt {
    id: String,
    /// `attempt_key`.
    pub key: String,
    pub family: &'static str,
    pub target: String,
    /// `intent_hash`.
    pub intent: String,
}

impl Attempt {
    /// `inventoryMutationAttemptFromSource` and `withInventoryMutationAttempt`.
    pub fn new(
        event: &str,
        operation: &str,
        family: &'static str,
        target: &str,
        intent: &Value,
    ) -> Self {
        let source = format!("inventory-source-attempt/v1\n{event}\n{operation}");
        let id = format!("iat_{}", hex(&source));
        Self {
            key: hex(&format!("{id}\n")),
            id,
            family,
            target: target.to_owned(),
            intent: fingerprint(intent),
        }
    }

    /// `withInventoryMutationChildAttempt`: the same command, recorded again as
    /// a step of this one.
    pub fn child(&self, name: &str) -> Self {
        Self {
            key: hex(&format!("{}\n/{name}", self.id)),
            ..self.clone()
        }
    }

    /// `withInventoryMutationChildAttempt` for a command of another family, made
    /// as a step of this one.
    pub fn step(&self, name: &str, family: &'static str, target: &str, intent: &Value) -> Self {
        Self {
            family,
            target: target.to_owned(),
            intent: fingerprint(intent),
            ..self.child(name)
        }
    }
}
/// `normalizeInventoryMutationIntent` of the hold an order's request places or
/// converts. The source reference is the one part it does not trim.
pub fn placing(target: &str, seller: &str, item: &str, quantity: i64, source: &Value) -> Value {
    json!({
        "holdId": target,
        "accountId": js::trim(seller),
        "itemId": js::trim(item),
        "quantity": quantity,
        "reason": crate::REASON,
        "notes": null,
        "purpose": "order",
        "sourceRef": source,
        "expiresAt": null,
    })
}

/// `normalizeInventoryMutationIntent` of a release.
pub fn releasing(seller: &str, hold: &str, reason: &str) -> Value {
    json!({
        "accountId": js::trim(seller),
        "holdId": js::trim(hold),
        "releaseReason": reason,
    })
}

/// `inventoryMutationFingerprint`.
pub fn fingerprint(value: &Value) -> String {
    hex(&format!("{INTENT}{}", canonical(value)))
}

/// What a fingerprint's text starts with.
pub const INTENT: &str = "inventory-intent/v1\n";

/// Members in the order of their UTF-16 code units, whichever map serde_json
/// was built with.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Array(entries) => {
            let entries: Vec<String> = entries.iter().map(canonical).collect();
            format!("[{}]", entries.join(","))
        }
        Value::Object(members) => {
            let mut keys: Vec<String> = members.keys().cloned().collect();
            js::sort(&mut keys);
            let members: Vec<String> = keys
                .iter()
                .map(|key| {
                    let name = js::stringify(&Value::from(key.as_str()));
                    format!("{name}:{}", canonical(&members[key]))
                })
                .collect();
            format!("{{{}}}", members.join(","))
        }
        value => js::stringify(value),
    }
}

/// `createHash("sha256").update(text).digest("hex")`.
pub fn hex(text: &str) -> String {
    let digest = Sha256::digest(text);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}
