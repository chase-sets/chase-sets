//! The platform policies these reads follow: `resolvePolicy` with
//! `bulk-reprice-ingestion/domain/policy.ts`, `policy.ts` and `management-policy.ts` of
//! `repricing-engine/domain`, `market-trades/domain/stat-hygiene-policy.ts`,
//! `market-rollups/domain/display-policy.ts` and `forecast-ledger/domain/policy.ts`.
//! A value that `governed` refuses is refused whole, whichever of its fields a read uses.

use crate::governed;
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::Value;

pub const BULK: &str = "pricing.bulk-reprice-ingestion";
pub const MANAGEMENT: &str = "pricing.repricing-management";
pub const ENGINE: &str = "pricing.repricing-engine";
pub const HYGIENE: &str = "pricing.market-stat-hygiene";
pub const DISPLAY: &str = "pricing.market-analytics-display";
pub const LEDGER: &str = "pricing.forecast-ledger";

/// `REPRICING_MANAGEMENT_LAUNCH_POLICY_VALUE.floorBindingAlertDays`
pub const ALERT_DAYS: i64 = 7;
/// `REPRICING_ENGINE_LAUNCH_POLICY_VALUE.shippingBasketHistoryDays`
pub const SHIPPING_DAYS: i64 = 90;
/// `MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE.minimumTradeSample`
pub const MINIMUM_SAMPLE: i64 = 3;
/// `MARKET_ANALYTICS_DISPLAY_LAUNCH_POLICY_VALUE`
pub const SHOWN: Display = Display {
    has_markers: true,
    history_days: 180,
    cache_seconds: 86_400,
};

/// `BULK_REPRICE_INGESTION_LAUNCH_POLICY_VALUE`: they are off until a policy says otherwise.
pub const BULK_PRICES: Bulk = Bulk {
    is_on: false,
    most_rows: 250_000,
    most_uploads: 10,
    window_ms: 60_000,
};

/// How many prices a seller may send at once, and how often.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bulk {
    pub is_on: bool,
    pub most_rows: i64,
    /// Of one account within one window.
    pub most_uploads: i64,
    pub window_ms: i64,
}

/// How the market of a product is shown.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Display {
    /// Whether sales that were verified are marked.
    pub has_markers: bool,
    /// How many days a public page goes back.
    pub history_days: i64,
    /// For how long a shared cache may keep a public page.
    pub cache_seconds: i64,
}

/// How forecasts are graded, and of how many listings a grade is told.
#[derive(Clone, Debug, PartialEq)]
pub struct Grading {
    pub horizons: Vec<i64>,
    pub grace: i64,
    pub minimum: i64,
}

/// `FORECAST_LEDGER_LAUNCH_POLICY_VALUE`
impl Default for Grading {
    fn default() -> Self {
        Self {
            horizons: vec![14, 21, 28],
            grace: 2,
            minimum: 30,
        }
    }
}

/// The first of `listActivePolicyDocuments`' candidates whose window covers a time, each bound cut
/// to the whole milliseconds a JavaScript date holds.
const IN_FORCE: &str = "SELECT value FROM platform_policy_documents \
    WHERE policy_key = $1 AND status = 'active' \
        AND isfinite(effective_from) AND date_trunc('milliseconds', effective_from) <= $2::timestamptz \
        AND (effective_until IS NULL \
            OR isfinite(effective_until) AND $2::timestamptz < date_trunc('milliseconds', effective_until)) \
    ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";

/// What `decode` makes of the document in force, or none where the launch value stands.
async fn resolved<T>(
    db: &Pool,
    key: &str,
    now: &str,
    decode: impl Fn(&Value) -> Option<T>,
) -> Result<Option<T>, Failed> {
    let binds = [Bind::Text(key), Bind::Text(now)];
    let Some(row) = rows::all(db, IN_FORCE, &binds).await?.pop() else {
        return Ok(None);
    };
    let value = row.get("value").and_then(decode);
    let unread = || Failed(format!("the active {key} policy cannot be read"));
    value.map(Some).ok_or_else(unread)
}

