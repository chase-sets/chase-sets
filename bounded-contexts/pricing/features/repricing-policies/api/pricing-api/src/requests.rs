//! What a seller asks to become of their recommendations, and one that is recorded for them: the changes
//! of `recommendations/api/route.ts`. The first three only add a job. Its worker is what sends a price.

use crate::{
    instant,
    jobs::{Job, Queue, uuid},
    maker::Maker,
    recommendations,
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_event_store::{
    DbError, NewEvent, Param, Pool, Session, StoreError, Stored, Type, now, read_stream,
};
use chase_sets_projection_runner::{event_store::PAYLOAD_LIMIT, js};
use http::StatusCode;
use serde_json::{Value, json};

/// As many as one page of the list can hold.
pub const MOST: usize = 250;
pub const TOO_MANY: &str = "Choose up to 250 recommendations at a time.";
pub const UNAPPROVED: &str = "Reload the page, check the prices, then apply again.";
pub const NONE: &str = "Recommendation job requires at least one recommendation.";
pub const QUEUED: &str = "Recommendation job queued.";
pub const UNKNOWN: &str = "Cannot publish recommendation before recording a market price snapshot.";
pub const NO_TIME: &str = "Recommendation publish time must be an ISO timestamp.";
pub const UNTOLD: &str = "Recommendation command did not produce a publishable snapshot.";
/// What the event store says when another writer was first.
const OVERTAKEN: &str = "Expected stream version does not match current version.";
/// What JavaScript says of a value that cannot become a text.
const NO_TEXT: &str = "Cannot convert object to primitive value";

const PUBLISHED: &str = "pricing.recommendation.published";

const QUEUE: Queue = Queue {
    jobs: "pricing_recommendation_jobs",
    events: "pricing_recommendation_job_events",
};

/// Each one of a request to dismiss several is a piece of work of its own.
const UNITS: &str = "INSERT INTO pricing_recommendation_work_units \
        (job_id, unit_id, unit_kind, state, payload, created_at, updated_at) \
    SELECT $1, unit_id, 'dismiss', 'queued', jsonb_build_object('recommendationId', unit_id), now(), now() \
    FROM unnest($2::text[]) AS unit (unit_id) ON CONFLICT (job_id, unit_id) DO NOTHING";

fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

/// What the caller is told of a text that no column can hold.
fn untaken(error: DbError) -> Result<Answer, Failed> {
    match &error {
        DbError::Refused(code) if code == "22021" => {
            Ok(refused("invalid byte sequence for encoding \"UTF8\": 0x00"))
        }
        DbError::Refused(code) if code == "22P05" => {
            Ok(refused("unsupported Unicode escape sequence"))
        }
        _ => Err(error.into()),
    }
}

fn no_text() -> Failed {
    Failed("a value of a request cannot become a text".into())
}

/// The members of a request. One that cannot be read asks for nothing.
async fn read(body: Body) -> Result<Result<Value, Answer>, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or_else(|| json!({})),
        Err(refused) => return Ok(Err(refused)),
    };
    if body.is_null() {
        return Err(Failed("a request has no members to read".into()));
    }
    Ok(Ok(body))
}

fn list<'a>(body: &'a Value, name: &str) -> &'a [Value] {
    let list = body.get(name).and_then(Value::as_array);
    list.map_or(&[], Vec::as_slice)
}

/// The recommendations a request names, each once.
fn named(body: &Value) -> Result<Vec<String>, Failed> {
    let mut ids = Vec::new();
    for id in list(body, "recommendationIds") {
        let id = coerce::string(id).ok_or_else(no_text)?;
        let id = js::trim(&id);
        if !id.is_empty() && !ids.iter().any(|known| known == id) {
            ids.push(id.to_owned());
        }
    }
    Ok(ids)
}

/// `parseAmount`
fn amount(value: Option<&Value>) -> Result<Option<String>, Failed> {
    let text = coerce::text(value).ok_or_else(no_text)?;
    let amount = js::trim(&text);
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let is_one = match amount.split_once('.') {
        Some((whole, part)) => digits(whole) && digits(part),
        None => digits(amount),
    };
    Ok(is_one.then(|| amount.to_owned()))
}

