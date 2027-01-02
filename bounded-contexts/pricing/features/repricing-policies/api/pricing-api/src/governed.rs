//! What an operator may set Pricing's policies to at the policy console: `decodeValue` of each, which also says what
//! the policy in force is read as. Each refuses in the TypeScript's words, and the first thing that is wrong in its
//! order.

use chase_sets_api_mounts::{coerce, money};
use chase_sets_policy_documents::{SOURCE, Stop, body::NO_TEXT, governed::Governed};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

use crate::policy::{self, BULK_PRICES, Grading, SHIPPING_DAYS};

type Fields = Map<String, Value>;
type Read<T> = Result<T, Stop>;

/// `Number.MAX_SAFE_INTEGER`
const SAFE: f64 = 9_007_199_254_740_991.0;

pub static GOVERNED: &[Governed] = &[
    of(policy::BULK, bulk),
    of("pricing.economics", economics),
    of(policy::LEDGER, ledger),
    of("pricing.demand-curve", curve),
    of("pricing.market-estimate", estimate),
    of(policy::DISPLAY, display),
    of(policy::HYGIENE, hygiene),
    of("pricing.provider-observation", observation),
    of(policy::MANAGEMENT, management),
    of(policy::ENGINE, engine),
    of("pricing.price-signal", signal),
];

const fn of(key: &'static str, decode: fn(&Value) -> Read<Value>) -> Governed {
    Governed {
        key,
        source: SOURCE,
        decode,
    }
}

fn refuse<T>(words: impl Into<String>) -> Read<T> {
    Err(Stop::Refused(words.into()))
}

/// What the value of a policy has to be, or a part of it.
fn object<'a>(value: Option<&'a Value>, words: &str) -> Read<&'a Fields> {
    value
        .and_then(Value::as_object)
        .ok_or_else(|| Stop::refused(words))
}

/// `Number(value)`
fn number(value: Option<&Value>) -> Read<f64> {
    let number = value.map_or(Some(f64::NAN), coerce::number);
    number.ok_or_else(|| Stop::refused(NO_TEXT))
}

/// A number that was given as one.
fn given(value: Option<&Value>) -> f64 {
    value.and_then(Value::as_f64).unwrap_or(f64::NAN)
}

fn is_whole(number: f64) -> bool {
    number.fract() == 0.0
}

/// A number from one to another, both as the words of a refusal tell them.
fn between(number: f64, least: f64, most: f64, words: &str) -> Read<f64> {
    if (least..=most).contains(&number) {
        return Ok(number);
    }
    let told = |bound: f64| js::stringify(&bound.into());
    refuse(format!(
        "{words} between {} and {}.",
        told(least),
        told(most)
    ))
}

fn whole_between(number: f64, least: f64, most: f64, words: &str) -> Read<f64> {
    let number = if is_whole(number) { number } else { f64::NAN };
    between(number, least, most, words)
}

/// `decodeBulkRepriceIngestionPolicyValue`
pub fn bulk(value: &Value) -> Read<Value> {
    let words = "Bulk reprice ingestion policy value must be an object.";
    let fields = object(Some(value), words)?;
    let Some(&Value::Bool(is_on)) = fields.get("enabled") else {
        return refuse("enabled must be a boolean.");
    };
    let dial = |name: &str, number: f64, least, most| {
        whole_between(number, least, most, &format!("{name} must be an integer"))
    };
    let set = |name, least, most| dial(name, number(fields.get(name))?, least, most);
    // These two came later, so a policy without them has the launch values.
    let later = |name: &str, launch: i64, least, most| match fields.get(name) {
        None | Some(Value::Null) => Ok(launch as f64),
        given => dial(name, number(given)?, least, most),
    };
    Ok(json!({
        "enabled": is_on,
        "chunkSize": set("chunkSize", 1.0, 500.0)?,
        "yieldIntervalMs": set("yieldIntervalMs", 0.0, 60_000.0)?,
        "maxActiveJobsPerAccount": set("maxActiveJobsPerAccount", 1.0, 1.0)?,
        "maxRowsPerUpload": set("maxRowsPerUpload", 1.0, 1_000_000.0)?,
        "createJobRateLimitMax":
            later("createJobRateLimitMax", BULK_PRICES.most_uploads, 1.0, 1_000.0)?,
        "createJobRateLimitWindowMs":
            later("createJobRateLimitWindowMs", BULK_PRICES.window_ms, 1_000.0, 86_400_000.0)?,
    }))
}

