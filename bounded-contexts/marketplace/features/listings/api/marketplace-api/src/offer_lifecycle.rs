//! Buyers pausing, resuming and withdrawing what they offered, one offer at a time or many at once:
//! `changeOfferLifecycle` and `bulkChangeOfferLifecycle` of the offers.
//!
//! None has a name of its caller's: what is so already is left as it is. The changes are open only while
//! every worker that reads offers also reads these events, since one that does not would pass them by for
//! good. `offer-lifecycle-admission.ts`.

use crate::{
    attempts::Trouble,
    changes::{Maker, Stop, event, sent},
    offer::{self, MOST_EVENTS, Standing, standing},
    offer_changes::{incomplete, known, refused},
    offers::{OWN_MISSING, named},
    streams,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_marketplace_managed_offer_work_runner::offer::{
    PAUSED, RESUMED, SUBMITTED, WITHDRAWN,
};
use chase_sets_platform_runtime::{
    EventConsumerAdmission, EventConsumerRequirement, WorkerQuiesceRow,
    check_event_consumer_admission,
};
use chase_sets_projection_runner::time::{self, Parsed};
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The setting that opens the changes in an environment.
pub const OPEN: &str = "CHASE_SETS_OFFER_LIFECYCLE_OPEN";

/// `MARKETPLACE_OFFER_BULK_LIFECYCLE_LIMIT`
const MOST: usize = 250;

/// Whoever reads offers has to read these too.
const READERS: EventConsumerRequirement<'static> = EventConsumerRequirement {
    anchor: SUBMITTED,
    required: &[PAUSED, RESUMED, WITHDRAWN],
};

/// `OfferLifecycleAction`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    Pause,
    Resume,
    Withdraw,
}

impl Step {
    const ALL: [Self; 3] = [Self::Pause, Self::Resume, Self::Withdraw];

    const fn name(self) -> &'static str {
        match self {
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::Withdraw => "withdraw",
        }
    }

    /// Its event, and where the offer stands after it.
    const fn leads(self) -> (&'static str, &'static str) {
        match self {
            Self::Pause => (PAUSED, "paused"),
            Self::Resume => (RESUMED, "submitted"),
            Self::Withdraw => (WITHDRAWN, "withdrawn"),
        }
    }

    /// `offerLifecycleTransition`
    fn from(self, status: &str) -> Result<Outcome, Rejected> {
        match (self, status) {
            (step, status) if status == step.leads().1 => Ok(Outcome::Unchanged),
            (Self::Pause, "submitted")
            | (Self::Resume, "paused")
            | (Self::Withdraw, "submitted" | "paused") => Ok(Outcome::Changed),
            _ => Err(Rejected::Final),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Outcome {
    Changed,
    Unchanged,
}

impl Outcome {
    const fn name(self) -> &'static str {
        match self {
            Self::Changed => "changed",
            Self::Unchanged => "unchanged",
        }
    }
}

/// `MarketplaceOfferLifecycleError`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Rejected {
    /// Another buyer's offer is told as one there is not.
    Missing,
    Final,
    Overtaken,
    /// Its events can never be read.
    Unreadable,
}

impl Rejected {
    fn says(self) -> (StatusCode, &'static str, &'static str) {
        match self {
            Self::Missing => (StatusCode::NOT_FOUND, "not_found", OWN_MISSING),
            Self::Final => (
                StatusCode::CONFLICT,
                "offer_transition_rejected",
                "This Offer can no longer make that change. Withdrawn and accepted Offers are final.",
            ),
            Self::Overtaken => (
                StatusCode::CONFLICT,
                "offer_conflict",
                "This Offer changed while your request was running. Try again.",
            ),
            Self::Unreadable => {
                let (code, words) = Trouble::HistoryIncomplete.told();
                (StatusCode::CONFLICT, code, words)
            }
        }
    }
}

/// Who says whether the changes are open: the setting, and the platform's own database.
pub struct Admission {
    pub is_open: bool,
    pub control: Pool,
}

impl Admission {
    /// What a caller is told while they are not.
    async fn closed(&self) -> Result<Option<Answer>, Failed> {
        let load = async |sql: &str, binds: [String; 2]| {
            let found = rows::all(
                &self.control,
                sql,
                &binds.each_ref().map(|bind| Bind::Text(bind)),
            )
            .await?;
            found.first().map(cohort).transpose()
        };
        let decision = check_event_consumer_admission(self.is_open, &READERS, Some(load)).await;
        let decision = decision.map_err(|error| Failed(error.to_string()))?;
        let EventConsumerAdmission::Refused(refusal) = decision else {
            return Ok(None);
        };
        tracing::info!(
            r#type = "offer_lifecycle_closed_refusal",
            reason = refusal.reason(),
            workers = ?refusal.worker_ids().unwrap_or_default(),
            "Offers cannot be paused, resumed or withdrawn now."
        );
        Ok(Some(Answer::error(
            StatusCode::SERVICE_UNAVAILABLE,
            "offer_lifecycle_closed",
            "Pausing, resuming and withdrawing Offers is not open yet. Try again later.",
        )))
    }
}