/// The prices the seller was shown, or none where one of the recommendations has no price:
/// `parseApprovedPrices`.
fn approved(body: &Value, ids: &[String]) -> Result<Option<Vec<Value>>, Failed> {
    let mut prices = Vec::new();
    for given in list(body, "approvedPrices") {
        let text = |name| coerce::text(given.get(name)).ok_or_else(no_text);
        let (id, currency) = (text("recommendationId")?, text("priceCurrencyCode")?);
        let (id, currency) = (js::trim(&id), js::trim(&currency));
        let price = amount(given.get("priceAmount"))?;
        let current = amount(given.get("currentPriceAmount"))?;
        // Null says that no listing was shown. Leaving the field out says nothing.
        let says_current =
            current.is_some() || given.get("currentPriceAmount") == Some(&Value::Null);
        if let Some(price) = price.filter(|_| says_current && !currency.is_empty()) {
            prices.push(json!({
                "recommendationId": id,
                "priceAmount": price,
                "priceCurrencyCode": currency,
                "currentPriceAmount": current,
            }));
        }
    }
    let is_of = |price: &Value, id: &String| price["recommendationId"] == id.as_str();
    let has_all = ids
        .iter()
        .all(|id| prices.iter().any(|price| is_of(price, id)));
    prices.retain(|price| ids.iter().any(|id| is_of(price, id)));
    Ok(has_all.then_some(prices))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Action {
    Refresh,
    Apply,
    Dismiss,
}

impl Action {
    fn name(self) -> &'static str {
        match self {
            Self::Refresh => "refresh",
            Self::Apply => "apply",
            Self::Dismiss => "dismiss",
        }
    }

    /// A worker that knew only `apply` would not look at the approved prices, so they have a queue of
    /// their own.
    fn kind(self) -> &'static str {
        match self {
            Self::Apply => "apply-approved",
            other => other.name(),
        }
    }
}

/// `POST /account/recommendations/refresh`
pub async fn refresh(db: &Pool, maker: &Maker) -> Result<Answer, Failed> {
    add(db, maker, Action::Refresh, &[], None).await
}

/// `POST /account/recommendations/apply`
pub async fn apply(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let body = match read(body).await? {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    if ["recommendationIds", "approvedPrices"].map(|name| list(&body, name).len() > MOST)
        != [false; 2]
    {
        return Ok(refused(TOO_MANY));
    }
    let ids = named(&body)?;
    match approved(&body, &ids)? {
        Some(prices) => add(db, maker, Action::Apply, &ids, Some(prices)).await,
        None => Ok(refused(UNAPPROVED)),
    }
}

/// `POST /account/recommendations/dismiss`
pub async fn dismiss(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let body = match read(body).await? {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    if list(&body, "recommendationIds").len() > MOST {
        return Ok(refused(TOO_MANY));
    }
    // Only what is asked to be applied is read before the errors of a request are told.
    let Ok(ids) = named(&body) else {
        return Ok(refused(NO_TEXT));
    };
    add(db, maker, Action::Dismiss, &ids, None).await
}

/// `enqueueRecommendationJob`
async fn add(
    db: &Pool,
    maker: &Maker,
    action: Action,
    ids: &[String],
    prices: Option<Vec<Value>>,
) -> Result<Answer, Failed> {
    if action != Action::Refresh && ids.is_empty() {
        return Ok(refused(NONE));
    }
    let mut payload = json!({
        "action": action.name(),
        "accountId": maker.account(),
        "recommendationIds": ids,
    });
    if let Some(prices) = prices {
        payload["approvedPrices"] = prices.into();
    }
    let progress =
        json!({ "phase": "queued", "completed": 0, "total": ids.len(), "message": QUEUED });
    let job = Job {
        id: &format!("job_{}", uuid()),
        kind: action.kind(),
        shown: action.name(),
        payload: &payload,
        progress: &progress,
        context: &maker.json(),
    };
    let units = (action == Action::Dismiss).then_some(ids);
    match queue(&mut db.session().await?, job, units).await {
        Ok(job) => Ok(Answer::new(StatusCode::ACCEPTED, job)),
        Err(error) => untaken(error),
    }
}

/// Adds a job with its pieces of work, or nothing.
async fn queue(
    session: &mut Session,
    job: Job<'_>,
    units: Option<&[String]>,
) -> Result<Value, DbError> {
    session.begin().await?;
    let id = job.id;
    let told = QUEUE.add(session, job).await?;
    if let Some(units) = units {
        let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&units, Type::TEXT_ARRAY)];
        session.execute(UNITS, &of).await?;
    }
    session.commit().await?;
    Ok(told)
}

/// A recommendation as its stream has it, as far as one that is published tells it:
/// `evolvePricingRecommendation`.
#[derive(Debug, PartialEq)]
struct Recommendation(Value);

