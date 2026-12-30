//! The rules of a batch, without a database.
use serde_json::Value;
use std::collections::HashMap;

/// What a batch's operator allowed. One that says less than this starts nothing.
pub struct Budget<'a> {
    scopes: f64,
    each: f64,
    of: &'a Value,
    failures: f64,
}

impl<'a> Budget<'a> {
    pub fn read(of: &'a Value) -> Option<Self> {
        let number = |name: &str| of.get(name)?.as_f64();
        Some(Self {
            scopes: number("maxScopesPerTurn")?,
            each: number("defaultProviderConcurrency")?,
            of: of.get("providerConcurrency")?,
            failures: number("providerFailureThreshold")?,
        })
    }

    /// Whether a turn that has seen to so many scopes sees to another.
    pub fn has_another(&self, seen: u32) -> bool {
        f64::from(seen) < self.scopes
    }

    /// `providerConcurrencyAvailable`
    pub fn has_room(&self, providers: &[String], active: &HashMap<String, i64>) -> bool {
        providers.iter().all(|provider| {
            let limit = self.of.get(provider).and_then(Value::as_f64);
            let active = active.get(provider).copied().unwrap_or(0);
            (active as f64) < limit.unwrap_or(self.each)
        })
    }

    /// Whether so many failed scopes of one provider keep the batch from starting more.
    pub fn is_spent(&self, failed: i64) -> bool {
        (failed as f64) >= self.failures
    }
}

/// `scopeSyncBatchStatusFromUnits`, and whether the batch has ended with it.
pub fn status(states: &[String]) -> (&'static str, bool) {
    let count = |state: &str| states.iter().filter(|of| *of == state).count();
    let (completed, failed, cancelled) = (count("completed"), count("failed"), count("cancelled"));
    if count("running") > 0 {
        ("running", false)
    } else if count("queued") > 0 {
        ("queued", false)
    } else if completed == states.len() {
        ("completed", true)
    } else if cancelled == states.len() {
        ("cancelled", true)
    } else if completed > 0 && failed + cancelled > 0 {
        ("partial", true)
    } else if failed > 0 {
        ("failed", true)
    } else {
        ("cancelled", true)
    }
}
