//! A Sell List on its way to checkout: whether its seller can sell it as they decided, the plan they reviewed,
//! and what a confirmation is prepared from. `createReviewReadiness`, `getReviewReadiness` and
//! `createReadinessSnapshot` of `runtime.ts`, with `review-plan-store.ts` and `handoff-preparation.ts`.
//!
//! A review and a preparation are one event each, in a stream of their own. Both carry a hash of all they say.

use crate::{
    NAME, Row,
    attempts::digest,
    cart_attempt::hash,
    list_change::STREAM,
    list_confirmation::is_hash,
    list_lines::List,
    list_merge::Read,
    list_plan::{self, Offers, Selections},
    list_readiness::{self, Line, Snapshot, decisions},
    list_review::Reviewer,
    list_sale,
    list_screen::{Reviewed, SELECTED},
    list_seller::{self, Choices},
    offer_match,
    others::Others,
    readiness::collated,
    sell_list,
    session_change::{CHANGED as OVERTAKEN, INVALID},
    session_state::{self, says},
    text,
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, append_all, read_stream, room,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashMap;

const REVIEWED: &str = "checkout.sell-list.review-planned";
const PREPARED: &str = "checkout.sell-list.handoff-prepared";
const REVIEW_STREAM: &str = "checkout.sell-list-review-v1-";
const PREPARATION_STREAM: &str = "checkout.sell-list-handoff-v1-";

/// `listStoredSelectedOfferQuantities`
pub(crate) const QUANTITIES: &str = "\
SELECT line_id, quantity
FROM checkout_sell_list_line_pages
WHERE seller_account_id = $1
  AND line_type = 'selected-offer'";

/// When a seller's readiness is looked at: before they confirm, or as they do.
pub(crate) const READINESS: &str = "readiness";
pub(crate) const PRE_CONFIRM: &str = "pre-confirm";

pub(crate) const CHANGED: &str = "checkout_confirmation_changed";
/// Another confirmation sells from this version of the list.
pub(crate) const OPEN: &str = "checkout_sell_list_sale_open";
pub(crate) const STALE: &str = "Sell List readiness snapshot is stale.";
pub(crate) const NOT_THE_SAME: &str = "Sell List confirmation changed.";
pub(crate) const TOO_LONG: &str = "This Sell List is too long to check out at once. Remove some lines or lower their quantities and try again.";
pub(crate) const UNNAMED: &str = "A bounded Sell List confirmation id is required.";
pub(crate) const UNRESOLVED: &str = "Sell List readiness must be resolved before handoff.";

/// Why there is nothing to tell a seller but this.
#[derive(Debug, PartialEq)]
pub(crate) enum Stop {
    Told(Answer),
    Failed(Failed),
}

impl Stop {
    /// Others stored something first each time.
    pub(crate) fn overtaken() -> Self {
        Self::Told(Answer::error(StatusCode::CONFLICT, "conflict", OVERTAKEN))
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        Self::Failed(error.into())
    }
}

impl From<session_state::Stop> for Stop {
    fn from(stop: session_state::Stop) -> Self {
        match stop {
            session_state::Stop::Refused { code, message } => refused(code, &message),
            session_state::Stop::Failed(failed) => Self::Failed(failed),
        }
    }
}

/// `writeError`
pub(crate) fn refused(code: &str, message: &str) -> Stop {
    let status = match code {
        CHANGED | OPEN => StatusCode::CONFLICT,
        _ => StatusCode::BAD_REQUEST,
    };
    Stop::Told(Answer::error(status, code, message))
}

fn stale() -> Stop {
    refused("checkout_readiness_stale", STALE)
}

pub(crate) fn changed() -> Stop {
    refused(CHANGED, NOT_THE_SAME)
}

/// Who sells, and what is asked for them.
pub struct Seller<'a> {
    pub db: &'a Pool,
    pub others: &'a Others,
    pub commits: &'a Commits,
    pub context: &'a Context,
    /// An account, or the name of a guest's list.
    pub id: &'a str,
}