pub async fn bulk_prices(db: &Pool, now: &str) -> Result<Bulk, Failed> {
    Ok(resolved(db, BULK, now, bulk).await?.unwrap_or(BULK_PRICES))
}

/// For how many days a listing has to be held at its floor before its seller is told.
pub async fn alert_days(db: &Pool, now: &str) -> Result<i64, Failed> {
    let days = resolved(db, MANAGEMENT, now, management).await?;
    Ok(days.unwrap_or(ALERT_DAYS))
}

/// Of how many days the orders say what shipping costs.
pub async fn shipping_days(db: &Pool, now: &str) -> Result<i64, Failed> {
    let days = resolved(db, ENGINE, now, engine).await?;
    Ok(days.unwrap_or(SHIPPING_DAYS))
}

/// How many trades a median needs before it is told.
pub async fn minimum_sample(db: &Pool, now: &str) -> Result<i64, Failed> {
    let sample = resolved(db, HYGIENE, now, hygiene).await?;
    Ok(sample.unwrap_or(MINIMUM_SAMPLE))
}

pub async fn display(db: &Pool, now: &str) -> Result<Display, Failed> {
    Ok(resolved(db, DISPLAY, now, shown).await?.unwrap_or(SHOWN))
}

pub async fn grading(db: &Pool, now: &str) -> Result<Grading, Failed> {
    Ok(resolved(db, LEDGER, now, graded).await?.unwrap_or_default())
}

/// A whole number of a value that was judged.
fn whole(number: &Value) -> Option<i64> {
    number.as_f64().map(|number| number as i64)
}

fn hygiene(policy: &Value) -> Option<i64> {
    whole(&governed::hygiene(policy).ok()?["minimumTradeSample"])
}

fn shown(policy: &Value) -> Option<Display> {
    let read = governed::display(policy).ok()?;
    Some(Display {
        has_markers: read["showVerifiedMarkers"].as_bool()?,
        history_days: whole(&read["publicPageHistoryWindowDays"])?,
        cache_seconds: whole(&read["publicPageCacheTtlSeconds"])?,
    })
}

fn bulk(policy: &Value) -> Option<Bulk> {
    let read = governed::bulk(policy).ok()?;
    Some(Bulk {
        is_on: read["enabled"].as_bool()?,
        most_rows: whole(&read["maxRowsPerUpload"])?,
        most_uploads: whole(&read["createJobRateLimitMax"])?,
        window_ms: whole(&read["createJobRateLimitWindowMs"])?,
    })
}

fn graded(policy: &Value) -> Option<Grading> {
    let read = governed::ledger(policy).ok()?;
    let horizons = read["horizonsDays"].as_array()?.iter().map(whole);
    Some(Grading {
        horizons: horizons.collect::<Option<_>>()?,
        grace: whole(&read["graceDays"])?,
        minimum: whole(&read["gradeDisclosureMinimumCount"])?,
    })
}

fn management(policy: &Value) -> Option<i64> {
    whole(&governed::management(policy).ok()?["floorBindingAlertDays"])
}