/// `decodeEconomicsPolicyValue`
fn economics(value: &Value) -> Read<Value> {
    const NAMES: [&str; 14] = [
        "costBasisDiscountPerUnitAmount",
        "defaultCostBasisShareOfMarketBps",
        "defaultDailyReturnHurdle",
        "defaultObservedHoldDays",
        "defaultTurnaroundDays",
        "maximumObservationDurationDays",
        "minimumCostBasisCoverageBps",
        "minimumHoldSamples",
        "minimumTurnaroundSamples",
        "observationStatistic",
        "observationWindowDays",
        "sellerHandlingCapPerUnitAmount",
        "sellerHandlingFixedPerUnitAmount",
        "sellerHandlingRelativeBps",
    ];
    let fields = object(Some(value), "Economics policy value must be an object.")?;
    if fields.len() != NAMES.len() || !NAMES.iter().all(|name| fields.contains_key(*name)) {
        return refuse(format!(
            "Economics policy value must contain exactly: {}.",
            NAMES.join(", ")
        ));
    }
    let basis_points = |name| {
        let number = given(fields.get(name));
        if is_whole(number) && (0.0..=10_000.0).contains(&number) {
            return Ok(number);
        }
        refuse(format!("{name} must be an integer from 0 through 10000."))
    };
    let positive = |name, most: u32| {
        let number = given(fields.get(name));
        if is_whole(number) && (1.0..=f64::from(most)).contains(&number) {
            return Ok(number);
        }
        refuse(format!("{name} must be a positive integer at most {most}."))
    };
    let days = |name| positive(name, 3_650);
    let samples = |name| positive(name, 100_000);
    // An amount as it is written from cents.
    let amount = |name, may_be_less: bool, words| {
        let text = fields.get(name).and_then(Value::as_str);
        let cents = text.and_then(|text| {
            let cents = money::cents(text)?;
            (money::amount(cents) == text).then_some(cents)
        });
        match cents {
            Some(cents) if may_be_less || cents >= 0 => Ok(text),
            _ => refuse(format!(
                "{name} must be canonical {words} fixed-decimal money."
            )),
        }
    };
    let positive_amount = |name| amount(name, false, "non-negative");

    let longest = days("maximumObservationDurationDays")?;
    let window = days("observationWindowDays")?;
    if longest > window {
        return refuse("maximumObservationDurationDays cannot exceed observationWindowDays.");
    }
    Ok(json!({
        "sellerHandlingRelativeBps": basis_points("sellerHandlingRelativeBps")?,
        "sellerHandlingFixedPerUnitAmount": positive_amount("sellerHandlingFixedPerUnitAmount")?,
        "sellerHandlingCapPerUnitAmount": match fields.get("sellerHandlingCapPerUnitAmount") {
            Some(Value::Null) => None,
            _ => positive_amount("sellerHandlingCapPerUnitAmount")?,
        },
        "costBasisDiscountPerUnitAmount":
            amount("costBasisDiscountPerUnitAmount", true, "signed")?,
        "defaultCostBasisShareOfMarketBps": basis_points("defaultCostBasisShareOfMarketBps")?,
        "minimumCostBasisCoverageBps": basis_points("minimumCostBasisCoverageBps")?,
        "defaultObservedHoldDays": days("defaultObservedHoldDays")?,
        "defaultTurnaroundDays": days("defaultTurnaroundDays")?,
        "defaultDailyReturnHurdle": match given(fields.get("defaultDailyReturnHurdle")) {
            hurdle if hurdle.is_finite() => hurdle,
            _ => return refuse("defaultDailyReturnHurdle must be finite."),
        },
        "observationWindowDays": window,
        "minimumHoldSamples": samples("minimumHoldSamples")?,
        "minimumTurnaroundSamples": samples("minimumTurnaroundSamples")?,
        "observationStatistic": match fields.get("observationStatistic").and_then(Value::as_str) {
            Some("median") => "median",
            _ => return refuse("observationStatistic must be median."),
        },
        "maximumObservationDurationDays": longest,
    }))
}

