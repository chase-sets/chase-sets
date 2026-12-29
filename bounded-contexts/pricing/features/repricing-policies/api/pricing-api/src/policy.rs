//! The platform policies these reads follow: `resolvePolicy` with
//! `bulk-reprice-ingestion/domain/policy.ts`, `policy.ts` and `management-policy.ts` of
//! `repricing-engine/domain`, `market-trades/domain/stat-hygiene-policy.ts`,
//! `market-rollups/domain/display-policy.ts` and `forecast-ledger/domain/policy.ts`.
//! A value either decoder refuses is refused whole, whichever of its fields a read uses.

use chase_sets_api_mounts::{
    Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value};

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
    decode: impl Fn(&Map<String, Value>) -> Option<T>,
) -> Result<Option<T>, Failed> {
    let binds = [Bind::Text(key), Bind::Text(now)];
    let Some(row) = rows::all(db, IN_FORCE, &binds).await?.pop() else {
        return Ok(None);
    };
    let value = row.get("value").and_then(Value::as_object).and_then(decode);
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

/// `normalizeBoundedInteger`
fn whole(policy: &Map<String, Value>, name: &str, least: i64, most: i64) -> Option<i64> {
    let dial = coerce::number(policy.get(name)?)?;
    let dial = (dial.fract() == 0.0).then_some(dial as i64)?;
    (least..=most).contains(&dial).then_some(dial)
}

/// `decodeMarketStatHygienePolicyValue`, of which these reads need the trades of a median alone.
fn hygiene(policy: &Map<String, Value>) -> Option<i64> {
    let sample = whole(policy, "minimumTradeSample", 1, 50)?;
    let lookback = policy.get("lookbackDays")?.as_object()?;
    let short = whole(lookback, "short", 1, 365)?;
    whole(lookback, "long", short, 365)?;
    whole(policy, "outlierTrimPercentile", 0, 25)?;
    whole(policy, "rollupCloserTrailingWindowDays", 1, 30)?;
    Some(sample)
}

/// `decodeMarketAnalyticsDisplayPolicyValue`
fn shown(policy: &Map<String, Value>) -> Option<Display> {
    Some(Display {
        has_markers: policy.get("showVerifiedMarkers")?.as_bool()?,
        history_days: whole(policy, "publicPageHistoryWindowDays", 30, 365)?,
        cache_seconds: whole(policy, "publicPageCacheTtlSeconds", 60, 604_800)?,
    })
}

/// `decodeBulkRepriceIngestionPolicyValue`, but for the dials of its worker.
fn bulk(policy: &Map<String, Value>) -> Option<Bulk> {
    whole(policy, "chunkSize", 1, 500)?;
    whole(policy, "yieldIntervalMs", 0, 60_000)?;
    whole(policy, "maxActiveJobsPerAccount", 1, 1)?;
    // These two came later, so a policy without them has the launch values.
    let later = |name: &str, launch: i64, least: i64, most: i64| match policy.get(name) {
        None | Some(Value::Null) => Some(launch),
        Some(_) => whole(policy, name, least, most),
    };
    Some(Bulk {
        is_on: policy.get("enabled")?.as_bool()?,
        most_rows: whole(policy, "maxRowsPerUpload", 1, 1_000_000)?,
        most_uploads: later("createJobRateLimitMax", BULK_PRICES.most_uploads, 1, 1_000)?,
        window_ms: later(
            "createJobRateLimitWindowMs",
            BULK_PRICES.window_ms,
            1_000,
            86_400_000,
        )?,
    })
}

/// `decodeForecastLedgerPolicyValue`. A policy without a value has the launch one.
fn graded(policy: &Map<String, Value>) -> Option<Grading> {
    const KNOWN: [&str; 5] = [
        "horizonsDays",
        "graceDays",
        "adoptedForecastKind",
        "adoptionHorizonDays",
        "gradeDisclosureMinimumCount",
    ];
    if !policy.keys().all(|key| KNOWN.contains(&key.as_str())) {
        return None;
    }
    let launch = Grading::default();
    let whole = |value: &Value| {
        let days = value.as_f64().filter(|days| days.fract() == 0.0)?;
        (days.abs() <= 9_007_199_254_740_991.0).then_some(days as i64)
    };
    let dial = |name: &str, launch: i64| policy.get(name).map_or(Some(launch), whole);
    let horizons: Vec<i64> = match policy.get("horizonsDays") {
        Some(days) => days.as_array()?.iter().map(whole).collect::<Option<_>>()?,
        None => launch.horizons,
    };
    let is_ascending = horizons.windows(2).all(|pair| pair[0] < pair[1]);
    if !is_ascending || !horizons.iter().all(|days| (1..=90).contains(days)) {
        return None;
    }
    let grace = dial("graceDays", launch.grace)?;
    if !(0..*horizons.first()?).contains(&grace) {
        return None;
    }
    if let Some(kind) = policy.get("adoptedForecastKind") {
        let is_later = |it: &u8| matches!(it, b'a'..=b'z' | b'0'..=b'9' | b'-');
        let (first, rest) = kind.as_str()?.as_bytes().split_first()?;
        if !first.is_ascii_lowercase() || !rest.iter().all(is_later) {
            return None;
        }
    }
    if !horizons.contains(&dial("adoptionHorizonDays", 21)?) {
        return None;
    }
    let minimum = dial("gradeDisclosureMinimumCount", launch.minimum)?;
    (minimum >= 1).then_some(Grading {
        horizons,
        grace,
        minimum,
    })
}

/// `decodeRepricingManagementPolicyValue`, of which these reads need the alert's days alone.
fn management(policy: &Map<String, Value>) -> Option<i64> {
    const DIALS: [(&str, i64, i64); 3] = [
        ("floorBindingAlertDays", 90, ALERT_DAYS),
        ("digestSettleMinutes", 120, 10),
        ("digestLagWarnHours", 48, 6),
    ];
    let is_known = |key: &String| DIALS.iter().any(|(name, ..)| name == key);
    if !policy.keys().all(is_known) {
        return None;
    }
    let dial = |(name, most, launch): (&str, i64, i64)| {
        let Some(value) = policy.get(name) else {
            return Some(launch);
        };
        let dial = value.as_f64().filter(|dial| dial.fract() == 0.0)?;
        (1.0..=most as f64).contains(&dial).then_some(dial as i64)
    };
    let dials: Option<Vec<i64>> = DIALS.into_iter().map(dial).collect();
    dials?.first().copied()
}

/// `decodeRepricingEnginePolicyValue`, of which these reads need the days of shipping alone.
fn engine(policy: &Map<String, Value>) -> Option<i64> {
    let dial = |name: &str, least: f64, most: f64| {
        let dial = coerce::number(policy.get(name)?)?;
        (least..=most).contains(&dial).then_some(dial)
    };
    for (name, least, most) in [
        ("productRoundCooldownMinutes", 15.0, 60.0),
        ("pauseResumeStableHours", 1.0, 72.0),
        ("repauseCooldownHours", 0.0, 24.0),
        ("lastSoldFreshForDays", 1.0, 365.0),
        ("hardAskOutlierPriceRatio", 2.0, 1_000.0),
    ] {
        dial(name, least, most)?;
    }
    // These came later, so a policy without them has the launch values.
    let later = |name: &str, least: f64, most: f64, launch: f64| {
        if policy.contains_key(name) {
            dial(name, least, most)
        } else {
            Some(launch)
        }
    };
    let whole = |dial: &f64| dial.fract() == 0.0;
    later("spiralBreakerRounds", 2.0, 10.0, 3.0).filter(whole)?;
    later("spiralBreakerFreezeMinutes", 60.0, 1_440.0, 120.0)?;
    let days = later(
        "shippingBasketHistoryDays",
        1.0,
        365.0,
        SHIPPING_DAYS as f64,
    );
    days.filter(whole).map(|days| days as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn changed(mut policy: Value, change: &Value) -> Map<String, Value> {
        for (name, value) in change.as_object().unwrap() {
            policy[name] = value.clone();
        }
        policy.as_object().unwrap().clone()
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
        assert_eq!(bulk(&Map::new()), None);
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
        assert_eq!(engine(&Map::new()), None);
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
        assert_eq!(hygiene(&Map::new()), None);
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
        assert_eq!(shown(policy.as_object().unwrap()), Some(told));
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
        let told = |policy: Value| graded(policy.as_object().unwrap());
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
            assert_eq!(management(policy.as_object().unwrap()), days, "{policy}");
        }
    }
}
