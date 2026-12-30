//! The one read of the satisfaction dashboard: `csat/api/admin-http.ts`.

use crate::{
    analytics::{self, COLLATOR},
    queue, times,
};
use chase_sets_api_mounts::{Answer, Failed, Page, Query, coerce};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The identity of the one survey there is: `transactionalCsatV1.id`.
pub const SURVEY: Survey<'static> = Survey("csat.v1");

/// A survey by its version. Its kind and its question are always those of the one there is.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Survey<'a>(pub &'a str);

impl<'a> Survey<'a> {
    /// As columns hold it: the kind, the version and the question's version.
    pub const fn parts(self) -> [&'a str; 3] {
        ["transactional-csat", self.0, "csat.q.v1"]
    }

    pub fn told(self) -> Value {
        let [kind, version, question] = self.parts();
        json!({ "surveyKind": kind, "surveyVersion": version, "questionVersion": question })
    }
}

/// `listParam`. None when nothing is left of it.
fn listed<'a>(query: &'a Query, name: &str) -> Option<Vec<&'a str>> {
    let items = query.get(name)?.split(',').map(js::trim);
    let items: Vec<_> = items.filter(|item| !item.is_empty()).collect();
    (!items.is_empty()).then_some(items)
}

/// What a caller filters by: `filtersFromQuery`.
pub struct Filters<'a> {
    pub from: Option<&'a str>,
    pub to: Option<&'a str>,
    pub survey: Option<Survey<'a>>,
    pub outcomes: Option<Vec<&'a str>>,
    pub roles: Option<Vec<&'a str>>,
    pub states: Option<Vec<&'a str>>,
    pub ratings: Option<Vec<f64>>,
    pub consent: Option<&'a str>,
}

impl<'a> Filters<'a> {
    pub fn read(query: &'a Query) -> Self {
        let given = |name| query.get(name).filter(|value| !value.is_empty());
        let ratings = listed(query, "ratings").map(|ratings| {
            let ratings = ratings.into_iter().map(coerce::number_of);
            ratings.filter(|value| (1.0..=5.0).contains(value))
        });
        Self {
            from: given("from"),
            to: given("to"),
            survey: given("surveyVersion").map(Survey),
            outcomes: listed(query, "outcomeCodes"),
            roles: listed(query, "customerRoles"),
            states: listed(query, "states"),
            ratings: ratings.map(Iterator::collect),
            consent: query.get("followUpConsent"),
        }
    }

    /// `normalizeFilters`: each value of a list once, in order.
    pub fn normalized(self) -> Self {
        let sorted =
            |values: Option<Vec<&'a str>>| values.map(|values| analytics::sorted(Some(&values)));
        let ratings = self.ratings.map(|mut ratings| {
            let text = |rating: &f64| js::stringify(&Value::from(*rating));
            ratings.sort_by(|left, right| COLLATOR.compare(&text(left), &text(right)));
            ratings.dedup();
            ratings
        });
        Self {
            outcomes: sorted(self.outcomes),
            roles: sorted(self.roles),
            states: sorted(self.states),
            ratings,
            ..self
        }
    }

    /// Refuses a rating that is between two.
    pub fn check_ratings(&self) -> Result<(), Answer> {
        let mut ratings = self.ratings.iter().flatten();
        if ratings.all(|rating| rating.fract() == 0.0) {
            return Ok(());
        }
        Err(Answer::error(
            StatusCode::BAD_REQUEST,
            "invalid_query",
            "The ratings must be whole numbers.",
        ))
    }

    /// As the caller gave them, without those that were not.
    pub fn told(&self) -> Value {
        let given = [
            ("from", self.from.map(Value::from)),
            ("to", self.to.map(Value::from)),
            ("surveyVersion", self.survey.map(Survey::told)),
            ("outcomeCodes", self.outcomes.clone().map(Value::from)),
            ("customerRoles", self.roles.clone().map(Value::from)),
            ("states", self.states.clone().map(Value::from)),
            ("ratings", self.ratings.clone().map(Value::from)),
            ("followUpConsent", self.consent.map(Value::from)),
        ];
        let given = given
            .into_iter()
            .filter_map(|(name, value)| Some((name.to_owned(), value?)));
        Value::Object(given.collect::<Map<_, _>>())
    }
}