/// `decodeForecastLedgerPolicyValue`. A policy without a value has the launch one.
pub fn ledger(value: &Value) -> Read<Value> {
    const NAMES: [&str; 5] = [
        "horizonsDays",
        "graceDays",
        "adoptedForecastKind",
        "adoptionHorizonDays",
        "gradeDisclosureMinimumCount",
    ];
    let fields = object(
        Some(value),
        "Forecast-ledger policy value must be an object.",
    )?;
    if !fields.keys().all(|name| NAMES.contains(&name.as_str())) {
        return refuse("Unknown forecast-ledger policy key.");
    }
    let launch = Grading::default();
    let dial = |name, launch: i64| match fields.get(name) {
        None => launch as f64,
        value => given(value),
    };
    let horizons: Vec<f64> = match fields.get("horizonsDays") {
        None => launch.horizons.iter().map(|days| *days as f64).collect(),
        Some(days) => {
            let days = days.as_array().map(Vec::as_slice).unwrap_or_default();
            days.iter().map(|days| given(Some(days))).collect()
        }
    };
    let is_day = |days: &f64| is_whole(*days) && (1.0..=90.0).contains(days);
    let is_ascending = horizons.windows(2).all(|pair| pair[0] < pair[1]);
    let shortest = match horizons.first() {
        Some(shortest) if is_ascending && horizons.iter().all(is_day) => *shortest,
        _ => return refuse("horizonsDays must be ascending distinct integers between 1 and 90."),
    };
    let grace = dial("graceDays", launch.grace);
    if !is_whole(grace) || !(0.0..shortest).contains(&grace) {
        return refuse("graceDays must be a nonnegative integer below the shortest horizon.");
    }
    let kind = fields
        .get("adoptedForecastKind")
        .map_or(Some("curve"), Value::as_str);
    let is_later = |it: &u8| matches!(it, b'a'..=b'z' | b'0'..=b'9' | b'-');
    let is_kind = |kind: &&str| {
        let kind = kind.as_bytes();
        kind.first().is_some_and(u8::is_ascii_lowercase) && kind.iter().all(is_later)
    };
    let Some(kind) = kind.filter(is_kind) else {
        return refuse("adoptedForecastKind must name a Forecast Kind.");
    };
    let adoption = dial("adoptionHorizonDays", 21);
    if !horizons.contains(&adoption) {
        return refuse("adoptionHorizonDays must be one of horizonsDays.");
    }
    let minimum = dial("gradeDisclosureMinimumCount", launch.minimum);
    if !is_whole(minimum) || !(1.0..=SAFE).contains(&minimum) {
        return refuse("gradeDisclosureMinimumCount must be a positive safe integer.");
    }
    Ok(json!({
        "horizonsDays": horizons,
        "graceDays": grace,
        "adoptedForecastKind": kind,
        "adoptionHorizonDays": adoption,
        "gradeDisclosureMinimumCount": minimum,
    }))
}

