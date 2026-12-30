//! The figures of the dashboard: `csat/read-model/analytics-query.ts`, with the metrics of
//! `csat/domain/csat-metric.ts` and the readiness of `csat/api/runtime.ts`.

use crate::{
    Binds, Row,
    dashboard::{Filters, SURVEY},
    queue, refused,
    times::{self, DAY, iso},
};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::time::{self, Parsed};
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::{Map, Value, json};
use std::{ops::Range, sync::LazyLock};

/// `csatAnalyticsMaximumRangeDays`
const LONGEST: i64 = 366;
/// `csatAnalyticsDefaultPageSize`, which is all a caller of the dashboard is told.
const BUCKETS: usize = 31;
/// `csatDefaultMinimumSampleSize`
const SAMPLE: usize = 20;
const STALE: i64 = 15 * 60 * 1_000;
const READINESS: &str = "\
SELECT updated_at::text AS updated_at FROM event_projection_checkpoints \
WHERE projector_name = 'customer-feedback-csat-analytics-projection'";

/// What can happen to an invitation, by the columns that say when.
const STEPS: [&str; 6] = [
    "eligible",
    "issued",
    "presented",
    "dismissed",
    "expired",
    "submitted",
];
const PRESENTED: usize = 2;
const SUBMITTED: usize = 5;

pub static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .expect("the collation of en-US is compiled in")
});

pub fn no_time(field: &str) -> Answer {
    let message = format!("Invalid CSAT {field} timestamp.");
    refused("timestamp-invalid", &message)
}

/// `sortedUnique`
pub fn sorted<'a>(values: Option<&Vec<&'a str>>) -> Vec<&'a str> {
    let mut sorted: Vec<&str> = Vec::new();
    for value in values.into_iter().flatten() {
        if !sorted.contains(value) {
            sorted.push(value);
        }
    }
    sorted.sort_by(|left, right| COLLATOR.compare(left, right));
    sorted
}

/// What figures are asked for: `normalizeQuery`.
#[derive(Debug)]
pub struct Asked<'a> {
    as_of: i64,
    trend: Range<i64>,
    is_weekly: bool,
    outcomes: Vec<&'a str>,
    roles: Vec<&'a str>,
}

impl<'a> Asked<'a> {
    pub fn new(
        query: &Query,
        filters: &Filters<'a>,
        (from, to): (Option<i64>, Option<i64>),
        now: &str,
    ) -> Result<Self, Answer> {
        let as_of = query.get("asOf").unwrap_or(now);
        let as_of = times::parse(as_of).ok_or_else(|| no_time("asOf"))?;
        let to = to.unwrap_or(as_of);
        let from = from.unwrap_or(to - 30 * DAY);
        let refusal = if from >= to {
            Some(("range-order", "CSAT trendFrom must be before trendTo."))
        } else if to > as_of {
            Some(("range-after-as-of", "CSAT trendTo cannot be after asOf."))
        } else if to - from > LONGEST * DAY {
            Some((
                "range-too-long",
                "CSAT analytics ranges cannot exceed 366 days.",
            ))
        } else if as_of - from > LONGEST * DAY {
            Some((
                "history-too-long",
                "CSAT analytics history cannot begin more than 366 days before asOf.",
            ))
        } else if filters.survey.is_some_and(|survey| survey != SURVEY) {
            Some((
                "survey-version-unregistered",
                "CSAT analytics require a registered CSAT-compatible survey version.",
            ))
        } else {
            None
        };
        if let Some((reason, message)) = refusal {
            return Err(refused(reason, message));
        }
        Ok(Self {
            as_of,
            trend: from..to,
            is_weekly: query.get("granularity") == Some("week"),
            outcomes: sorted(filters.outcomes.as_ref()),
            roles: sorted(filters.roles.as_ref()),
        })
    }

