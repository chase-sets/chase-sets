//! A seller confirms what they reviewed of a Sell List: `confirmSellListCheckout` of `runtime.ts`. Marketplace
//! takes the steps first, and the list says once what came of them. To confirm the same again gives what is
//! stored, or goes on where it stopped.

use crate::{
    NAME, Row,
    cart_attempt::hash,
    list_change::STREAM,
    list_checkout::{
        self, NOT_THE_SAME, OPEN, PRE_CONFIRM, STALE, Seller, Stop, changed, refused, worded,
    },
    list_claims::{Claim, Sale},
    list_confirmation::{self, Found},
    list_handoff::{self, Handoff, Here, Interrupted, UNREVIEWED},
    list_lines::{CONFIRMED, NO_LINE},
    list_merge::Read,
    list_readiness::{Snapshot, decisions},
    list_seller::Choices,
    readiness::either,
    session_change::INVALID,
    session_state::says,
};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{
    Append, Expected, NewEvent, StoreError, append_all, now, read_stream,
};
use chase_sets_marketplace_api::for_checkout::Asking;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub(crate) const NO_EVIDENCE: &str =
    "Sell List confirmation requires current readiness, seller, and reviewed sale details.";
pub(crate) const NOT_READY: &str =
    "Sell List readiness must be resolved before seller checkout starts.";
pub(crate) const NOTHING: &str = "Sell List readiness must include at least one checkout line.";
pub(crate) const NOT_PROVEN: &str =
    "Seller confirmation evidence must be ready before Sell List checkout can confirm.";
pub(crate) const NOWHERE: &str =
    "Seller confirmation evidence must include ship-from serviceability facts.";
pub(crate) const UNPAID: &str = "Seller confirmation evidence must include payout readiness facts.";
pub(crate) const INTERRUPTED: &str = "checkout_handoff_interrupted";
pub(crate) const UNFINISHED: &str = "Another sale from this Sell List isn't finished. Go back to it and confirm it again. If you can't, remove what it already sold or listed from your Sell List, then start a new sale.";

/// What a body asks to confirm.
#[derive(Debug, PartialEq)]
struct Asked {
    id: String,
    snapshot: String,
    revision: String,
    decisions: Value,
    choices: Choices,
}

impl Asked {
    /// A body nobody can read says nothing.
    fn told(body: Option<&Value>) -> Result<Self, Failed> {
        if body.is_some_and(Value::is_null) {
            return Err(Failed("a request asks nothing".into()));
        }
        let of = |name, other| {
            let body = body.and_then(Value::as_object);
            body.and_then(|body| either(body, name, other))
        };
        let said = |name, other| -> Result<String, Failed> {
            let said = of(name, other).map(worded).transpose()?;
            Ok(js::trim(&said.unwrap_or_default()).to_owned())
        };
        Ok(Self {
            id: said("confirmationId", "confirmation_id")?,
            snapshot: said("readinessSnapshotId", "readiness_snapshot_id")?,
            revision: said("readinessSourceRevision", "readiness_source_revision")?,
            decisions: decisions(of("readinessDecisions", "readiness_decisions")),
            choices: Choices::told(body),
        })
    }

    fn hash(&self, seller: &str) -> String {
        let mut request = Row::new();
        for (name, said) in [
            ("sellerAccountId", seller),
            ("confirmationId", &self.id),
            ("readinessSnapshotId", &self.snapshot),
            ("readinessSourceRevision", &self.revision),
        ] {
            request.insert(name.into(), said.into());
        }
        request.insert("readinessDecisions".into(), self.decisions.clone());
        self.choices.told_in(&mut request);
        hash(&request.into())
    }
}

