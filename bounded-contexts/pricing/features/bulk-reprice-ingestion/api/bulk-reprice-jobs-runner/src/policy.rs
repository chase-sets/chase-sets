//! `pricing.bulk-reprice-ingestion`: how many rows of an upload make a wave.
use serde_json::Value;

pub const KEY: &str = "pricing.bulk-reprice-ingestion";
/// `BULK_REPRICE_INGESTION_LAUNCH_POLICY_VALUE.chunkSize`.
pub const LAUNCH: usize = 200;

/// Each dial, and the least and the most it may be. One of the first four has no
/// value to fall back to.
const DIALS: [(&str, i64, i64); 6] = [
    ("yieldIntervalMs", 0, 60_000),
    ("maxActiveJobsPerAccount", 1, 1),
    ("maxRowsPerUpload", 1, 1_000_000),
    ("chunkSize", 1, 500),
    ("createJobRateLimitMax", 1, 1_000),
    ("createJobRateLimitWindowMs", 1_000, 86_400_000),
];

/// `decodeBulkRepriceIngestionPolicyValue`, of which only `chunkSize` matters once a
/// job is queued. `None` for a policy that cannot be read.
pub fn chunk(policy: &Value) -> Option<usize> {
    policy.get("enabled")?.as_bool()?;
    for (at, (name, least, most)) in DIALS.into_iter().enumerate() {
        let dial = &policy[name];
        if !(at > 3 && dial.is_null()) && !(least..=most).contains(&whole(dial)?) {
            return None;
        }
    }
    whole(&policy["chunkSize"]).and_then(|size| size.try_into().ok())
}

/// A whole number an operator wrote, as a number or as its digits.
fn whole(value: &Value) -> Option<i64> {
    match value {
        Value::String(text) => text.trim().parse().ok(),
        value => {
            let number = value.as_f64()?;
            (number.fract() == 0.0 && number.abs() < 1e15).then_some(number as i64)
        }
    }
}
