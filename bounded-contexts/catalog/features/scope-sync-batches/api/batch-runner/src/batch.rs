//! The rules of a batch, without a database.
use catalog_source_observation_run_status::import_credits::is_refusal;
use regex::Regex;
use serde_json::Value;
use std::{collections::HashMap, sync::LazyLock};

/// Whether a turn that has seen to so many scopes sees to another, as the batch of the last allows.
pub fn has_another(budget: &Value, seen: u32) -> bool {
    let allowed = budget["maxScopesPerTurn"].as_f64();
    allowed.is_some_and(|allowed| f64::from(seen) < allowed)
}

/// What a batch's operator allowed. One that says less than this starts nothing.
pub struct Budget<'a> {
    each: f64,
    of: &'a Value,
    failures: f64,
}

impl<'a> Budget<'a> {
    pub fn read(of: &'a Value) -> Option<Self> {
        let number = |name: &str| of.get(name)?.as_f64();
        Some(Self {
            each: number("defaultProviderConcurrency")?,
            of: of.get("providerConcurrency")?,
            failures: number("providerFailureThreshold")?,
        })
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

/// A scope that failed: its batch, its providers and why.
pub type Failure = (String, Vec<String>, Option<String>);

/// The most failures that each batch has of one provider. One that was not asked, for want of
/// credits, did not fail.
pub fn failures(failed: &[Failure]) -> HashMap<&str, i64> {
    let mut of = HashMap::<(&str, &str), i64>::new();
    let mut most = HashMap::new();
    for (batch, providers, words) in failed {
        if words.as_deref().is_some_and(is_refusal) {
            continue;
        }
        for provider in providers {
            let count = of.entry((batch, provider)).or_default();
            *count += 1;
            let most = most.entry(batch.as_str()).or_default();
            *most = (*count).max(*most);
        }
    }
    most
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

/// What an operator is told of a refusal, without what may be an address or a secret:
/// `supportSafeError`.
pub fn safe(words: &str) -> String {
    static HIDDEN: LazyLock<[(Regex, &str); 3]> = LazyLock::new(|| {
        [
            (r"(?i)https?://\S+", "[redacted-url]"),
            (r"(?i)(?-u:\b)bearer\s+\S+", "[redacted]"),
            (
                r"(?i)(?:api[-_ ]?key|token|secret|password|authorization|cookie|account)\s*[=:]\s*\S+",
                "[redacted]",
            ),
        ]
        .map(|(hidden, shown)| (Regex::new(hidden).expect("the pattern is fixed"), shown))
    });
    let mut words = words.to_owned();
    for (hidden, shown) in HIDDEN.iter() {
        words = hidden.replace_all(&words, *shown).into_owned();
    }
    let mut units = 0;
    let kept = words.chars().take_while(|one| {
        units += one.len_utf16();
        units <= 500
    });
    kept.collect()
}
