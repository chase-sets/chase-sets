//! `gradeLedgerScope` with `buildForecastCohort` and `gradeForecast`: what a
//! goal version's forecasts scored over the listings it priced.
use chase_sets_pricing_js_math::pow;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub(crate) const DAY_MS: i64 = 86_400_000;
pub(crate) const STREAM: &str = "pricing.forecast-grade-";

/// The dials of `ForecastLedgerPolicyValue` grading reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Rules {
    pub horizons_days: Vec<i64>,
    pub grace_days: i64,
}

impl Rules {
    /// `decodeForecastLedgerPolicyValue`: None where it throws.
    pub(crate) fn decode(value: &Value) -> Option<Self> {
        const MOST_DAYS: i64 = 90;
        let launch = json!({
            "horizonsDays": [14, 21, 28],
            "graceDays": 2,
            "adoptedForecastKind": "curve",
            "adoptionHorizonDays": 21,
            "gradeDisclosureMinimumCount": 30,
        });
        let mut dials = launch.as_object()?.clone();
        for (key, dial) in value.as_object()? {
            *dials.get_mut(key)? = dial.clone();
        }
        let whole = |dial: &Value, least: i64, most: i64| {
            let dial = dial.as_f64()?;
            (least..=most).find(|whole| *whole as f64 == dial)
        };
        let horizons_days = dials["horizonsDays"].as_array()?.iter();
        let horizons_days = horizons_days
            .map(|days| whole(days, 1, MOST_DAYS))
            .collect::<Option<Vec<_>>>()?;
        let shortest = *horizons_days.first()?;
        if !horizons_days.windows(2).all(|pair| pair[0] < pair[1]) {
            return None;
        }
        let grace_days = whole(&dials["graceDays"], 0, shortest - 1)?;
        let mut kind = dials["adoptedForecastKind"].as_str()?.bytes();
        let named = kind.next()?.is_ascii_lowercase()
            && kind.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        let adoption = whole(&dials["adoptionHorizonDays"], 1, MOST_DAYS)?;
        let disclosed = dials["gradeDisclosureMinimumCount"].as_f64()?;
        let counted =
            disclosed.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&disclosed);
        (named && counted && horizons_days.contains(&adoption)).then_some(Self {
            horizons_days,
            grace_days,
        })
    }

    /// `gradingRulesVersion`.
    pub(crate) fn version(&self) -> String {
        let horizons = self.horizons_days.iter().map(i64::to_string);
        let horizons: Vec<String> = horizons.collect();
        format!(
            "grading-v1;grace={};horizons={}",
            self.grace_days,
            horizons.join(",")
        )
    }

    /// How far before the cohorts close the longest one reads.
    pub(crate) fn window_ms(&self) -> i64 {
        2 * self.horizons_days.last().copied().unwrap_or_default() * DAY_MS
    }
}

/// A recorded forecast.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Forecast {
    pub kind: String,
    pub model: String,
    /// Zero when none was recorded, which joins no cohort.
    pub days: f64,
}

/// One ledger entry. They come ordered by listing, then time.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Entry {
    pub listing: String,
    pub priced_at: i64,
    /// None when the evaluation predates quantity tracing.
    pub quantity: Option<i32>,
    pub forecasts: Vec<Forecast>,
}

/// The ledger's forecasts of one entry. None for one without a model or with
/// days that are no number, which no writer records.
pub(crate) fn forecasts(stored: &Value) -> Option<Vec<Forecast>> {
    let read = |(kind, forecast): (&String, &Value)| {
        Some(Forecast {
            kind: kind.clone(),
            model: forecast.get("model")?.as_str()?.to_owned(),
            days: match forecast.get("medianSellDays") {
                None | Some(Value::Null) => 0.0,
                Some(days) => days.as_f64()?,
            },
        })
    };
    stored.as_object()?.iter().map(read).collect()
}