impl Default for Recommendation {
    fn default() -> Self {
        Self(json!({
            "recommendationId": null,
            "accountId": null,
            "status": null,
            "recommendedListAmount": null,
            "recommendationReason": null,
            "publishedAt": null,
        }))
    }
}

impl Recommendation {
    fn follow(&mut self, kind: &str, data: &Value) {
        let of_whom = [
            ("recommendationId", "recommendationId"),
            ("accountId", "sellerAccountId"),
        ];
        let of_what = [
            ("recommendedListAmount", "recommendedListAmount"),
            ("recommendationReason", "reason"),
        ];
        let (said, at): (Vec<_>, _) = match kind {
            "pricing.market-price-snapshot.recorded" => (of_whom.into(), None),
            PUBLISHED => (of_what.into(), Some("publishedAt")),
            "pricing.recommendation.proposed" => {
                self.0["status"] = "proposed".into();
                ([of_whom, of_what].concat(), Some("observedAt"))
            }
            "pricing.recommendation.applied" => {
                self.0["status"] = "applied".into();
                (Vec::new(), Some("appliedAt"))
            }
            "pricing.recommendation.failed" => {
                self.0["status"] = "failed".into();
                (Vec::new(), Some("failedAt"))
            }
            "pricing.recommendation.dismissed" => {
                self.0["status"] = "dismissed".into();
                (Vec::new(), Some("dismissedAt"))
            }
            _ => return,
        };
        for (name, from) in said.into_iter().chain(at.map(|at| ("publishedAt", at))) {
            self.0[name] = data[from].clone();
        }
    }

    fn has(&self, name: &str) -> bool {
        self.0[name].as_str().is_some_and(|text| !text.is_empty())
    }
}

/// Whether the server would not take a value, and not the statement or the caller.
fn is_of_a_value(error: &StoreError) -> bool {
    matches!(error, StoreError::Db(DbError::Refused(code)) if code.starts_with("22"))
}