/// `decodeDemandCurvePolicyValue`
fn curve(value: &Value) -> Read<Value> {
    const NAMES: [&str; 10] = [
        "conditionOrder",
        "decayHalfLifeDays",
        "historyDays",
        "salesLimit",
        "hopelessHorizonDays",
        "freshForHours",
        "minimumObservationsPerCondition",
        "percentiles",
        "siblingRatioReachLimit",
        "zipfExponentBounds",
    ];
    // The one that came later, with its launch value.
    const LATER: (&str, f64) = ("freshForHours", 48.0);
    let of = |value, name, names: &[&str]| {
        let fields = object(value, &format!("{name} must be an object."))?;
        let is_known = |field: &String| names.contains(&field.as_str());
        let is_there = |field: &&str| *field == LATER.0 || fields.contains_key(*field);
        if fields.keys().all(is_known) && names.iter().all(is_there) {
            return Ok(fields);
        }
        refuse(format!("{name} has missing or unknown fields."))
    };
    let fields = of(Some(value), "Demand-curve policy", &NAMES)?;

    let list = |name| fields.get(name).and_then(Value::as_array);
    let conditions: Option<Vec<&str>> =
        list("conditionOrder").and_then(|all| all.iter().map(Value::as_str).collect());
    let is_condition = |(at, condition): (usize, &&str)| {
        let conditions = conditions.iter().flatten();
        !condition.is_empty()
            && js::trim(condition) == *condition
            && conditions.take(at).all(|earlier| earlier != condition)
    };
    let are_conditions = conditions.as_ref().is_some_and(|all| {
        (2..=20).contains(&all.len()) && all.iter().enumerate().all(is_condition)
    });
    if !are_conditions {
        return refuse("Condition order must contain distinct verbatim conditions.");
    }
    let percentiles: Vec<f64> = list("percentiles")
        .map(|all| all.iter().map(|one| given(Some(one))).collect())
        .unwrap_or_default();
    let is_percentile = |it: &f64| is_whole(*it) && (1.0..=99.0).contains(it);
    let is_ascending = percentiles.windows(2).all(|pair| pair[0] < pair[1]);
    if percentiles.is_empty() || !is_ascending || !percentiles.iter().all(is_percentile) {
        return refuse("Percentiles must be strictly ascending integers between 1 and 99.");
    }
    let zipf = of(
        fields.get("zipfExponentBounds"),
        "Zipf exponent bounds",
        &["minimum", "maximum"],
    )?;
    let words = "must be a number";
    let lowest = given(zipf.get("minimum"));
    let lowest = between(lowest, 0.0, 5.0, &format!("Zipf minimum {words}"))?;
    let highest = given(zipf.get("maximum"));
    let highest = between(highest, lowest, 5.0, &format!("Zipf maximum {words}"))?;

    let any = |name, told: &str, least, most| {
        let number = given(fields.get(name));
        between(number, least, most, &format!("{told} {words}"))
    };
    let whole = |name, told: &str, least, most| {
        let number = match fields.get(name) {
            None => LATER.1,
            value => given(value),
        };
        whole_between(number, least, most, &format!("{told} must be an integer"))
    };
    Ok(json!({
        "conditionOrder": conditions,
        "decayHalfLifeDays": any("decayHalfLifeDays", "Decay half-life", 1.0, 365.0)?,
        "historyDays": whole("historyDays", "History days", 1.0, 365.0)?,
        "salesLimit": whole("salesLimit", "Sales limit", 1.0, 1_000.0)?,
        "hopelessHorizonDays": whole("hopelessHorizonDays", "Hopeless horizon", 1.0, 3_650.0)?,
        "freshForHours": whole(LATER.0, "Freshness hours", 1.0, 336.0)?,
        "minimumObservationsPerCondition": whole(
            "minimumObservationsPerCondition",
            "Minimum condition observations",
            1.0,
            100.0,
        )?,
        "percentiles": percentiles,
        "siblingRatioReachLimit":
            any("siblingRatioReachLimit", "Sibling ratio reach", 1.0, 1_000.0)?,
        "zipfExponentBounds": { "minimum": lowest, "maximum": highest },
    }))
}

/// `boundedInteger` and `normalizeBoundedInteger`: a whole number, or what JavaScript makes one of.
fn dial(fields: &Fields, name: &str, told: &str, least: f64, most: f64) -> Read<f64> {
    let words = format!("{told} must be a whole number");
    whole_between(number(fields.get(name))?, least, most, &words)
}