/// `GET /`
pub async fn read(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let at = now();
    let filters = Filters::read(query);
    let (figures, page) = match asked(query, &filters, &at) {
        Ok(asked) => asked,
        Err(refusal) => return Ok(refusal),
    };
    Ok(Answer::ok(json!({
        "analytics": figures.read(db).await?,
        "queue": page.read(db).await?,
        "filters": filters.told(),
    })))
}

/// Both parts of the dashboard, or why there is none. The queue's reasons come before those of the
/// figures, and what the TypeScript cannot use at all comes last.
fn asked<'a>(
    query: &'a Query,
    filters: &'a Filters<'a>,
    at: &str,
) -> Result<(analytics::Asked<'a>, queue::Asked<'a>), Answer> {
    let after = queue::Cursor::asked(query)?;
    let time = |text: Option<&str>, field: &str| {
        let read = |text| times::parse(text).ok_or_else(|| analytics::no_time(field));
        text.map(read).transpose()
    };
    let (from, to) = (time(filters.from, "from")?, time(filters.to, "to")?);
    let figures = analytics::Asked::new(query, filters, (from, to), at)?;
    let limit = Page::limit(query, 50.0, 100.0)?;
    filters.check_ratings()?;
    let page = queue::Asked {
        filters,
        from,
        to,
        after,
        is_back: query.get("direction") == Some("previous"),
        limit,
    };
    Ok((figures, page))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-28T10:00:00.000Z";

    fn refusal(query: &str) -> Option<String> {
        let query = Query::parse(Some(query));
        let filters = Filters::read(&query);
        let answer = asked(&query, &filters, AT).err()?;
        assert_eq!(answer.status, StatusCode::BAD_REQUEST);
        let error = &answer.body["error"];
        let reason = error["reason"].as_str().or(error["code"].as_str());
        reason.map(str::to_owned)
    }

    #[test]
    fn the_filters_are_told_as_they_were_given() {
        for (query, told) in [
            ("", json!({})),
            (
                "from=&to=&surveyVersion=&outcomeCodes=&ratings=,%20,",
                json!({}),
            ),
            (
                "from=2026-12-01&to=x&surveyVersion=v9&followUpConsent=",
                json!({
                    "from": "2026-12-01",
                    "to": "x",
                    "surveyVersion": {
                        "surveyKind": "transactional-csat",
                        "surveyVersion": "v9",
                        "questionVersion": "csat.q.v1",
                    },
                    "followUpConsent": "",
                }),
            ),
            (
                "outcomeCodes=b,%20a%20,,b&customerRoles=buyer&states=issued&ratings=5,0x2,4.5,9,x",
                json!({
                    "outcomeCodes": ["b", "a", "b"],
                    "customerRoles": ["buyer"],
                    "states": ["issued"],
                    "ratings": [5.0, 2.0, 4.5],
                }),
            ),
            ("ratings=9", json!({ "ratings": [] })),
        ] {
            let query = Query::parse(Some(query));
            assert_eq!(Filters::read(&query).told(), told, "{query:?}");
        }
    }

    #[test]
    fn a_query_is_refused_for_its_first_fault() {
        for (query, reason) in [
            ("", None),
            ("asOf=2026-12-28&from=2026-12-01&to=2026-12-28", None),
            ("cursor=&direction=x&granularity=month", None),
            ("cursor=x&from=x&to=x&asOf=x", Some("cursor-invalid")),
            ("from=x&to=x&asOf=x", Some("timestamp-invalid")),
            ("asOf=", Some("timestamp-invalid")),
            (
                "asOf=x&surveyVersion=v9&limit=ten",
                Some("timestamp-invalid"),
            ),
            ("from=2026-12-02&to=2026-12-02", Some("range-order")),
            ("asOf=2026-12-01&to=2026-12-02", Some("range-after-as-of")),
            ("from=2025-12-26", Some("range-too-long")),
            ("asOf=2026-12-28&from=2025-12-27", None),
            (
                "asOf=2026-12-28&from=2025-12-26&to=2026-01-01",
                Some("history-too-long"),
            ),
            (
                "surveyVersion=v9&limit=ten",
                Some("survey-version-unregistered"),
            ),
            ("limit=ten", Some("invalid_query")),
            ("limit=1.5", Some("invalid_query")),
            ("ratings=4.5", Some("invalid_query")),
            ("ratings=9.5", None),
        ] {
            assert_eq!(refusal(query).as_deref(), reason, "{query}");
        }
    }
}