/// `POST /sell-list/confirm`
pub async fn confirm(
    seller: &Seller<'_>,
    by: &Asking<'_>,
    body: Option<&Value>,
) -> Result<Answer, Failed> {
    let asked = Asked::told(body)?;
    let said = [&asked.id, &asked.snapshot, &asked.revision];
    if said.iter().any(|said| said.is_empty()) {
        return Ok(Answer::error(StatusCode::BAD_REQUEST, INVALID, NO_EVIDENCE));
    }
    match seller.confirmed(by, &asked).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(Stop::Told(answer)) => Ok(answer),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

impl Seller<'_> {
    async fn confirmed(&self, by: &Asking<'_>, asked: &Asked) -> Result<Value, Stop> {
        let request = asked.hash(self.id);
        if let Some(first) = self.first_confirmed(asked, &request).await? {
            return Ok(first);
        }
        let list = Read::of(self.db, self.id).await?;
        let preparation = self.preparation(&asked.id).await?;
        let is_so = |prepared: &Value| {
            prepared["readiness"]["snapshotId"] == *asked.snapshot
                && prepared["readiness"]["sourceRevision"] == *asked.revision
                && prepared["sellListVersion"] == list.version
                && prepared["decisionsHash"] == hash(&asked.decisions)
        };
        if !preparation.as_ref().is_none_or(is_so) {
            return self.unless_confirmed(asked, &request, changed()).await;
        }

        let (decisions, choices) = (&asked.decisions, &asked.choices);
        let prepared = preparation.as_ref();
        let assessed = self.assessed(decisions, choices, (PRE_CONFIRM, Some(&asked.id)), prepared);
        let assessed = assessed.await?;
        let snapshot = &assessed.snapshot;
        let is_so = *snapshot.id() == *asked.snapshot && *snapshot.revision() == *asked.revision;
        let reviewed = if !is_so {
            Err(STALE)
        } else if snapshot.told["status"] != "ready" || !snapshot.is_resolved() {
            Err(NOT_READY)
        } else if snapshot.included.is_empty() {
            Err(NOTHING)
        } else if let Some(words) = unready(&assessed.evidence) {
            Err(words)
        } else {
            prepared.ok_or(STALE).and_then(|prepared| {
                let plan = &prepared["reviewPlan"];
                list_handoff::reviewed(&assessed.lines, snapshot, plan).ok_or(UNREVIEWED)
            })
        };
        let reviewed = match reviewed {
            Ok(reviewed) => reviewed,
            Err(words) => {
                let stop = refused(INVALID, words);
                return self.unless_confirmed(asked, &request, stop).await;
            }
        };

        let sale = Sale {
            seller: self.id,
            version: list.version,
            confirmation: &asked.id,
        };
        self.has_read_all()?;
        let held_by_another = match self.claim(&sale).await? {
            Claim::Ours => None,
            Claim::Taken => Some(refused(OPEN, UNFINISHED)),
            Claim::Moved => Some(changed()),
        };
        if let Some(stop) = held_by_another {
            return self.unless_confirmed(asked, &request, stop).await;
        }
        let steps = Here {
            sales: &self.others.sales,
            by,
        };
        let handoff = match list_handoff::handoff(&steps, &asked.id, &reviewed).await? {
            Ok(handoff) => handoff,
            Err(interrupted) => {
                // The seller is told why the sale stopped. A claim that stays only makes them change the list first.
                if interrupted.sold_nothing && self.release(&sale).await.is_err() {
                    tracing::warn!("a claim of a Sell List could not be taken back");
                }
                return Err(Stop::Told(stopped(interrupted)));
            }
        };
        let receipts = by.commits.told();
        let receipts = receipts.map(|receipt| json!({ "commandReceipt": receipt }));
        let receipts: Value = receipts.into_iter().collect();
        let readiness = readiness(snapshot);
        let said = [&readiness, &assessed.evidence];
        let event = confirmation(self.id, asked, &request, said, &handoff);
        let is_listed = |line: &Value| {
            let line = line.as_str();
            line.is_some_and(|line| list.list.line(line).is_some())
        };
        let left = handoff.remaining.iter().map(|line| &line["lineId"]);
        let stop = if handoff.completed.iter().chain(left).all(is_listed) {
            match self.store_confirmation(list.version, &event).await {
                Ok(version) => {
                    let row = list_confirmation::row(self.id, &asked.id, &event);
                    let completed = &event["completedLineIds"];
                    let told = told(self.id, &asked.id, version, completed, row);
                    return Ok(with_receipts(told, receipts));
                }
                Err(StoreError::Conflict) => Stop::overtaken(),
                Err(error) => error.into(),
            }
        } else {
            refused(INVALID, NO_LINE)
        };
        let first = self.unless_confirmed(asked, &request, stop).await?;
        Ok(with_receipts(first, receipts))
    }

    async fn store_confirmation(&self, version: i64, event: &Value) -> Result<i64, StoreError> {
        let append = Append {
            stream: &format!("{STREAM}{}", self.id),
            expected: Expected::Version(version),
            context: self.context,
            events: &[NewEvent {
                kind: CONFIRMED,
                payload: event.clone(),
                metadata: Value::Null,
            }],
        };
        let stored = {
            let mut db = self.db.session().await?;
            append_all(&mut db, &[append]).await?
        };
        for events in &stored {
            self.commits.record(NAME, events);
        }
        let last = stored.iter().flatten().next_back();
        Ok(last.map_or(version, |event| event.version))
    }

    /// `readWinner`: what the same request, or one that says the same, has confirmed.
    async fn first_confirmed(&self, asked: &Asked, request: &str) -> Result<Option<Value>, Stop> {
        let history = {
            let mut db = self.db.session().await.map_err(StoreError::from)?;
            read_stream(&mut db, &format!("{STREAM}{}", self.id), usize::MAX).await?
        };
        let found = list_confirmation::found(&history, self.id, &asked.id, Some(request));
        let event = match found {
            Found::Confirmed(event) => event,
            Found::Nothing => return Ok(None),
            Found::Unread => return Err(list_confirmation::unread().into()),
            Found::Changed => return Err(refused(list_checkout::CHANGED, NOT_THE_SAME)),
            Found::Incomplete => {
                let words = list_confirmation::INCOMPLETE;
                return Err(refused(list_checkout::CHANGED, words));
            }
        };
        let row = list_confirmation::row(self.id, &asked.id, &event.payload);
        let completed = &event.payload["completedLineIds"];
        let first = told(self.id, &asked.id, event.version, completed, row);
        Ok(Some(with_receipts(first, json!([]))))
    }

    /// Another request may have confirmed it meanwhile. If none has, this is why it is not.
    async fn unless_confirmed(
        &self,
        asked: &Asked,
        request: &str,
        stop: Stop,
    ) -> Result<Value, Stop> {
        let first = self.first_confirmed(asked, request).await?;
        first.ok_or(stop)
    }
}