    pub async fn read(&self, db: &Pool) -> Result<Value, Failed> {
        let ready = rows::all(db, READINESS, &[]).await?;
        let ready = Readiness::of(ready.first(), self.as_of)?;
        Ok(self.told(&ready, &self.facts(db).await?))
    }

    /// Every invitation something happened to since the earliest moment that is told.
    async fn facts(&self, db: &Pool) -> Result<Vec<Fact>, Failed> {
        let earliest = self.trend.start.min(self.as_of - 30 * DAY);
        let (earliest, as_of) = (time::iso(earliest), time::iso(self.as_of));
        let (Some(earliest), Some(as_of)) = (&earliest, &as_of) else {
            return Err(rows::unread());
        };
        let mut binds = Binds::default();
        let [kind, version, question] = SURVEY.parts().map(|part| binds.add(Bind::Text(part)));
        let [earliest, as_of] = [earliest, as_of].map(|time| binds.add(Bind::Text(time)));
        let happened = STEPS.map(|step| {
            format!("({step}_at >= {earliest}::timestamptz AND {step}_at < {as_of}::timestamptz)")
        });
        let mut only = String::new();
        for (column, wanted) in [
            ("outcome_code", &self.outcomes),
            ("customer_role", &self.roles),
        ] {
            if !wanted.is_empty() {
                let wanted = binds.add(Bind::Texts(wanted));
                only += &format!(" AND {column} = ANY({wanted}::text[])");
            }
        }
        // The TypeScript counts with whole seconds.
        let times =
            STEPS.map(|step| format!("floor(extract(epoch FROM {step}_at))::float8 AS {step}"));
        let sql = format!(
            "SELECT {}, rating FROM customer_feedback_csat_analytics_facts \
             WHERE survey_kind = {kind} AND survey_version = {version} \
                 AND question_version = {question} AND ({}){only}",
            times.join(", "),
            happened.join(" OR "),
        );
        let facts = rows::all(db, &sql, &binds.0).await?;
        Ok(facts.iter().map(Fact::of).collect())
    }

    fn told(&self, ready: &Readiness, facts: &[Fact]) -> Value {
        let window = |name: &str, days: i64| {
            let from = self.as_of - days * DAY;
            let head = json!({ "window": name, "from": iso(from), "to": iso(self.as_of) });
            figures(head, facts, &(from..self.as_of), ready)
        };
        json!({
            "asOf": iso(self.as_of),
            "timezone": "UTC",
            "filters": {
                "surveyVersion": SURVEY.told(),
                "outcomeCodes": self.outcomes,
                "customerRoles": self.roles,
                "samplingCohorts": [],
            },
            "windows": {
                "trailing-7d": window("trailing-7d", 7),
                "trailing-30d": window("trailing-30d", 30),
            },
            "trend": self.trend(ready, facts),
            "health": health(ready, facts),
        })
    }

    /// The days or the weeks of the range, whose first and last may be cut short by it. A week begins
    /// on Monday.
    fn trend(&self, ready: &Readiness, facts: &[Fact]) -> Value {
        let (granularity, length) = if self.is_weekly {
            ("week", 7 * DAY)
        } else {
            ("day", DAY)
        };
        let mut day = self.trend.start.div_euclid(DAY);
        if self.is_weekly {
            // The first day of 1970 was a Thursday.
            day -= (day + 3).rem_euclid(7);
        }
        let mut start = day * DAY;
        let mut last = start;
        let mut items = Vec::new();
        while start < self.trend.end && items.len() < BUCKETS {
            last = start;
            let end = (start + length).min(self.trend.end);
            let head = json!({
                "bucketStart": iso(start),
                "bucketEnd": iso(end),
                "granularity": granularity,
            });
            let range = start.max(self.trend.start)..end;
            items.push(figures(head, facts, &range, ready));
            start += length;
        }
        let next = (start < self.trend.end).then(|| {
            queue::encoded(&json!({
                "version": 1,
                "bucketStart": iso(last),
                "granularity": granularity,
            }))
        });
        json!({
            "items": items,
            "nextCursor": next,
            "limit": BUCKETS,
            "granularity": granularity,
            "from": iso(self.trend.start),
            "to": iso(self.trend.end),
        })
    }
}