/// A policy from before the days of shipping has the launch ones.
fn engine(policy: &Value) -> Option<i64> {
    let read = governed::engine(policy).ok()?;
    read.get("shippingBasketHistoryDays")
        .map_or(Some(SHIPPING_DAYS), whole)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn changed(mut policy: Value, change: &Value) -> Value {
        for (name, value) in change.as_object().unwrap() {
            policy[name] = value.clone();
        }
        policy
    }

    #[test]
    fn bulk_prices_are_on_only_by_a_policy_that_can_be_read() {
        let policy = json!({
            "enabled": true, "chunkSize": 200, "yieldIntervalMs": 25, "maxActiveJobsPerAccount": 1,
            "maxRowsPerUpload": 250_000,
        });
        let on = Some(Bulk {
            is_on: true,
            ..BULK_PRICES
        });
        let dials = json!({
            "maxRowsPerUpload": 3, "createJobRateLimitMax": 1_000, "createJobRateLimitWindowMs": "1000",
        });
        let dialled = Bulk {
            is_on: true,
            most_rows: 3,
            most_uploads: 1_000,
            window_ms: 1_000,
        };
        for (change, told) in [
            (json!({}), on),
            (json!({ "enabled": false }), Some(BULK_PRICES)),
            (dials, Some(dialled)),
            // `Number(value)` takes more than numbers.
            (json!({ "chunkSize": "50", "yieldIntervalMs": null }), on),
            (json!({ "maxActiveJobsPerAccount": true }), on),
            (json!({ "createJobRateLimitMax": null }), on),
            (json!({ "enabled": "true" }), None),
            (json!({ "chunkSize": 501 }), None),
            (json!({ "chunkSize": 1.5 }), None),
            (json!({ "chunkSize": null }), None),
            (json!({ "yieldIntervalMs": -1 }), None),
            (json!({ "maxActiveJobsPerAccount": 2 }), None),
            (json!({ "maxRowsPerUpload": "many" }), None),
            (json!({ "createJobRateLimitMax": 0 }), None),
            (json!({ "createJobRateLimitWindowMs": 999 }), None),
        ] {
            let read = bulk(&changed(policy.clone(), &change));
            assert_eq!(read, told, "{change}");
        }
        assert_eq!(bulk(&json!({})), None);
    }

    #[test]
    fn orders_say_what_shipping_costs_for_as_long_as_the_policy_says() {
        let policy = json!({
            "productRoundCooldownMinutes": 30, "pauseResumeStableHours": 12, "repauseCooldownHours": 1,
            "lastSoldFreshForDays": 30, "hardAskOutlierPriceRatio": 10,
        });
        for (change, days) in [
            (json!({}), Some(90)),
            (json!({ "shippingBasketHistoryDays": 365 }), Some(365)),
            (json!({ "shippingBasketHistoryDays": "14" }), Some(14)),
            (
                json!({ "repauseCooldownHours": null, "another": 1 }),
                Some(90),
            ),
            (json!({ "pauseResumeStableHours": 1.5 }), Some(90)),
            (json!({ "shippingBasketHistoryDays": 0 }), None),
            (json!({ "shippingBasketHistoryDays": 1.5 }), None),
            (json!({ "shippingBasketHistoryDays": null }), None),
            (json!({ "productRoundCooldownMinutes": 14 }), None),
            (json!({ "lastSoldFreshForDays": "soon" }), None),
            (json!({ "spiralBreakerRounds": 2.5 }), None),
            (json!({ "spiralBreakerRounds": 11 }), None),
            (json!({ "spiralBreakerFreezeMinutes": 60.5 }), Some(90)),
            (json!({ "spiralBreakerFreezeMinutes": 59 }), None),
        ] {
            assert_eq!(engine(&changed(policy.clone(), &change)), days, "{change}");
        }
        assert_eq!(engine(&json!({})), None);
    }

    #[test]
    fn a_median_needs_as_many_trades_as_the_policy_says() {
        let policy = json!({
            "minimumTradeSample": 5, "lookbackDays": { "short": 30, "long": 90 },
            "outlierTrimPercentile": 5, "rollupCloserTrailingWindowDays": 3,
        });
        for (change, sample) in [
            (json!({}), Some(5)),
            (
                json!({ "minimumTradeSample": "50", "another": 1 }),
                Some(50),
            ),
            (json!({ "outlierTrimPercentile": null }), Some(5)),
            (
                json!({ "lookbackDays": { "short": 7, "long": 7 } }),
                Some(5),
            ),
            (json!({ "minimumTradeSample": 0 }), None),
            (json!({ "minimumTradeSample": 51 }), None),
            (json!({ "minimumTradeSample": 2.5 }), None),
            (json!({ "minimumTradeSample": "some" }), None),
            (json!({ "lookbackDays": [30, 90] }), None),
            (json!({ "lookbackDays": { "short": 30 } }), None),
            (json!({ "lookbackDays": { "short": 30, "long": 29 } }), None),
            (json!({ "outlierTrimPercentile": 26 }), None),
            (json!({ "rollupCloserTrailingWindowDays": 0 }), None),
        ] {
            let told = hygiene(&changed(policy.clone(), &change));
            assert_eq!(told, sample, "{change}");
        }
        assert_eq!(hygiene(&json!({})), None);
    }

    #[test]
    fn a_market_is_shown_as_its_policy_says() {
        let policy = json!({
            "showVerifiedMarkers": false, "publicPageHistoryWindowDays": 30, "publicPageCacheTtlSeconds": 60,
        });
        let told = Display {
            has_markers: false,
            history_days: 30,
            cache_seconds: 60,
        };
        assert_eq!(shown(&policy), Some(told));
        for change in [
            json!({ "showVerifiedMarkers": 1 }),
            json!({ "showVerifiedMarkers": null }),
            json!({ "publicPageHistoryWindowDays": 29 }),
            json!({ "publicPageHistoryWindowDays": 366 }),
            json!({ "publicPageCacheTtlSeconds": 59 }),
            json!({ "publicPageCacheTtlSeconds": 604_801 }),
            json!({ "publicPageCacheTtlSeconds": null }),
        ] {
            assert_eq!(shown(&changed(policy.clone(), &change)), None, "{change}");
        }
    }

    #[test]
    fn forecasts_are_graded_as_the_policy_says() {
        let told = |policy: Value| graded(&policy);
        assert_eq!(told(json!({})), Some(Grading::default()));
        let all = json!({
            "horizonsDays": [7, 21.0, 90], "graceDays": 0, "adoptedForecastKind": "own-kind-2",
            "adoptionHorizonDays": 7, "gradeDisclosureMinimumCount": 1,
        });
        let expected = Grading {
            horizons: vec![7, 21, 90],
            grace: 0,
            minimum: 1,
        };
        assert_eq!(told(all), Some(expected));
        for policy in [
            json!({ "another": 1 }),
            json!({ "horizonsDays": [] }),
            json!({ "horizonsDays": 21 }),
            json!({ "horizonsDays": ["21"] }),
            json!({ "horizonsDays": [21, 14] }),
            json!({ "horizonsDays": [21, 21] }),
            json!({ "horizonsDays": [0, 21] }),
            json!({ "horizonsDays": [21, 91] }),
            json!({ "horizonsDays": [21.5] }),
            json!({ "graceDays": 14 }),
            json!({ "graceDays": -1 }),
            json!({ "graceDays": null }),
            json!({ "adoptedForecastKind": "Curve" }),
            json!({ "adoptedForecastKind": "2nd" }),
            json!({ "adoptedForecastKind": "" }),
            json!({ "adoptedForecastKind": "curve\n" }),
            json!({ "adoptedForecastKind": null }),
            json!({ "adoptionHorizonDays": 20 }),
            json!({ "horizonsDays": [14, 28] }),
            json!({ "gradeDisclosureMinimumCount": 0 }),
            json!({ "gradeDisclosureMinimumCount": 1.5 }),
            json!({ "gradeDisclosureMinimumCount": "30" }),
        ] {
            assert_eq!(told(policy.clone()), None, "{policy}");
        }
    }

    #[test]
    fn the_alert_waits_as_long_as_its_policy_says() {
        for (policy, days) in [
            (json!({}), Some(7)),
            (json!({ "floorBindingAlertDays": 90 }), Some(90)),
            (
                json!({ "floorBindingAlertDays": 3.0, "digestLagWarnHours": 48 }),
                Some(3),
            ),
            (json!({ "digestSettleMinutes": 120 }), Some(7)),
            (json!({ "floorBindingAlertDays": 0 }), None),
            (json!({ "floorBindingAlertDays": 91 }), None),
            (json!({ "floorBindingAlertDays": "7" }), None),
            (json!({ "floorBindingAlertDays": null }), None),
            (json!({ "digestSettleMinutes": 121 }), None),
            (json!({ "digestLagWarnHours": 49 }), None),
            (json!({ "digestLagWarnHours": 1.5 }), None),
            (json!({ "another": 1 }), None),
        ] {
            assert_eq!(management(&policy), days, "{policy}");
        }
    }
}