/// `decodeMarketEstimatePolicyValue`
fn estimate(value: &Value) -> Read<Value> {
    let fields = object(
        Some(value),
        "Market-estimate policy value must be an object.",
    )?;
    let whole = |name, told, least, most| dial(fields, name, told, least, most);
    let weight = |value, told| {
        let weight = number(value)?;
        if weight > 0.0 && weight <= 1.0 {
            return Ok(weight);
        }
        refuse(format!(
            "{told} must be a number greater than 0 and at most 1."
        ))
    };
    let half_life = whole("decayHalfLifeDays", "Decay half-life days", 1.0, 365.0)?;
    let lookback = whole("lookbackDays", "Lookback days", 1.0, 365.0)?;
    let middle = whole("estimatePercentile", "Estimate percentile", 1.0, 99.0)?;
    let low = whole("bandLowPercentile", "Band low percentile", 0.0, 99.0)?;
    let high = whole("bandHighPercentile", "Band high percentile", 1.0, 100.0)?;
    if !(low..=high).contains(&middle) {
        return refuse("Band percentiles must contain the estimate percentile.");
    }

    let weights = object(
        fields.get("sourceWeights"),
        "Source weights must be an object.",
    )?;
    let verified = weight(
        weights.get("platformVerifiedTrade"),
        "Platform verified trade weight",
    )?;
    let own = weight(weights.get("platformTrade"), "Platform trade weight")?;
    let external = weight(weights.get("externalComp"), "External comp weight")?;
    if !(verified >= own && own >= external) {
        return refuse(
            "Source weights must keep the blending order: platform verified >= platform unverified >= external comps.",
        );
    }

    let least_sales = whole(
        "minimumComparableSales",
        "Minimum comparable sales",
        1.0,
        50.0,
    )?;
    // These three came later, so a policy without them has the launch values.
    let later = |name, launch, told, least, most| match fields.get(name) {
        None => Ok(launch),
        value => between(
            number(value)?,
            least,
            most,
            &format!("{told} must be a number"),
        ),
    };
    let least_effective = later(
        "minimumEffectiveSampleSize",
        2.0,
        "Minimum effective sample size",
        1.0,
        50.0,
    )?;
    let outliers = later(
        "outlierPriceRatio",
        10.0,
        "Outlier price ratio",
        2.0,
        1_000.0,
    )?;
    let share = match fields.get("maximumParticipantWeightShare") {
        None => 0.3,
        value => weight(value, "Maximum participant weight share")?,
    };

    let sizes = object(
        fields.get("confidenceSampleSizes"),
        "Confidence sample sizes must be an object.",
    )?;
    let medium = dial(sizes, "medium", "Medium-confidence sample size", 1.0, 500.0)?;
    let large = dial(sizes, "high", "High-confidence sample size", 1.0, 500.0)?;
    if large < medium {
        return refuse(
            "High-confidence sample size must be at least the medium-confidence sample size.",
        );
    }
    let fresh = whole("freshForHours", "Fresh-for hours", 1.0, 336.0)?;
    Ok(json!({
        "decayHalfLifeDays": half_life,
        "lookbackDays": lookback,
        "estimatePercentile": middle,
        "bandLowPercentile": low,
        "bandHighPercentile": high,
        "sourceWeights": {
            "platformVerifiedTrade": verified,
            "platformTrade": own,
            "externalComp": external,
        },
        "minimumComparableSales": least_sales,
        "minimumEffectiveSampleSize": least_effective,
        "outlierPriceRatio": outliers,
        "maximumParticipantWeightShare": share,
        "confidenceSampleSizes": { "medium": medium, "high": large },
        "freshForHours": fresh,
    }))
}

/// `decodeMarketAnalyticsDisplayPolicyValue`
pub fn display(value: &Value) -> Read<Value> {
    let words = "Market analytics display policy value must be an object.";
    let fields = object(Some(value), words)?;
    let Some(&Value::Bool(has_markers)) = fields.get("showVerifiedMarkers") else {
        return refuse("showVerifiedMarkers must be a boolean.");
    };
    Ok(json!({
        "showVerifiedMarkers": has_markers,
        "publicPageHistoryWindowDays": dial(
            fields,
            "publicPageHistoryWindowDays",
            "Public page history window days",
            30.0,
            365.0,
        )?,
        "publicPageCacheTtlSeconds": dial(
            fields,
            "publicPageCacheTtlSeconds",
            "Public page cache TTL seconds",
            60.0,
            604_800.0,
        )?,
    }))
}