/// How far the figures have come: `readCsatProjectionReadiness`.
#[derive(Debug, Default)]
struct Readiness {
    /// Since when nothing was added to them, and for how long.
    last: Option<(String, i64)>,
}

impl Readiness {
    fn of(row: Option<&Row>, as_of: i64) -> Result<Self, Failed> {
        let Some(row) = row else {
            return Ok(Self::default());
        };
        let last = row.get("updated_at").and_then(Value::as_str);
        let last = last.ok_or_else(rows::unread)?;
        let Parsed::Ms(since) = time::parse(last) else {
            return Err(rows::unread());
        };
        Ok(Self {
            last: Some((last.to_owned(), (as_of - since).max(0))),
        })
    }

    fn is_stale(&self) -> bool {
        self.last.as_ref().is_some_and(|(_, lag)| *lag > STALE)
    }

    /// Whether a metric made of so many can be trusted.
    fn availability(&self, sample: usize) -> &'static str {
        match sample {
            _ if self.last.is_none() => "incomplete",
            _ if self.is_stale() => "stale",
            0 => "zero-denominator",
            SAMPLE.. => "available",
            _ => "insufficient-sample",
        }
    }
}

/// When each of the `STEPS` of one invitation was taken, and what it was rated.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct Fact {
    at: [Option<i64>; STEPS.len()],
    rating: Option<usize>,
}

impl Fact {
    fn of(row: &Row) -> Self {
        let number = |column: &str| row.get(column).and_then(Value::as_f64);
        Self {
            at: STEPS.map(|step| number(step).map(|seconds| seconds as i64 * 1_000)),
            rating: number("rating").map(|rating| rating as usize),
        }
    }

    /// How long after it was presented the survey was sent back. Less than nothing for one that was
    /// sent back before.
    fn answered_after(&self) -> Option<i64> {
        Some(self.at[SUBMITTED]? - self.at[PRESENTED]?)
    }
}

/// `metricSlice`, added to what says which part it is of.
fn figures(mut head: Value, facts: &[Fact], range: &Range<i64>, ready: &Readiness) -> Value {
    let within = |fact: &Fact, step: usize| fact.at[step].is_some_and(|at| range.contains(&at));
    let mut volume = [0_usize; STEPS.len()];
    let mut ratings = [0_usize; 5];
    let mut answered = 0_usize;
    for fact in facts {
        for (step, count) in volume.iter_mut().enumerate() {
            *count += usize::from(within(fact, step));
        }
        if within(fact, SUBMITTED) {
            let count = fact.rating.and_then(|rating| ratings.get_mut(rating - 1));
            count.into_iter().for_each(|count| *count += 1);
        }
        let in_time = fact.at[SUBMITTED].is_some_and(|at| at < range.end);
        let is_after = fact.answered_after().is_some_and(|after| after >= 0);
        answered += usize::from(within(fact, PRESENTED) && in_time && is_after);
    }
    let (submitted, satisfied) = (ratings.iter().sum(), ratings[3] + ratings[4]);
    let presented = volume[PRESENTED];
    let share = |part: usize, of: usize| (of > 0).then(|| part as f64 / of as f64);
    let named = |counts: &mut dyn Iterator<Item = (String, usize)>| {
        let counts = counts.map(|(name, count)| (name, count.into()));
        Value::Object(counts.collect::<Map<_, _>>())
    };
    let told = [
        ("csat", share(satisfied, submitted).into()),
        ("csatAvailability", ready.availability(submitted).into()),
        ("satisfiedCount", satisfied.into()),
        ("submittedCount", submitted.into()),
        ("responseRate", share(answered, presented).into()),
        (
            "responseRateAvailability",
            ready.availability(presented).into(),
        ),
        ("presentedCount", presented.into()),
        ("respondedPresentedCount", answered.into()),
        (
            "ratingDistribution",
            named(&mut (1..).map(|rating: u8| rating.to_string()).zip(ratings)),
        ),
        (
            "volume",
            named(&mut STEPS.map(str::to_owned).into_iter().zip(volume)),
        ),
    ];
    for (name, value) in told {
        head[name] = value;
    }
    head
}