impl Offers for Seller<'_> {
    async fn found(&self, offer: &str) -> Result<Option<Row>, Failed> {
        offer_match::found(self.db, self.id, offer).await
    }
}

/// What a list is judged by, and how.
pub(crate) struct Assessed {
    pub lines: Vec<Line>,
    pub snapshot: Snapshot,
    pub evidence: Value,
    review: Option<Reviewed>,
    estimate: Value,
    payout: Option<Value>,
}

/// What a body asks to know: `POST /sell-list/readiness`.
#[derive(Debug, Default, PartialEq)]
struct Asked {
    decisions: Value,
    choices: Choices,
    confirmation: Option<String>,
    /// The review a seller began checkout with: its snapshot and the revision that is of.
    entry: Option<String>,
    revision: Option<String>,
}

impl Asked {
    fn told(body: &Value) -> Result<Self, Failed> {
        let given = |name: &str| {
            let given = body.get(name).filter(|given| says(Some(given)));
            given.map(worded).transpose()
        };
        Ok(Self {
            decisions: decisions(Some(body)),
            choices: Choices::told(Some(body)),
            confirmation: given("confirmationId")?,
            entry: given("entryReadinessSnapshotId")?,
            revision: given("entryReadinessSourceRevision")?,
        })
    }

    /// The hash a preparation keeps of what it was asked with.
    fn hash(&self) -> String {
        let mut request = Row::new();
        request.insert("decisions".into(), self.decisions.clone());
        self.choices.told_in(&mut request);
        for (name, given) in [
            ("entryReadinessSnapshotId", &self.entry),
            ("entryReadinessSourceRevision", &self.revision),
        ] {
            if let Some(given) = given {
                request.insert(name.into(), given.as_str().into());
            }
        }
        hash(&request.into())
    }
}

/// `String(value)`
pub(crate) fn worded(value: &Value) -> Result<String, Failed> {
    coerce::string(value).ok_or_else(|| Failed("a value cannot be made a text".into()))
}

/// What a guest is told, whose body can decide and choose but names no review.
pub async fn guest(seller: &Seller<'_>, body: Option<&Value>) -> Result<Answer, Failed> {
    let (decisions, choices) = (decisions(body), Choices::told(body));
    let assessed = seller
        .assessed(&decisions, &choices, (READINESS, None), None)
        .await;
    let readiness = assessed?.snapshot.told;
    let (lines, _) = sell_list::lines(seller.db, seller.id).await?;
    let offers = seller.reviewer().standard_offers(&lines).await?;
    let estimate = list_sale::guest(&lines, &readiness, &offers)?;
    Ok(Answer::ok(
        json!({ "readiness": readiness, "saleEstimate": estimate }),
    ))
}