/// `decodeMarketStatHygienePolicyValue`
pub fn hygiene(value: &Value) -> Read<Value> {
    let words = "Market stat-hygiene policy value must be an object.";
    let fields = object(Some(value), words)?;
    let sample = dial(
        fields,
        "minimumTradeSample",
        "Minimum trade sample",
        1.0,
        50.0,
    )?;
    let lookback = object(
        fields.get("lookbackDays"),
        "Lookback days must be an object with short and long day counts.",
    )?;
    let short = dial(lookback, "short", "Short lookback days", 1.0, 365.0)?;
    let long = dial(lookback, "long", "Long lookback days", 1.0, 365.0)?;
    if long < short {
        return refuse("Long lookback days must be at least the short lookback days.");
    }
    Ok(json!({
        "minimumTradeSample": sample,
        "lookbackDays": { "short": short, "long": long },
        "outlierTrimPercentile":
            dial(fields, "outlierTrimPercentile", "Outlier trim percentile", 0.0, 25.0)?,
        "rollupCloserTrailingWindowDays": dial(
            fields,
            "rollupCloserTrailingWindowDays",
            "Rollup closer trailing window days",
            1.0,
            30.0,
        )?,
    }))
}

/// `closedRecord`
fn closed<'a>(value: Option<&'a Value>, names: &[&str], told: &str) -> Read<&'a Fields> {
    let fields = object(value, &format!("{told} must be an object."))?;
    if fields.keys().all(|name| names.contains(&name.as_str())) {
        return Ok(fields);
    }
    refuse(format!("{told} contains unsupported fields."))
}

/// A whole number that was given as a number, in the words of `integer` and `boundedPassSize`.
fn through(fields: &Fields, name: &str, told: &str, least: u32, most: u32) -> Read<f64> {
    let number = given(fields.get(name));
    if is_whole(number) && (f64::from(least)..=f64::from(most)).contains(&number) {
        return Ok(number);
    }
    refuse(format!(
        "{told} must be an integer from {least} through {most}."
    ))
}

/// `decodePriceSignalPolicyValue`
fn signal(value: &Value) -> Read<Value> {
    const NAME: &str = "productsPerPass";
    let fields = closed(Some(value), &[NAME], "Price-signal policy")?;
    Ok(json!({ NAME: through(fields, NAME, NAME, 1, 5)? }))
}