/// `buildReadinessConfirmationEvidence`
fn readiness(snapshot: &Snapshot) -> Value {
    let outcomes = snapshot.told["lineOutcomes"].as_array().into_iter();
    let outcomes = outcomes.flatten().filter(|outcome| {
        let mut included = snapshot.included.iter();
        included.any(|line| outcome["lineId"] == **line)
    });
    let outcomes: Value = outcomes
        .map(|line| json!({ "lineId": line["lineId"], "action": line["action"] }))
        .collect();
    json!({
        "schemaVersion": snapshot.told["schemaVersion"],
        "snapshotId": snapshot.told["snapshotId"],
        "sourceRevision": snapshot.told["sourceRevision"],
        "includedLineIds": snapshot.told["includedLineIds"],
        "lineOutcomes": outcomes,
    })
}
fn told(seller: &str, id: &str, version: i64, completed: &Value, row: Value) -> Value {
    json!({
        "id": seller,
        "confirmationId": id,
        "version": version,
        "status": "confirmed",
        "completedLineIds": completed,
        "confirmation": row,
    })
}

/// What Marketplace stored for this request, which its reader may have to wait for.
fn with_receipts(mut told: Value, receipts: Value) -> Value {
    told["sourceReceipts"] = receipts;
    told
}

/// The answer where Marketplace stopped.
fn stopped(interrupted: Interrupted) -> Answer {
    let mut error = json!({
        "code": INTERRUPTED,
        "message": interrupted.message,
        "lines": interrupted.lines,
    });
    if interrupted.is_stale {
        error["recovery"] = json!({ "kind": "readiness-stale", "detail": interrupted.message });
    }
    Answer::new(StatusCode::CONFLICT, json!({ "error": error }))
}

/// `assertSellerEvidenceReady`: what is not there yet.
fn unready(evidence: &Value) -> Option<&'static str> {
    let is = |of: &str, name: &str, word: &str| evidence[of][name] == word;
    let is_proven = ["shipFrom", "payout", "label", "provider"]
        .iter()
        .all(|of| is(of, "status", "ready"))
        && is("risk", "status", "clear")
        && is("freshness", "status", "current");
    if !is_proven {
        return Some(NOT_PROVEN);
    }
    let from = &evidence["shipFrom"];
    if !["country", "region", "postalCode"]
        .iter()
        .all(|name| says(from.get(*name)))
    {
        return Some(NOWHERE);
    }
    (!is("payout", "readinessStatus", "ready")).then_some(UNPAID)
}

/// The event that says what was confirmed, with the hash of all it says but that hash.
fn confirmation(
    seller: &str,
    asked: &Asked,
    request: &str,
    [readiness, evidence]: [&Value; 2],
    handoff: &Handoff,
) -> Value {
    let mut event = json!({
        "sellerAccountId": seller,
        "confirmationId": asked.id,
        "confirmedAt": now(),
        "requestHash": request,
        "resultHash": null,
        "completedLineIds": handoff.completed,
        "remainingLineQuantities": handoff.remaining,
        "readinessEvidence": readiness,
        "sellerEvidence": evidence,
        "handoffSummary": handoff.summary,
    });
    let mut said = event.clone();
    if let Some(said) = said.as_object_mut() {
        said.remove("resultHash");
    }
    event["resultHash"] = hash(&said).into();
    event
}

#[cfg(test)]
mod tests;