/// The workers there are, as the platform's own database says it.
fn cohort(row: &Map<String, Value>) -> Result<WorkerQuiesceRow, Failed> {
    let at = |name: &str| match row.get(name) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => match time::parse(text) {
            Parsed::Ms(ms) => Ok(Some(ms)),
            _ => Err(rows::unread()),
        },
        _ => Err(rows::unread()),
    };
    let list = |name: &str| row.get(name).cloned().unwrap_or_default();
    Ok(WorkerQuiesceRow {
        snapshot_at_ms: at("snapshot_at")?.ok_or_else(rows::unread)?,
        quiesced_at_ms: at("quiesced_at")?,
        workers: list("workers"),
        lease_owner_ids: list("lease_owner_ids"),
    })
}

/// `POST /account/offers/submitted/{id}/pause`, `resume` and `withdraw`
pub async fn change(
    db: &Pool,
    admission: &Admission,
    maker: &Maker,
    step: Step,
    id: &str,
) -> Result<Answer, Failed> {
    let id = match named(id, "offerId") {
        Ok(id) => id,
        Err(refused) => return Ok(refused),
    };
    if let Err(stop) = known(id) {
        return refused(stop);
    }
    if let Some(closed) = admission.closed().await? {
        return Ok(closed);
    }
    match changed(db, maker, step, id).await {
        Ok(Ok(made)) => Ok(Answer::ok(json!({
            "id": id,
            "version": made.version,
            "status": step.leads().1,
            "outcome": made.outcome.name(),
        }))),
        Ok(Err(rejected)) => {
            let (status, code, words) = rejected.says();
            Ok(Answer::error(status, code, words))
        }
        Err(stop) => refused(stop),
    }
}