/// `decodeProviderObservationPolicyValue`
fn observation(value: &Value) -> Read<Value> {
    const NAMES: [&str; 6] = [
        "capturesPerPass",
        "currency",
        "freeShippingThreshold",
        "secondaryTimeoutMs",
        "listings",
        "sales",
    ];
    const OF_LISTINGS: [&str; 5] = [
        "pageSize",
        "pageBudget",
        "deliveredCeiling",
        "verifiedSellersOnly",
        "excludeOwnSeller",
    ];
    const OF_SALES: [&str; 7] = [
        "pageSize",
        "pageBudget",
        "limit",
        "conditions",
        "languages",
        "variants",
        "listingType",
    ];
    let fields = closed(Some(value), &NAMES, "Provider-observation policy")?;
    let listings = closed(fields.get("listings"), &OF_LISTINGS, "Listings policy")?;
    let sales = closed(fields.get("sales"), &OF_SALES, "Sales policy")?;

    let text = |fields: &Fields, name| fields.get(name).and_then(Value::as_str).map(str::to_owned);
    let is_currency =
        |code: &String| code.len() == 3 && code.bytes().all(|it| it.is_ascii_lowercase());
    let Some(currency) = text(fields, "currency").filter(is_currency) else {
        return refuse("currency must be lowercase ISO alpha-3.");
    };
    let is_listing_type =
        |it: &String| ["ListingWithoutPhotos", "ListingWithPhotos", "All"].contains(&it.as_str());
    let Some(listing_type) = text(sales, "listingType").filter(is_listing_type) else {
        return refuse("sales.listingType is invalid.");
    };
    // As many digits as somebody writes, whether money can be so much or not.
    let is_amount = |text: &String| {
        let is_digits = |part: &str| part.bytes().all(|it| it.is_ascii_digit());
        text.split_once('.').is_some_and(|(whole, part)| {
            !whole.is_empty() && part.len() == 2 && is_digits(whole) && is_digits(part)
        })
    };
    let amount = |fields, name, told: &str| {
        let amount = text(fields, name).filter(is_amount);
        amount.ok_or_else(|| Stop::Refused(format!("{told} must be two-decimal money.")))
    };
    let whole = |fields, part: &str, name: &str, most| {
        through(fields, name, &format!("{part}{name}"), 1, most)
    };
    let flag = |name| match listings.get(name) {
        Some(&Value::Bool(flag)) => Ok(flag),
        _ => refuse(format!("listings.{name} must be boolean.")),
    };
    let numbers = |name| {
        let all = sales.get(name).and_then(Value::as_array);
        let is_number = |it: &Value| {
            let number = given(Some(it));
            is_whole(number) && (0.0..=SAFE).contains(&number)
        };
        match all {
            Some(all) if all.iter().all(is_number) => Ok(all.clone()),
            _ => refuse(format!(
                "sales.{name} must be an array of non-negative integers."
            )),
        }
    };
    Ok(json!({
        "capturesPerPass": whole(fields, "", "capturesPerPass", 5)?,
        "currency": currency,
        "freeShippingThreshold":
            amount(fields, "freeShippingThreshold", "freeShippingThreshold")?,
        "secondaryTimeoutMs": whole(fields, "", "secondaryTimeoutMs", 120_000)?,
        "listings": {
            "pageSize": whole(listings, "listings.", "pageSize", 250)?,
            "pageBudget": whole(listings, "listings.", "pageBudget", 100)?,
            "deliveredCeiling":
                amount(listings, "deliveredCeiling", "listings.deliveredCeiling")?,
            "verifiedSellersOnly": flag("verifiedSellersOnly")?,
            "excludeOwnSeller": flag("excludeOwnSeller")?,
        },
        "sales": {
            "pageSize": whole(sales, "sales.", "pageSize", 250)?,
            "pageBudget": whole(sales, "sales.", "pageBudget", 100)?,
            "limit": whole(sales, "sales.", "limit", 10_000)?,
            "conditions": numbers("conditions")?,
            "languages": numbers("languages")?,
            "variants": numbers("variants")?,
            "listingType": listing_type,
        },
    }))
}

/// `decodeRepricingManagementPolicyValue`
pub fn management(value: &Value) -> Read<Value> {
    const DIALS: [(&str, f64, f64); 3] = [
        ("floorBindingAlertDays", 90.0, 7.0),
        ("digestSettleMinutes", 120.0, 10.0),
        ("digestLagWarnHours", 48.0, 6.0),
    ];
    let words = "Repricing-management policy value must be an object.";
    let fields = object(Some(value), words)?;
    let is_known = |key: &String| DIALS.iter().any(|(name, ..)| name == key);
    if !fields.keys().all(is_known) {
        return refuse("Unknown repricing-management policy key.");
    }
    let mut read = Map::new();
    for (name, most, launch) in DIALS {
        let number = match fields.get(name) {
            None => launch,
            value => given(value),
        };
        let words = format!("{name} must be an integer");
        let number = whole_between(number, 1.0, most, &words)?;
        read.insert(name.to_owned(), number.into());
    }
    Ok(Value::Object(read))
}