/// `POST /account/recommendations/{id}/publish`
pub async fn publish(db: &Pool, maker: &Maker, id: &str, body: Body) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let body = body.ok_or_else(|| Failed("a body that is not JSON".into()))?;
    if body.is_null() {
        let told = "Cannot read properties of null (reading 'recommendedListAmount')";
        return Ok(refused(told));
    }
    let amount = body.get("recommendedListAmount");
    let amount = amount.map_or(Some(f64::NAN), coerce::number);
    let Some((amount, reason)) = amount.zip(coerce::text(body.get("reason"))) else {
        return Ok(refused(NO_TEXT));
    };
    let at = body.get("publishedAt").and_then(Value::as_str);
    let at = at.map_or_else(now, str::to_owned);

    let mut session = db.session().await?;
    match recommendations::is_of(&mut session, maker.account(), id).await {
        Ok(true) => {}
        Ok(false) => return Ok(refused(recommendations::NOT_FOUND)),
        Err(error) => return untaken(error),
    }
    let stream = format!("pricing.recommendation-{id}");
    let history: Vec<Stored> = read_stream(&mut session, &stream, usize::MAX).await?;
    let mut held = Recommendation::default();
    for event in &history {
        held.follow(&event.kind, &event.payload);
    }
    if !held.has("recommendationId") {
        return Ok(refused(UNKNOWN));
    }
    if !instant::is_iso(&at) {
        return Ok(refused(NO_TIME));
    }
    // What is no number is stored as none.
    let amount = serde_json::from_str(&js::stringify(&json!(amount))).unwrap_or_default();
    let amount: Value = amount;
    let event = NewEvent {
        kind: PUBLISHED,
        payload: json!({
            "recommendationId": held.0["recommendationId"],
            "recommendedListAmount": amount,
            "reason": reason,
            "publishedAt": at,
        }),
        metadata: Value::Null,
    };
    held.follow(event.kind, &event.payload);
    let version = history.len() as i64;
    let bytes = js::stringify(&event.payload).len();
    match maker.append(&mut session, &stream, version, &[event]).await {
        Ok(()) => {}
        Err(StoreError::Conflict) => return Ok(refused(OVERTAKEN)),
        Err(StoreError::PayloadTooLarge) => {
            return Ok(refused(&format!(
                "Event payload is {bytes} bytes, which exceeds the {PAYLOAD_LIMIT} byte limit."
            )));
        }
        Err(error) if is_of_a_value(&error) => {
            let told = "Failed to append events to Postgres event store.";
            return Ok(refused(told));
        }
        Err(error) => return Err(error.into()),
    }
    if !held.has("accountId") {
        return Ok(refused(UNTOLD));
    }
    let version = version + 1;
    held.0["version"] = version.into();
    let told =
        json!({ "id": held.0["recommendationId"], "version": version, "recommendation": held.0 });
    Ok(Answer::ok(told))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_names_each_recommendation_once() {
        let named = |ids: Value| named(&json!({ "recommendationIds": ids }));
        let told = named(json!([
            " rec_2 ",
            "rec_1",
            "",
            null,
            5,
            "rec_2",
            ["a", "b"]
        ]))
        .unwrap();
        assert_eq!(told, ["rec_2", "rec_1", "null", "5", "a,b"]);
        for none in [
            json!(null),
            json!("rec_1"),
            json!({ "0": "rec_1" }),
            json!([]),
        ] {
            assert_eq!(named(none).unwrap(), [""; 0]);
        }
        assert!(named(json!([{ "toString": 1 }])).is_err());
    }

    #[test]
    fn an_amount_is_digits_with_or_without_a_part() {
        for (value, told) in [
            (json!("12"), Some("12")),
            (json!(" 012.500 "), Some("012.500")),
            (json!(12.5), Some("12.5")),
            (json!(["7"]), Some("7")),
            (json!(null), None),
            (json!(""), None),
            (json!("."), None),
            (json!("1."), None),
            (json!(".5"), None),
            (json!("-1"), None),
            (json!("1e3"), None),
            (json!(1e21), None),
            (json!("1.2.3"), None),
        ] {
            assert_eq!(amount(Some(&value)).unwrap().as_deref(), told, "{value}");
        }
        assert_eq!(amount(None).unwrap(), None);
    }

    #[test]
    fn every_recommendation_needs_the_price_its_seller_saw() {
        let price = |id: &str| {
            json!({
                "recommendationId": id,
                "priceAmount": "12.5",
                "priceCurrencyCode": " USD ",
                "currentPriceAmount": null,
            })
        };
        let ids = ["rec_1".to_owned(), "rec_2".to_owned()];
        let approved = |prices: Value, ids: &[String]| {
            approved(&json!({ "approvedPrices": prices }), ids).unwrap()
        };
        let told = approved(
            json!([price("rec_3"), price(" rec_2 "), price("rec_1")]),
            &ids,
        );
        let told = Value::from(told.unwrap());
        assert_eq!(told[0]["recommendationId"], "rec_2");
        assert_eq!(told[1]["priceCurrencyCode"], "USD");
        assert_eq!(told.as_array().unwrap().len(), 2);
        assert_eq!(approved(json!([price("rec_1")]), &ids), None);
        assert_eq!(approved(json!(null), &ids), None);
        assert_eq!(approved(json!(null), &[]), Some(Vec::new()));
        for (name, value) in [
            ("priceAmount", json!("-1")),
            ("priceCurrencyCode", json!(" ")),
            ("currentPriceAmount", json!("x")),
        ] {
            let mut wrong = price("rec_1");
            wrong[name] = value;
            assert_eq!(approved(json!([wrong]), &ids[..1]), None, "{name}");
        }
        let mut unsaid = price("rec_1");
        unsaid.as_object_mut().unwrap().remove("currentPriceAmount");
        assert_eq!(approved(json!([unsaid, null, 5]), &ids[..1]), None);
    }

    #[test]
    fn a_recommendation_is_told_as_its_last_events_leave_it() {
        let mut held = Recommendation::default();
        held.follow(
            "pricing.recommendation.published",
            &json!({ "reason": "x" }),
        );
        assert!(!held.has("recommendationId"));
        let proposed = json!({
            "recommendationId": "rec_1",
            "sellerAccountId": "acc_1",
            "recommendedListAmount": 5,
            "reason": "y",
            "observedAt": "1",
        });
        held.follow("pricing.recommendation.proposed", &proposed);
        assert_eq!(
            held.0.to_string(),
            r#"{"recommendationId":"rec_1","accountId":"acc_1","status":"proposed","recommendedListAmount":5,"recommendationReason":"y","publishedAt":"1"}"#
        );
        for (status, at) in [
            ("applied", "appliedAt"),
            ("failed", "failedAt"),
            ("dismissed", "dismissedAt"),
        ] {
            held.follow(
                &format!("pricing.recommendation.{status}"),
                &json!({ at: "2" }),
            );
            assert_eq!(held.0["status"], status);
            assert_eq!(held.0["publishedAt"], "2");
        }
        let before = held.0.clone();
        held.follow("pricing.recommendation.other", &json!({}));
        assert_eq!(held.0, before);
    }
}