/// What happened after pricing.
#[derive(Debug, Default)]
pub(crate) struct Outcomes {
    pub sales: HashMap<String, Vec<i64>>,
    pub in_stock: HashSet<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Member {
    pub listing: String,
    pub sold: bool,
    pub days: f64,
}

/// `buildForecastCohort` for one forecast, which `days` reads from an entry.
pub(crate) fn cohort(
    window: &[&Entry],
    days: impl Fn(&Entry) -> Option<f64>,
    outcomes: &Outcomes,
    horizon_days: i64,
    grace_days: i64,
) -> Vec<Member> {
    let known: Vec<&Entry> = window
        .iter()
        .copied()
        .filter(|entry| entry.quantity.is_some())
        .collect();
    let Some(end) = known.iter().map(|entry| entry.priced_at).max() else {
        return Vec::new();
    };
    let horizon = horizon_days * DAY_MS;
    let stays = horizon - grace_days * DAY_MS;
    let joined = known.chunk_by(|a, b| a.listing == b.listing);
    joined
        .filter_map(|history| {
            let (start, days) = history.iter().find_map(|entry| {
                let days = days(entry).filter(|days| *days > 0.0)?;
                (entry.quantity > Some(0)).then_some((entry.priced_at, days))
            })?;
            if end - start < horizon {
                return None;
            }
            let listing = &history[0].listing;
            let sales = outcomes.sales.get(listing).into_iter().flatten();
            let sold = sales
                .into_iter()
                .any(|sold_at| *sold_at > start && sold_at - start <= horizon);
            let left_early = history.last()?.priced_at - start < stays;
            // It left for another reason than a sale.
            if !sold && left_early && outcomes.in_stock.contains(listing) {
                return None;
            }
            Some(Member {
                listing: listing.clone(),
                sold: sold || left_early,
                days,
            })
        })
        .collect()
}

/// `gradeForecast`: None for an empty cohort.
pub(crate) fn grade(members: &[Member], horizon_days: i64) -> Option<Value> {
    if members.is_empty() {
        return None;
    }
    let probability = |member: &Member| 1.0 - pow(0.5, horizon_days as f64 / member.days);
    let outcome = |member: &Member| if member.sold { 1.0 } else { 0.0 };
    let square = |x: f64| x * x;
    let mut sorted: Vec<&Member> = members.iter().collect();
    sorted.sort_by(|a, b| a.days.total_cmp(&b.days));
    let count = sorted.len();
    let deciles: Vec<Value> = (0..10)
        .map(|decile| &sorted[decile * count / 10..(decile + 1) * count / 10])
        .filter(|slice| !slice.is_empty())
        .map(|slice| {
            json!({
                "count": slice.len(),
                "medianDays": slice[slice.len() / 2].days,
                "soldShare": share(slice.iter().map(|member| outcome(member))),
                "expectedShare": share(slice.iter().map(|member| probability(member))),
            })
        })
        .collect();
    let sold_share = share(members.iter().map(outcome));
    Some(json!({
        "count": count,
        "soldShare": sold_share,
        "expectedShare": share(members.iter().map(probability)),
        "brier": share(members.iter().map(|m| square(probability(m) - outcome(m)))),
        "baseRateBrier": share(members.iter().map(|m| square(sold_share - outcome(m)))),
        "deciles": deciles,
    }))
}

/// The mean, summed in order from zero.
fn share(values: impl ExactSizeIterator<Item = f64>) -> f64 {
    let count = values.len() as f64;
    values.fold(0.0, |sum, value| sum + value) / count
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Graded {
    pub kind: String,
    pub model: String,
    pub horizon_days: i64,
    pub grade: Value,
}

/// `gradeLedgerScope`.
pub(crate) fn grade_scope(
    entries: &[Entry],
    outcomes: &Outcomes,
    rules: &Rules,
    closed_at: i64,
) -> Vec<Graded> {
    let mut graded = Vec::new();
    for &horizon_days in &rules.horizons_days {
        let opens = closed_at - 2 * horizon_days * DAY_MS;
        let window: Vec<&Entry> = entries
            .iter()
            .filter(|entry| (opens..closed_at).contains(&entry.priced_at))
            .collect();
        let recorded: HashSet<(&str, &str)> = window
            .iter()
            .flat_map(|entry| &entry.forecasts)
            .map(|forecast| (forecast.kind.as_str(), forecast.model.as_str()))
            .collect();
        let mut recorded: Vec<(Vec<u16>, &str, &str)> = recorded
            .into_iter()
            .map(|(kind, model)| {
                let key = js::stringify(&json!([kind, model]));
                (key.encode_utf16().collect(), kind, model)
            })
            .collect();
        recorded.sort();
        for (_, kind, model) in recorded {
            let days = |entry: &Entry| {
                let forecasts = entry.forecasts.iter();
                let mut named = forecasts.filter(|f| f.kind == kind && f.model == model);
                named.next().map(|forecast| forecast.days)
            };
            let members = cohort(&window, days, outcomes, horizon_days, rules.grace_days);
            if let Some(grade) = grade(&members, horizon_days) {
                graded.push(Graded {
                    kind: kind.to_owned(),
                    model: model.to_owned(),
                    horizon_days,
                    grade,
                });
            }
        }
    }
    graded
}

/// What a scope's facts share: the members of its payloads and stream names.
pub(crate) struct Facts<'a> {
    pub goal_id: &'a str,
    pub goal_version: i32,
    pub role: &'a str,
    pub closed_on: &'a str,
    pub rules_version: &'a str,
    pub input_version: &'a str,
    pub graded_at: &'a str,
}

impl Facts<'_> {
    /// The stream of one grade: what tells it from another, hashed.
    pub(crate) fn stream(&self, graded: &Graded) -> String {
        let identity = js::stringify(&json!([
            self.goal_id,
            self.goal_version,
            self.role,
            graded.kind,
            graded.model,
            graded.horizon_days,
            self.closed_on,
            self.rules_version,
            self.input_version,
        ]));
        let hash: String = Sha256::digest(identity)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        format!("{STREAM}{hash}")
    }

    pub(crate) fn payload(&self, graded: &Graded) -> Value {
        let mut payload = Map::new();
        for (name, value) in [
            ("schemaVersion", json!(1)),
            ("goalId", json!(self.goal_id)),
            ("goalVersion", json!(self.goal_version)),
            ("role", json!(self.role)),
            ("forecastKind", json!(graded.kind)),
            ("model", json!(graded.model)),
            ("horizonDays", json!(graded.horizon_days)),
            ("grade", graded.grade.clone()),
            ("closedOn", json!(self.closed_on)),
            ("rulesVersion", json!(self.rules_version)),
            ("inputVersion", json!(self.input_version)),
            ("gradedAt", json!(self.graded_at)),
        ] {
            payload.insert(name.to_owned(), value);
        }
        Value::Object(payload)
    }
}