/// `POST /account/offers/submitted/bulk`. Each offer is changed by itself, in the order they are named.
pub async fn many(
    db: &Pool,
    admission: &Admission,
    maker: &Maker,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        // What cannot be read asks for nothing.
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let (step, ids) = match asked(&body) {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    if let Err(stop) = ids.iter().try_for_each(|id| known(id)) {
        return refused(stop);
    }
    if let Some(closed) = admission.closed().await? {
        return Ok(closed);
    }
    let mut items = Vec::new();
    for id in ids {
        items.push(match changed(db, maker, step, id).await {
            Ok(Ok(made)) => json!({
                "offerId": id,
                "outcome": made.outcome.name(),
                "status": step.leads().1,
                "version": made.version,
            }),
            Ok(Err(rejected)) => json!({
                "offerId": id,
                "outcome": "rejected",
                "code": rejected.says().1,
            }),
            Err(Stop::Failed(failed)) => return Err(failed),
            Err(_) => return Err(Failed("the events of an offer could not be read".into())),
        });
    }
    let count = items.len();
    Ok(Answer::ok(json!({
        "action": step.name(),
        "items": items,
        "total": count,
        "count": count,
    })))
}

/// `parseBulkLifecycleRequest`
fn asked(body: &Value) -> Result<(Step, Vec<&str>), Answer> {
    let step = Step::ALL
        .into_iter()
        .find(|step| body["action"] == step.name());
    let ids = body["offerIds"].as_array();
    let ids = ids.filter(|ids| (1..=MOST).contains(&ids.len()));
    let (Some(step), Some(ids)) = (step, ids) else {
        return Err(Answer::error(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            &format!("Choose pause, resume or withdraw for 1 to {MOST} Offers."),
        ));
    };
    let ids = ids.iter().enumerate().map(|(at, id)| {
        let field = format!("offerIds[{at}]");
        named(id.as_str().unwrap_or_default(), &field)
    });
    Ok((step, ids.collect::<Result<_, _>>()?))
}

struct Made {
    outcome: Outcome,
    version: i64,
}

/// `changeOfferLifecycle`
async fn changed(
    db: &Pool,
    maker: &Maker,
    step: Step,
    id: &str,
) -> Result<Result<Made, Rejected>, Stop> {
    let buyer = maker.account();
    let read = match stood(db, id).await? {
        Ok(read) => read,
        Err(rejected) => return Ok(Err(rejected)),
    };
    let version = read.as_ref().map_or(0, |standing| standing.offer.version);
    let outcome = match judged(read.as_ref(), buyer, step) {
        Ok(outcome) => outcome,
        Err(rejected) => return Ok(Err(rejected)),
    };
    if outcome == Outcome::Unchanged {
        return Ok(Ok(Made { outcome, version }));
    }
    let change = json!({ "offerId": id, "buyerAccountId": buyer, "at": now() });
    let events = [event(step.leads().0, change)];
    match maker.store(db, &offer::stream(id), version, &events).await {
        Ok(version) => Ok(Ok(Made { outcome, version })),
        Err(Stop::Overtaken) => {
            let latest = stood(db, id).await?;
            let rejected = latest.and_then(|latest| judged(latest.as_ref(), buyer, step));
            Ok(Err(rejected.err().unwrap_or(Rejected::Overtaken)))
        }
        Err(stop) => Err(stop),
    }
}

/// The offer as its events have it. The inner failure is of those, the outer one the database's.
async fn stood(db: &Pool, id: &str) -> Result<Result<Option<Standing>, Rejected>, Stop> {
    let history = streams::readable(db, &offer::stream(id), MOST_EVENTS).await;
    let history = history.map_err(|_| incomplete())?;
    let standing = history.and_then(|history| standing(&history.facts));
    Ok(standing.ok_or(Rejected::Unreadable))
}

/// What a step does to an offer as it stands.
fn judged(standing: Option<&Standing>, buyer: &str, step: Step) -> Result<Outcome, Rejected> {
    let own = standing.filter(|standing| standing.offer.buyer == buyer);
    step.from(own.ok_or(Rejected::Missing)?.status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_offer_goes_where_its_step_leads_or_nowhere() {
        use Outcome::{Changed, Unchanged};
        for (step, submitted, paused, withdrawn) in [
            (
                Step::Pause,
                Ok(Changed),
                Ok(Unchanged),
                Err(Rejected::Final),
            ),
            (
                Step::Resume,
                Ok(Unchanged),
                Ok(Changed),
                Err(Rejected::Final),
            ),
            (Step::Withdraw, Ok(Changed), Ok(Changed), Ok(Unchanged)),
        ] {
            assert_eq!(step.from("submitted"), submitted);
            assert_eq!(step.from("paused"), paused);
            assert_eq!(step.from("withdrawn"), withdrawn);
            assert_eq!(step.from("accepted"), Err(Rejected::Final));
        }
        assert_eq!(judged(None, "acc_1", Step::Pause), Err(Rejected::Missing));
    }

    #[test]
    fn many_offers_are_named_with_what_is_to_become_of_them() {
        let read = |body: Value| asked(&body).map(|(step, ids)| (step, ids.len()));
        let ids = |count: usize| vec!["off_1"; count];
        let right = read(json!({ "action": "resume", "offerIds": ids(250) }));
        assert_eq!(right, Ok((Step::Resume, 250)));
        for body in [
            Value::Null,
            json!([]),
            json!({ "action": "accept", "offerIds": ids(1) }),
            json!({ "action": "pause" }),
            json!({ "action": "pause", "offerIds": ids(0) }),
            json!({ "action": "pause", "offerIds": ids(251) }),
        ] {
            let refused = read(body).unwrap_err();
            assert_eq!(
                refused.body["error"]["message"],
                "Choose pause, resume or withdraw for 1 to 250 Offers."
            );
        }
        let refused = read(json!({ "action": "pause", "offerIds": ["off_1", 7] }));
        assert_eq!(
            refused.unwrap_err().body["error"]["message"],
            "offerIds[1] must start with off_."
        );
    }

    #[test]
    fn the_workers_are_read_with_the_times_they_were_seen() {
        let row = |quiesced: Value| {
            let row = json!({
                "snapshot_at": "1970-01-01T00:00:02.000Z",
                "quiesced_at": quiesced,
                "workers": [{ "worker_id": "w" }],
                "lease_owner_ids": ["w"],
            });
            cohort(row.as_object().unwrap())
        };
        let read = row(json!("1970-01-01T00:00:01.000Z")).unwrap();
        assert_eq!(
            (read.snapshot_at_ms, read.quiesced_at_ms),
            (2000, Some(1000))
        );
        assert_eq!(read.lease_owner_ids, json!(["w"]));
        assert_eq!(row(Value::Null).unwrap().quiesced_at_ms, None);
        assert!(row(json!("yesterday")).is_err());
    }
}