/// What an account is told: of a plan it sends, of one it sent before, or of its list as it is.
pub async fn account(seller: &Seller<'_>, body: Option<&Value>) -> Result<Answer, Failed> {
    let nothing = json!({});
    let body = body.unwrap_or(&nothing);
    if body.is_null() {
        return Err(Failed("a request asks nothing".into()));
    }
    match seller.told(body).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(Stop::Told(answer)) => Ok(answer),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

impl Seller<'_> {
    async fn told(&self, body: &Value) -> Result<Value, Stop> {
        if let Some(selections) = body.get("selections") {
            return self.planned(&Selections::told(selections)?).await;
        }
        let (id, revision) = (
            body.get("readinessSnapshotId"),
            body.get("readinessSourceRevision"),
        );
        if id.is_some() || revision.is_some() {
            let worded = |given: Option<&Value>| {
                let given = given.filter(|given| !given.is_null());
                given.map_or_else(|| Ok(String::new()), worded)
            };
            let asked = Asked::told(body)?;
            let confirmation = asked.confirmation.as_deref();
            return self
                .planned_before(&worded(id)?, &worded(revision)?, confirmation)
                .await;
        }
        let readiness = self.ready(Asked::told(body)?).await?;
        Ok(json!({ "readiness": readiness }))
    }

    fn reviewer(&self) -> Reviewer<'_> {
        Reviewer {
            db: self.db,
            quotes: &self.others.quotes,
        }
    }

    /// `assessSeller`. A preparation keeps what the offers paid, and only their photos are looked at again.
    pub(crate) async fn assessed(
        &self,
        decisions: &Value,
        choices: &Choices,
        (moment, confirmation): (&str, Option<&str>),
        preparation: Option<&Value>,
    ) -> Result<Assessed, Failed> {
        let reviewer = self.reviewer();
        let lines = reviewer.lines(self.id).await?;
        let judged = list_readiness::snapshot(&lines, decisions, None)?;
        let reads = list_seller::read(self.db, self.others, self.commits, self.id, choices).await;
        let payout = sell_list::payout(self.db, self.id).await;
        let payout = known(payout, "whether a seller can be paid");
        let review = match preparation {
            Some(prepared) => {
                let mut review = Reviewed::stored(&prepared["review"]).ok_or_else(unread)?;
                reviewer.look_again(&mut review.products).await?;
                Some(review)
            }
            None => {
                let rows: Vec<Row> = lines.iter().map(|line| line.row.clone()).collect();
                let review = reviewer.reviewed(self.id, &rows, false).await;
                known(review, "what a Sell List comes to")
            }
        };
        let estimate = match preparation {
            Some(prepared) => prepared["estimate"].clone(),
            None => list_seller::estimate(&lines, review.as_ref(), &judged),
        };
        let times: Vec<&Value> = lines.iter().map(|line| &line.row["updated_at"]).collect();
        let owner_reads = json!({
            "moment": moment,
            "confirmationId": confirmation,
            "owner": reads.owner,
            "risk": reads.risk,
            "origin": reads.origin,
            "fulfillment": reads.fulfillment,
            "estimate": estimate,
            "lineRevision": judged.revision(),
            "lineTimestamps": times,
        });
        let paid = payout.as_ref();
        let review_now = review.as_ref();
        let mut evidence =
            list_seller::evidence(&reads, paid, &estimate, &lines, review_now, &judged)?;
        let mut snapshot = list_readiness::snapshot(&lines, decisions, Some(&evidence))?;
        snapshot.told["ownerReads"] = owner_reads.clone();
        evidence["ownerReads"] = owner_reads;
        Ok(Assessed {
            lines,
            snapshot,
            evidence,
            review,
            estimate,
            payout,
        })
    }

    /// `createReviewReadiness`
    async fn planned(&self, selections: &Selections) -> Result<Value, Stop> {
        let lines = self.reviewer().lines(self.id).await?;
        let plan = list_plan::plan(&lines, selections, self).await?;
        let decisions = list_plan::decisions(&plan)?;
        let nothing = Choices::default();
        let assessed = self.assessed(&decisions, &nothing, (READINESS, None), None);
        let assessed = assessed.await?;
        let judged = list_readiness::snapshot(&lines, &decisions, None)?;
        if judged.revision() != assessed.snapshot.revision() {
            return Err(stale());
        }
        let mut readiness = assessed.snapshot.told;
        let of = json!({
            "sellerAccountId": self.id,
            "readiness": readiness,
            "reviewPlan": plan,
        });
        let judged = std::mem::take(&mut readiness["snapshotId"]);
        readiness["snapshotId"] = format!("slrp_{}", hash(&of)).into();
        let review = json!({
            "sellerAccountId": self.id,
            "assessedSnapshotId": judged,
            "readiness": readiness,
            "reviewPlan": plan,
            "decisions": decisions,
        });
        let kept = self.keep_review(review).await?;
        Ok(answered(&kept, assessed.review.as_ref())?)
    }

    /// `getReviewReadiness`: the plan as it was reviewed, while it is still so.
    async fn planned_before(
        &self,
        id: &str,
        revision: &str,
        confirmation: Option<&str>,
    ) -> Result<Value, Stop> {
        let kept = self.review(id).await?;
        if kept["readiness"]["sourceRevision"] != revision {
            return Err(stale());
        }
        let preparation = match confirmation {
            Some(confirmation) => self.preparation(confirmation).await?,
            None => None,
        };
        let review = match preparation {
            Some(prepared) => {
                let list = Read::of(self.db, self.id).await?;
                let entry = &prepared["entry"];
                let is_so = prepared["sellListVersion"] == list.version
                    && entry["snapshotId"] == id
                    && entry["sourceRevision"] == revision
                    && hash(&prepared["reviewPlan"]) == hash(&kept["reviewPlan"]);
                if !is_so {
                    return Err(stale());
                }
                Some(Reviewed::stored(&prepared["review"]).ok_or_else(unread)?)
            }
            None => {
                let nothing = Choices::default();
                let assessed = self.assessed(&kept["decisions"], &nothing, (READINESS, None), None);
                let assessed = assessed.await?;
                let now = &assessed.snapshot;
                if *now.id() != kept["assessedSnapshotId"] || *now.revision() != *revision {
                    return Err(stale());
                }
                assessed.review
            }
        };
        Ok(answered(&kept, review.as_ref())?)
    }

    /// `createReadinessSnapshot`. With the id of a confirmation and the review it began with, what the
    /// confirmation is made of is stored first, once.
    async fn ready(&self, mut asked: Asked) -> Result<Value, Stop> {
        let confirmation = asked.confirmation.clone();
        let confirmation = confirmation.as_deref();
        if confirmation.is_some_and(|id| !is_id(id)) {
            return Err(refused(INVALID, UNNAMED));
        }
        let preparation = match confirmation {
            Some(id) => self.preparation(id).await?,
            None => None,
        };
        let of_preparation = preparation.as_ref();
        let of_preparation = of_preparation.and_then(|prepared| {
            let id = prepared["entry"]["snapshotId"].as_str();
            id.map(str::to_owned)
        });
        let kept = match asked.entry.clone().or(of_preparation) {
            Some(id) => Some(self.review(&id).await?),
            None => None,
        };
        if let Some(kept) = &kept {
            let revision = kept["readiness"]["sourceRevision"].as_str();
            if asked.entry.is_some() && revision != asked.revision.as_deref() {
                return Err(stale());
            }
            asked.decisions = kept["decisions"].clone();
        }
        let list = match confirmation {
            Some(_) => Some(Read::of(self.db, self.id).await?),
            None => None,
        };
        let decided = hash(&asked.decisions);
        if let (Some(prepared), Some(list)) = (&preparation, &list) {
            let is_so =
                prepared["sellListVersion"] == list.version && prepared["decisionsHash"] == decided;
            if !is_so {
                return Err(changed());
            }
            if asked.entry.is_none() {
                return Ok(prepared["entry"].clone());
            }
        }
        let (decisions, choices) = (&asked.decisions, &asked.choices);
        let assessed = self.assessed(
            decisions,
            choices,
            (READINESS, confirmation),
            preparation.as_ref(),
        );
        let assessed = assessed.await?;
        if let Some(prepared) = preparation {
            let is_so = prepared["requestHash"] == asked.hash()
                && prepared["readiness"]["snapshotId"] == *assessed.snapshot.id();
            return match is_so {
                true => Ok(prepared["readiness"].clone()),
                false => Err(changed()),
            };
        }
        let (Some(id), Some(list), Some(_), Some(kept)) = (confirmation, list, &asked.entry, kept)
        else {
            return Ok(assessed.snapshot.told);
        };
        self.is_as_listed(&list.list, &assessed.lines).await?;
        let nothing = Choices::default();
        let now = self.assessed(decisions, &nothing, (READINESS, None), None);
        if *now.await?.snapshot.id() != kept["assessedSnapshotId"] {
            return Err(stale());
        }
        if assessed.snapshot.told["status"] != "ready" {
            return Err(refused(INVALID, UNRESOLVED));
        }
        if assessed.snapshot.told["sellerReadiness"]["status"] != "ready" {
            return Err(Stop::Told(self.not_ready(&assessed)));
        }
        let Some(review) = assessed.review else {
            return Err(refused(INVALID, UNRESOLVED));
        };
        let plan = &kept["reviewPlan"];
        let prepared = json!({
            "sellerAccountId": self.id,
            "confirmationId": id,
            "sellListVersion": list.version,
            "requestHash": asked.hash(),
            "decisionsHash": decided,
            "entry": kept["readiness"],
            "reviewPlan": plan,
            "readiness": assessed.snapshot.told,
            "review": chosen(review, plan).told(),
            "estimate": assessed.estimate,
        });
        let mut prepared = self.prepare(id, prepared).await?;
        Ok(prepared["readiness"].take())
    }

    /// Whether the list shows what its events say. A line for an Offer is shown with what the Offer is for now,
    /// and is compared with the quantity it was stored with.
    async fn is_as_listed(&self, list: &List, lines: &[Line]) -> Result<(), Stop> {
        let rows = all(self.db, QUANTITIES, &[Bind::Text(self.id)]).await?;
        let mut stored = HashMap::new();
        for row in &rows {
            stored.insert(text(row, "line_id")?, &row["quantity"]);
        }
        let shown = lines.iter().map(|line| owned(&line.row, &stored)).collect();
        let held = list.lines.iter().cloned().map(Value::Object).collect();
        match hash(&by_id(held)) == hash(&by_id(shown)) {
            true => Ok(()),
            false => Err(changed()),
        }
    }

    /// `SellListPreparationRefusedError`: what a seller has to see to first.
    fn not_ready(&self, assessed: &Assessed) -> Answer {
        let outcomes = &assessed.snapshot.told["sellerReadiness"]["outcomes"];
        let outcomes = outcomes.as_array().into_iter().flatten();
        let reasons = outcomes.filter_map(|outcome| {
            let reason = outcome["reason"].as_str()?;
            Some(match reason {
                "ready" => return None,
                "payout-not-ready" => self.unpaid(assessed).unwrap_or(reason),
                "risk-not-clear" => match assessed.evidence["risk"]["status"].as_str() {
                    Some("hold") => "risk-hold",
                    Some("block") => "risk-block",
                    _ => reason,
                },
                _ => reason,
            })
        });
        let reasons: Vec<&str> = reasons.collect();
        let error = json!({
            "code": "checkout_seller_not_ready",
            "message": UNRESOLVED,
            "reasons": reasons,
        });
        Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }))
    }

    /// What stands in the way of a payout, if it is the payout itself.
    fn unpaid(&self, assessed: &Assessed) -> Option<&'static str> {
        let payout = assessed.payout.as_ref();
        let Some(payout) = payout.filter(|payout| payout["account_id"] == self.id) else {
            return Some("payout-unavailable");
        };
        if payout["status"] != "ready" {
            return Some("payout-setup-required");
        }
        let checked = &assessed.evidence["payout"]["lastCheckedAt"];
        (!says(Some(checked))).then_some("payout-unavailable")
    }

    fn stream(&self, of: &str, id: &str) -> String {
        format!("{of}{}", digest(&[&js::stringify(&json!([self.id, id]))]))
    }

    /// The one event of a stream, whole and of this seller, without its hash. None where there is no event.
    /// What is refused is `Err(None)`.
    async fn kept(&self, stream: &str, kind: &str) -> Result<Option<Value>, Option<Failed>> {
        let events = {
            let db = self.db.session().await;
            let mut db = db.map_err(|error| Some(error.into()))?;
            read_stream(&mut db, stream, 1).await
        };
        let events = events.map_err(|error| match error {
            StoreError::TooLong => None,
            error => Some(error.into()),
        })?;
        let Some(event) = events.into_iter().next() else {
            return Ok(None);
        };
        let mut data = event.payload;
        let stored = data
            .as_object_mut()
            .and_then(|data| data.remove("integrityHash"));
        let is_so = event.kind == kind
            && event.for_account_id == self.id
            && data["sellerAccountId"] == self.id
            && stored.is_some_and(|stored| stored == hash(&data));
        is_so.then_some(Some(data)).ok_or(None)
    }

    /// What is read for a review, a preparation or a sale is left out where the host had no room for it, or no
    /// connection. Nothing is stored of that, so that another host or a later request can still do it whole.
    pub(crate) fn has_read_all(&self) -> Result<(), Failed> {
        match room::ran_short() {
            true => Err(Failed("there was no room to read a Sell List whole".into())),
            false => Ok(()),
        }
    }

    /// Stores one event in a stream of its own, and gives what is stored there where that is not possible.
    pub(crate) async fn keep(&self, append: &[Append<'_>]) -> Result<bool, Stop> {
        let stored = {
            let mut db = self.db.session().await.map_err(StoreError::from)?;
            append_all(&mut db, append).await
        };
        match stored {
            Ok(stored) => {
                for events in &stored {
                    self.commits.record(NAME, events);
                }
                Ok(true)
            }
            Err(StoreError::Conflict) => Ok(false),
            Err(StoreError::PayloadTooLarge) => Err(refused(INVALID, TOO_LONG)),
            Err(error) => Err(error.into()),
        }
    }

    /// `read` of `review-plan-store.ts`
    async fn review(&self, id: &str) -> Result<Value, Stop> {
        let kept = self.kept(&self.stream(REVIEW_STREAM, id), REVIEWED).await;
        let kept = kept.map_err(|failed| failed.map_or_else(stale, Stop::Failed))?;
        let kept = kept.filter(|kept| {
            kept["readiness"]["snapshotId"] == id
                && says(kept.get("assessedSnapshotId"))
                && is_plan(&kept["reviewPlan"])
        });
        kept.ok_or_else(stale)
    }

    /// Keeps a review once. The same one again is the one that is kept.
    async fn keep_review(&self, review: Value) -> Result<Value, Stop> {
        self.has_read_all()?;
        let id = review["readiness"]["snapshotId"].as_str();
        let id = id.ok_or_else(unread)?.to_owned();
        let stream = self.stream(REVIEW_STREAM, &id);
        let events = [event(REVIEWED, &review)];
        if self.keep(&[self.first(&stream, &events)]).await? {
            return Ok(review);
        }
        let prior = self.review(&id).await?;
        match hash(&prior) == hash(&review) {
            true => Ok(prior),
            false => Err(stale()),
        }
    }

    /// `read` of `handoff-preparation.ts`
    pub(crate) async fn preparation(&self, id: &str) -> Result<Option<Value>, Stop> {
        let kept = self
            .kept(&self.stream(PREPARATION_STREAM, id), PREPARED)
            .await;
        let kept = kept.map_err(|failed| failed.map_or_else(changed, Stop::Failed))?;
        match kept {
            Some(kept) if !is_preparation(&kept, id) => Err(changed()),
            kept => Ok(kept),
        }
    }

    /// `save` of `handoff-preparation.ts`, while the list is as it was read.
    async fn prepare(&self, id: &str, prepared: Value) -> Result<Value, Stop> {
        self.has_read_all()?;
        let list = format!("{STREAM}{}", self.id);
        let stream = self.stream(PREPARATION_STREAM, id);
        let events = [event(PREPARED, &prepared)];
        let version = prepared["sellListVersion"].as_i64().ok_or_else(unread)?;
        let held = Append {
            stream: &list,
            expected: Expected::Version(version),
            context: self.context,
            events: &[],
        };
        if self.keep(&[held, self.first(&stream, &events)]).await? {
            return Ok(prepared);
        }
        let is_same = |prior: &Value| {
            let is = |name: &str| prior[name] == prepared[name];
            is("requestHash") && is("sellListVersion")
        };
        let prior = self.preparation(id).await?.filter(is_same);
        prior.ok_or_else(changed)
    }

    fn first<'a>(&'a self, stream: &'a str, events: &'a [NewEvent]) -> Append<'a> {
        Append {
            stream,
            expected: Expected::Version(0),
            context: self.context,
            events,
        }
    }
}