/// `projectionHealth`
fn health(ready: &Readiness, facts: &[Fact]) -> Value {
    let submitted = facts.iter().filter(|fact| fact.at[SUBMITTED].is_some());
    let odd = submitted.filter(|fact| fact.answered_after().is_none_or(|after| after < 0));
    let after = facts.iter().filter_map(Fact::answered_after);
    let mut after: Vec<_> = after.filter(|after| *after >= 0).collect();
    after.sort_unstable();
    let share = |share: f64| {
        let nth = (after.len() as f64 * share).ceil() as usize;
        after.get(nth.wrapping_sub(1))
    };
    json!({
        "complete": ready.last.is_some(),
        "stale": ready.is_stale(),
        "lastProjectedAt": ready.last.as_ref().map(|(at, _)| at),
        "projectionLagMs": ready.last.as_ref().map(|(_, lag)| lag),
        "rejectedEventCount": 0,
        "denominatorAnomalyCount": odd.count(),
        "invitationToSubmissionLatency": {
            "sampleCount": after.len(),
            "medianMs": share(0.5),
            "p95Ms": share(0.95),
            "maximumMs": after.last(),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: i64 = 1_798_452_000_000; // 2026-12-28T10:00:00.000Z, a Monday

    fn asked(query: &str) -> Asked<'static> {
        let query: &'static Query = Box::leak(Box::new(Query::parse(Some(query))));
        let filters = Filters::read(query);
        let times = (
            filters.from.and_then(times::parse),
            filters.to.and_then(times::parse),
        );
        Asked::new(query, &filters, times, "2026-12-28T10:00:00.000Z").unwrap()
    }

    fn fact(presented: Option<i64>, submitted: Option<i64>, rating: Option<usize>) -> Fact {
        Fact {
            at: [Some(AT - DAY), None, presented, None, None, submitted],
            rating,
        }
    }

    fn ready(lag: i64) -> Readiness {
        let row = json!({ "updated_at": "2026-12-28 10:00:00+00" });
        Readiness::of(row.as_object(), AT + lag).unwrap()
    }

    #[test]
    fn a_metric_says_why_it_cannot_be_trusted() {
        for (readiness, sample, told) in [
            (Readiness::default(), 99, "incomplete"),
            (ready(STALE + 1), 99, "stale"),
            (ready(STALE), 0, "zero-denominator"),
            (ready(0), 19, "insufficient-sample"),
            (ready(-DAY), 20, "available"),
        ] {
            assert_eq!(readiness.availability(sample), told);
        }
        assert_eq!(ready(-DAY).last.unwrap().1, 0);
        let row = json!({ "updated_at": "infinity" });
        assert!(Readiness::of(row.as_object(), AT).is_err());
    }

    #[test]
    fn a_part_holds_its_first_moment_and_not_its_last() {
        let range = AT - 1_000..AT;
        let told = |fact| figures(json!({}), &[fact], &range, &ready(0));
        let first = told(fact(Some(range.start), Some(range.start), Some(4)));
        assert_eq!(first["csat"], 1.0);
        assert_eq!(first["responseRate"], 1.0);
        assert_eq!(first["ratingDistribution"]["4"], 1);
        assert_eq!(first["volume"]["presented"], 1);
        // Presented in it, and sent back at its end.
        let late = told(fact(Some(range.start), Some(range.end), Some(4)));
        assert_eq!(late["csat"], Value::Null);
        assert_eq!(late["responseRate"], 0.0);
        // Sent back before it was presented, and without a rating.
        let odd = told(fact(Some(range.start), Some(range.start - 1), None));
        assert_eq!(odd["respondedPresentedCount"], 0);
        let unrated = told(fact(None, Some(range.start), None));
        assert_eq!(unrated["submittedCount"], 0);
        assert_eq!(unrated["volume"]["submitted"], 1);
        assert_eq!(unrated["responseRate"], Value::Null);
    }

    #[test]
    fn a_trend_is_cut_to_its_range_and_to_its_first_page() {
        let day = asked("from=2026-12-01T12:00&to=2026-12-03T06:00").trend(&ready(0), &[]);
        let spans = |trend: &Value| -> Vec<[String; 2]> {
            let items = trend["items"].as_array().unwrap().iter();
            let text = |value: &Value| value.as_str().unwrap()[..16].to_owned();
            let span = |item: &Value| [text(&item["bucketStart"]), text(&item["bucketEnd"])];
            items.map(span).collect()
        };
        assert_eq!(
            spans(&day),
            [
                ["2026-12-01T00:00", "2026-12-02T00:00"],
                ["2026-12-02T00:00", "2026-12-03T00:00"],
                ["2026-12-03T00:00", "2026-12-03T06:00"],
            ]
        );
        assert_eq!(day["nextCursor"], Value::Null);
        let week = asked("granularity=week&from=2026-12-13&to=2026-12-15").trend(&ready(0), &[]);
        assert_eq!(
            spans(&week),
            [
                ["2026-12-07T00:00", "2026-12-14T00:00"],
                ["2026-12-14T00:00", "2026-12-15T00:00"],
            ]
        );
        let usual = asked("").trend(&ready(0), &[]);
        assert_eq!(spans(&usual).len(), BUCKETS);
        let whole = asked("from=2026-11-01&to=2026-12-02").trend(&ready(0), &[]);
        assert_eq!(
            (spans(&whole).len(), &whole["nextCursor"]),
            (31, &Value::Null)
        );
        let more = asked("from=2026-11-01&to=2026-12-03").trend(&ready(0), &[]);
        let next = queue::decoded(more["nextCursor"].as_str().unwrap()).unwrap();
        assert_eq!(next["bucketStart"], "2026-12-01T00:00:00.000Z");
        // What happened before the range is not in its first day.
        let late = asked("from=2026-12-27T12:00&to=2026-12-28");
        let trend = late.trend(&ready(0), &[fact(Some(AT - 23 * 3_600_000), None, None)]);
        assert_eq!(trend["items"][0]["volume"]["presented"], 0);
    }

    #[test]
    fn how_long_an_answer_took_is_told_by_rank() {
        let after = |seconds: i64| fact(Some(AT), Some(AT + seconds * 1_000), Some(5));
        let facts: Vec<_> = [40, 10, 30, 20, 0]
            .map(after)
            .into_iter()
            .chain([
                after(-1),
                fact(None, Some(AT), None),
                fact(Some(AT), None, None),
            ])
            .collect();
        let told = health(&ready(0), &facts);
        assert_eq!(told["denominatorAnomalyCount"], 2);
        let latency = json!({
            "sampleCount": 5, "medianMs": 20_000, "p95Ms": 40_000, "maximumMs": 40_000,
        });
        assert_eq!(told["invitationToSubmissionLatency"], latency);
        let none = &health(&Readiness::default(), &[])["invitationToSubmissionLatency"];
        assert_eq!(none["medianMs"], Value::Null);
        assert_eq!(none["maximumMs"], Value::Null);
    }

    #[test]
    fn a_filter_is_told_once_and_in_the_order_of_its_language() {
        let asked = asked("outcomeCodes=b,B,\u{e4},a,b,z&customerRoles=seller,buyer");
        assert_eq!(asked.outcomes, ["a", "\u{e4}", "b", "B", "z"]);
        assert_eq!(asked.roles, ["buyer", "seller"]);
    }
}
