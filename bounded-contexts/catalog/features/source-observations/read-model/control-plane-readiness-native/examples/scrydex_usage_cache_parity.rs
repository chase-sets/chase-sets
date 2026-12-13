use catalog_control_plane_readiness::{
    readiness::ProviderUsageObservation,
    scrydex_usage_cache::{
        CheckedUsage, CompletedUsage, ReadMode, ReadPlan, RefreshPurpose, ScrydexUsageCache,
    },
};

const START: &str = "2026-10-09T12:00:00.000Z";
const BEFORE: &str = "2026-10-09T12:14:59.999Z";
const FAILURE: &str = "2026-10-09T12:15:00.000Z";
const AFTER_FAILURE: &str = "2026-10-09T12:15:00.001Z";
const EXHAUSTION: &str = "2026-10-09T12:30:00.000Z";
const RECOVERY: &str = "2026-10-09T12:45:00.000Z";

fn checked(observed_at: &str) -> CompletedUsage {
    let body = serde_json::json!({
        "data": {
            "total_credits_consumed": 8_766,
            "overage_credits_consumed": 0,
            "credits_remaining": 41_234,
            "period_start": "2026-09-22T19:39:46.000Z",
            "period_end": "2026-10-22T19:39:46.000Z",
            "account_id": "synthetic-account-8427"
        }
    });
    let clock =
        time::OffsetDateTime::parse(observed_at, &time::format_description::well_known::Rfc3339)
            .expect("fixed fixture clock");
    let checked_at_ms =
        i64::try_from(clock.unix_timestamp_nanos() / 1_000_000).expect("fixed fixture range");
    CompletedUsage::Checked(CheckedUsage::from_scrydex_response(
        &body,
        checked_at_ms,
        observed_at.into(),
    ))
}

fn failed(code: &str, message: &str) -> CompletedUsage {
    CompletedUsage::Unavailable {
        code: Some(code.into()),
        degraded_diagnostic: Some(message.into()),
        credit_diagnostic: None,
    }
}

fn probe() -> Option<Vec<ProviderUsageObservation>> {
    let mut output = vec![ScrydexUsageCache::not_configured()];
    let mut cache = ScrydexUsageCache::default();
    for (at, outcome) in [
        (START, Some(checked(START))),
        (BEFORE, None),
        (
            FAILURE,
            Some(failed(
                "provider-degraded",
                "Scrydex provider appears degraded with HTTP 503.",
            )),
        ),
        (AFTER_FAILURE, None),
        (
            EXHAUSTION,
            Some(failed(
                "scrydex-credit-exhausted",
                "Scrydex reported credit exhaustion or payment-required state; provider details are redacted.",
            )),
        ),
        (RECOVERY, Some(checked(RECOVERY))),
    ] {
        output.push(
            match (
                cache.read(at, ReadMode::Ordinary(RefreshPurpose::Bootstrap)),
                outcome,
            ) {
                (ReadPlan::Start(refresh), Some(outcome)) => cache.finish(&refresh, outcome)?,
                (ReadPlan::Cached(value), None) => *value,
                _ => return None,
            },
        );
    }
    Some(output)
}

fn main() -> Result<(), &'static str> {
    println!(
        "{}",
        serde_json::to_string(&probe().ok_or("cache fixture refused")?)
            .map_err(|_| "cache receipt refused")?
    );
    Ok(())
}