/// `decodeRepricingEnginePolicyValue`. The days of shipping came later too, but a policy without them stays without.
pub fn engine(value: &Value) -> Read<Value> {
    const DAYS: &str = "shippingBasketHistoryDays";
    let fields = object(
        Some(value),
        "Repricing-engine policy value must be an object.",
    )?;
    let set = |name: &str, least, most| {
        let words = format!("{name} must be");
        between(number(fields.get(name))?, least, most, &words)
    };
    let later = |name: &str, launch: f64, least, most| match fields.get(name) {
        None => Ok(launch),
        Some(_) => set(name, least, most),
    };
    let rounds = later("spiralBreakerRounds", 3.0, 2.0, 10.0)?;
    if !is_whole(rounds) {
        return refuse("spiralBreakerRounds must be an integer.");
    }
    let days = later(DAYS, SHIPPING_DAYS as f64, 1.0, 365.0)?;
    if !is_whole(days) {
        return refuse(format!("{DAYS} must be an integer."));
    }
    let mut read = json!({
        "productRoundCooldownMinutes": set("productRoundCooldownMinutes", 15.0, 60.0)?,
        "pauseResumeStableHours": set("pauseResumeStableHours", 1.0, 72.0)?,
        "repauseCooldownHours": set("repauseCooldownHours", 0.0, 24.0)?,
        "lastSoldFreshForDays": set("lastSoldFreshForDays", 1.0, 365.0)?,
        DAYS: days,
        "hardAskOutlierPriceRatio": set("hardAskOutlierPriceRatio", 2.0, 1_000.0)?,
        "spiralBreakerRounds": rounds,
        "spiralBreakerFreezeMinutes":
            later("spiralBreakerFreezeMinutes", 120.0, 60.0, 1_440.0)?,
    });
    if !fields.contains_key(DAYS)
        && let Some(read) = read.as_object_mut()
    {
        read.shift_remove(DAYS);
    }
    Ok(read)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A value is refused in words that the TypeScript's own text has, and one it takes is told whole.
    #[test]
    fn a_policy_is_refused_in_the_words_of_the_typescript() {
        let condition = "Condition order must contain distinct verbatim conditions.";
        let conditions = ["Near Mint", "Damaged"];
        let curve = |name: &str, value: Value| {
            let mut policy = json!({
                "conditionOrder": conditions, "decayHalfLifeDays": 7, "historyDays": 90, "salesLimit": 100,
                "hopelessHorizonDays": 365, "minimumObservationsPerCondition": 2, "percentiles": [5, 50],
                "siblingRatioReachLimit": 25, "zipfExponentBounds": { "minimum": 0.5, "maximum": 2 },
            });
            policy[name] = value;
            super::curve(&policy)
        };
        assert!(curve("freshForHours", 336.into()).is_ok());
        for (name, value, words) in [
            ("conditionOrder", json!(["Damaged"]), condition),
            ("conditionOrder", json!(["Damaged", "Damaged"]), condition),
            (
                "conditionOrder",
                json!(["Damaged", " Near Mint"]),
                condition,
            ),
            ("conditionOrder", json!(["Damaged", 1]), condition),
            (
                "percentiles",
                json!([5, 5]),
                "Percentiles must be strictly ascending integers between 1 and 99.",
            ),
            (
                "zipfExponentBounds",
                json!({ "minimum": 0.5, "maximum": 0.25 }),
                "Zipf maximum must be a number between 0.5 and 5.",
            ),
            (
                "zipfExponentBounds",
                json!({ "minimum": 0 }),
                "Zipf exponent bounds has missing or unknown fields.",
            ),
            (
                "freshForHours",
                Value::Null,
                "Freshness hours must be an integer between 1 and 336.",
            ),
            (
                "another",
                1.into(),
                "Demand-curve policy has missing or unknown fields.",
            ),
        ] {
            assert_eq!(curve(name, value), refuse(words), "{name}");
        }
        assert_eq!(
            signal(&json!({ "productsPerPass": 6 })),
            refuse("productsPerPass must be an integer from 1 through 5.")
        );
        assert_eq!(
            observation(&json!({})),
            refuse("Listings policy must be an object.")
        );
        assert!(
            matches!(economics(&json!({})), Err(Stop::Refused(words)) if words.starts_with(
                "Economics policy value must contain exactly: costBasisDiscountPerUnitAmount, "
            ))
        );
    }

    #[test]
    fn a_policy_from_before_the_days_of_shipping_stays_without_them() {
        let mut policy = json!({
            "productRoundCooldownMinutes": "30", "pauseResumeStableHours": 12, "repauseCooldownHours": 1,
            "lastSoldFreshForDays": 30, "hardAskOutlierPriceRatio": 10,
        });
        let read = engine(&policy).unwrap();
        assert_eq!(read.get("shippingBasketHistoryDays"), None);
        assert_eq!(read["productRoundCooldownMinutes"], 30.0);
        policy["shippingBasketHistoryDays"] = 14.into();
        assert_eq!(engine(&policy).unwrap()["shippingBasketHistoryDays"], 14.0);
    }
}