/// What could be read, or none and a line in the log.
fn known<T>(read: Result<T, Failed>, what: &str) -> Option<T> {
    let read = read.inspect_err(|failed| {
        tracing::warn!("{what} could not be read: {}", failed.0);
    });
    read.ok()
}

/// An event of what it says, with the hash of that.
fn event(kind: &'static str, data: &Value) -> NewEvent {
    let mut payload = data.clone();
    payload["integrityHash"] = hash(data).into();
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// `reviewAnswer`
fn answered(kept: &Value, review: Option<&Reviewed>) -> Result<Value, Failed> {
    let (readiness, plan) = (&kept["readiness"], &kept["reviewPlan"]);
    let review = review.map(|review| (&review.offers[..], &review.products[..]));
    let estimate = list_sale::planned(plan, readiness, review)?;
    Ok(json!({
        "readiness": readiness,
        "reviewPlan": plan,
        "decisions": kept["decisions"],
        "saleEstimate": estimate,
    }))
}

fn is_plan(plan: &Value) -> bool {
    plan["version"].as_f64() == Some(1.0) && plan["lines"].is_array()
}

fn is_preparation(kept: &Value, id: &str) -> bool {
    let is_hashed = |name: &str| kept[name].as_str().is_some_and(is_hash);
    let version = kept["sellListVersion"].as_i64();
    kept["confirmationId"] == id
        && version.is_some_and(|version| (1..=9_007_199_254_740_991).contains(&version))
        && is_hashed("requestHash")
        && is_hashed("decisionsHash")
        && says(kept["entry"].get("snapshotId"))
        && is_plan(&kept["reviewPlan"])
        && kept["review"]["productOfferReviews"].is_array()
        && kept["estimate"]["status"] == "complete"
        && kept["readiness"]["sellerReadiness"]["status"] == "ready"
        && kept["readiness"]["status"] == "ready"
}

/// `/^[A-Za-z0-9_-]{1,128}$/`
fn is_id(id: &str) -> bool {
    let is_known = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    (1..=128).contains(&id.len()) && id.bytes().all(is_known)
}

/// `withChosenInventory`: of the stock only what the plan lists, because an event has a limit.
fn chosen(mut review: Reviewed, plan: &Value) -> Reviewed {
    let lines = plan["lines"].as_array();
    review.stock.retain(|item| {
        let mut lines = lines.into_iter().flatten();
        lines.any(|line| Some(&line["fallbackListing"]["inventoryItemId"]) == item.get("item_id"))
    });
    review
}

/// `ownedLineFromProjection`
fn owned(row: &Row, stored: &HashMap<&str, &Value>) -> Value {
    let of = |column: &str| row.get(column).cloned().unwrap_or_default();
    let id = row.get("line_id").and_then(Value::as_str);
    let quantity = id.filter(|_| row["line_type"] == SELECTED);
    let quantity = quantity.and_then(|id| stored.get(id).copied().cloned());
    json!({
        "lineId": of("line_id"),
        "sellerAccountId": of("seller_account_id"),
        "lineType": of("line_type"),
        "offerId": of("offer_id"),
        "listingId": of("listing_id"),
        "buyerAccountId": of("buyer_account_id"),
        "buyerDisplayName": of("buyer_display_name"),
        "offerPriceAmount": of("offer_price_amount"),
        "offerPriceCurrencyCode": of("offer_price_currency_code"),
        "offerStreamVersion": of("offer_stream_version"),
        "listingPriceAmount": of("listing_price_amount"),
        "listingPriceCurrencyCode": of("listing_price_currency_code"),
        "listingStreamVersion": of("listing_stream_version"),
        "catalogItemId": of("catalog_catalog_item_id"),
        "productId": of("product_id"),
        "itemTitle": of("item_title"),
        "itemSubtitle": of("item_subtitle"),
        "selectedOptions": of("selected_options"),
        "productSummary": of("product_summary"),
        "quantity": quantity.unwrap_or_else(|| of("quantity")),
        "fallbackMode": of("fallback_mode"),
        "minimumListingPriceAmount": of("minimum_listing_price_amount"),
    })
}

fn by_id(mut lines: Vec<Value>) -> Value {
    let id = |line: &Value| line["lineId"].as_str().unwrap_or_default().to_owned();
    lines.sort_by(|left, right| collated(&id(left), &id(right)));
    lines.into()
}

#[cfg(test)]
mod tests;
