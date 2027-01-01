//! What a change came to that its caller gave a name, so that a caller who lost the answer can send it again:
//! `attempt.ts`, `contracts.ts`, `history.ts`, `receipt.ts` and `review-report-outcome.ts` of
//! `mutation-recovery`, for the changes whose events are Marketplace's alone.
//!
//! The name is stored in the append of the change itself, as the last of its events. The same name sent again
//! is answered from it, whichever host stored it, so every digest here is made of the same bytes.

use crate::{
    NAME,
    batches::{is_hash, sha256},
    changes::{Maker, Stop, event},
    offer_acceptance, offer_policies, payment_changes, reports,
};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{
    Append, Expected, Pool, Session, StoreError, Stored, append_all, read_stream,
};
use chase_sets_marketplace_listing_command_runner::attempt::fingerprint;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// `MAX_MARKETPLACE_RECOVERY_HISTORY_EVENTS`
pub const MOST: usize = 10_000;

const COMPLETED: &str = "marketplace.mutation-attempt.completed";
const NO_ORDER: &str = "That order ID isn't valid. Open the order and try again.";
/// What is said of an id no review has.
pub const NO_REVIEW: &str = "That review ID isn't valid. Open the review and try again.";
/// What is said of an id no listing has, where it is reported.
pub const NO_LISTING: &str = "That listing ID isn't valid. Open the listing and try again.";
/// What is said of an offer or a product by an id nothing has.
pub const NO_TARGET: &str = "What this is about has no name anything here has.";

/// A kind of change that can be sent again.
#[derive(Debug, Eq, PartialEq)]
pub struct Kind {
    /// `MarketplaceMutationKind`
    pub name: &'static str,
    /// What it is about: `marketplaceRecoveryTargetKind`.
    pub of: &'static str,
    /// What its result calls the id of what it made or changed.
    id: &'static str,
    /// What is said where no such thing has the id that was sent.
    invalid: &'static str,
}

pub static SUBMIT: Kind = Kind {
    name: "review.submit",
    of: "order",
    id: "reviewId",
    invalid: NO_ORDER,
};
pub static REPLY: Kind = Kind {
    name: "review.reply",
    of: "review",
    id: "reviewId",
    invalid: NO_REVIEW,
};
pub static REPORT: Kind = Kind {
    name: "review.report",
    of: "review",
    id: "reportId",
    invalid: NO_REVIEW,
};
pub static LISTING_REPORT: Kind = Kind {
    name: "listing.report",
    of: "listing",
    id: "reportId",
    invalid: NO_LISTING,
};
pub static OFFER_SUBMIT: Kind = Kind {
    name: "offer.submit",
    of: "product",
    id: "offerId",
    invalid: NO_TARGET,
};
pub static OFFER_PRICE: Kind = Kind {
    name: "offer.update-price",
    of: "offer",
    id: "offerId",
    invalid: NO_TARGET,
};
pub static OFFER_DECLINE: Kind = Kind {
    name: "offer.decline",
    of: "offer",
    id: "offerId",
    invalid: NO_TARGET,
};

pub static OFFER_ACCEPT: Kind = Kind {
    name: "offer.accept",
    of: "offer",
    id: "offerId",
    invalid: NO_TARGET,
};

/// A policy whose id is none is refused before it is looked for.
pub static OFFER_POLICY: Kind = Kind {
    name: "offer-policy.command",
    of: "offer-policy",
    id: "policyId",
    invalid: NO_TARGET,
};

/// There is one for each account, and the account's id is what it is about.
pub static OFFER_PAYMENT: Kind = Kind {
    name: "offer-payment-authorization.command",
    of: "offer-payment-authorization",
    id: "authorizationId",
    invalid: NO_TARGET,
};

/// Those whose name has a stream of its own.
pub static KINDS: [&Kind; 10] = [
    &OFFER_ACCEPT,
    &OFFER_SUBMIT,
    &OFFER_PRICE,
    &OFFER_DECLINE,
    &OFFER_POLICY,
    &OFFER_PAYMENT,
    &SUBMIT,
    &REPLY,
    &REPORT,
    &LISTING_REPORT,
];

/// Where an offer can stand: `offerPriceAttemptResultSchema`.
const STATUSES: [&str; 5] = ["draft", "submitted", "paused", "withdrawn", "accepted"];

/// `MarketplaceAttemptError`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Trouble {
    Unnamed,
    /// The name is of another change.
    Reused,
    /// The caller's own hash is of another change.
    Unmatched,
    /// The same as `Reused`, of a report, whose own event says so.
    ReportReused,
    HistoryIncomplete,
    ReportIncomplete,
    /// The same of the others who reported it.
    ReportsIncomplete,
    Unconfirmed,
}

impl Trouble {
    /// The code and the words of it.
    pub const fn told(self) -> (&'static str, &'static str) {
        match self {
            Self::Unnamed => (
                "invalid_attempt",
                "A valid Marketplace attempt identity is required.",
            ),
            Self::Reused => (
                "attempt_conflict",
                "Marketplace attempt identity was already used for a different command.",
            ),
            Self::Unmatched => (
                "attempt_conflict",
                "The Marketplace request hash does not match the command.",
            ),
            Self::ReportReused => (
                "attempt_conflict",
                "This reporter already used this report attempt with a different payload.",
            ),
            Self::HistoryIncomplete => (
                "history_incomplete",
                "Marketplace recovery history is incomplete.",
            ),
            Self::ReportIncomplete => (
                "history_incomplete",
                "Report history could not be confirmed.",
            ),
            Self::ReportsIncomplete => {
                ("history_incomplete", "Report threshold history is invalid.")
            }
            Self::Unconfirmed => (
                "history_incomplete",
                "Marketplace business outcome could not be confirmed.",
            ),
        }
    }
}

/// What a change came to.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Done {
    /// The review, the report, the offer or the policy.
    pub id: String,
    /// The reply, where the change made one.
    pub reply: Option<String>,
    /// Where the offer stands, where its price was changed.
    pub status: Option<&'static str>,
    /// All that is told of a policy, of how a buyer pays, of what reports of a listing come to or of an offer
    /// that is accepted, as the change left it.
    pub whole: Option<Value>,
    /// The version of the stream that was changed.
    pub version: i64,
}

impl Done {
    fn result(&self, kind: &Kind) -> Value {
        if let Some(whole) = &self.whole {
            return whole.clone();
        }
        let mut result = json!({ kind.id: self.id, "version": self.version });
        if let Some(reply) = &self.reply {
            result["replyId"] = json!(reply);
        }
        if let Some(status) = self.status {
            result["status"] = status.into();
        }
        result
    }

    /// A stored result. None for one that no command of its kind has.
    fn read(kind: &Kind, result: &Value) -> Option<Self> {
        let named = |name| {
            let id = result.get(name)?.as_str()?;
            (!id.is_empty()).then(|| id.to_owned())
        };
        let status = result.get("status").and_then(Value::as_str);
        let done = Self {
            id: named(kind.id)?,
            reply: named("replyId"),
            status: status
                .filter(|_| !kind.is_told_whole())
                .and_then(|status| STATUSES.into_iter().find(|known| *known == status)),
            whole: match kind.id {
                _ if *kind == LISTING_REPORT => reports::result(result),
                _ if *kind == OFFER_ACCEPT => offer_acceptance::stored(result),
                id if id == OFFER_POLICY.id => offer_policies::stored(result),
                id if id == OFFER_PAYMENT.id => payment_changes::stored(result),
                _ => None,
            },
            version: result.get("version")?.as_i64()?,
        };
        // A price that stood already changed nothing of the offer.
        let least = i64::from(kind.id != OFFER_SUBMIT.id && !kind.is_told_whole());
        let is_whole = done.reply.is_some() == (*kind == REPLY)
            && done.status.is_some() == (*kind == OFFER_PRICE)
            && done.whole.is_some() == kind.is_told_whole()
            && done.version >= least
            && done.result(kind) == *result;
        is_whole.then_some(done)
    }
}

/// A change by the name its caller gave it: `marketplaceAttemptBinding`.
#[derive(Clone, Debug)]
pub struct Attempt {
    kind: &'static Kind,
    account: String,
    target: String,
    fingerprint: String,
    /// The hash of what was asked for.
    request: String,
    /// The hash of the same as it was sent, by which an earlier release may have stored it.
    as_sent: Option<String>,
    /// The batch an offer is accepted in, and how many are in it, as they were sent.
    batch: [Value; 2],
}

/// `hashMarketplaceRequest`
pub fn hashed(value: &Value) -> String {
    sha256(&js::identity(value))
}

/// `canonicalReviewText`
fn trimmed(text: &Value) -> Value {
    match text {
        Value::String(text) => match js::trim(text) {
            "" => Value::Null,
            text => text.into(),
        },
        other => other.clone(),
    }
}

/// `marketplaceCanonicalRequest` of a kind, for what was asked for or what an event says of it. What is asked
/// of an offer comes as it is hashed.
pub fn request(kind: &Kind, data: &Value) -> Value {
    let words = |name: &str| trimmed(&data[name]);
    match kind.name {
        "review.submit" => json!({
            "orderId": data["orderId"],
            "subjectAccountId": data["subjectAccountId"],
            "rating": data["rating"],
            "feedback": words("feedback"),
        }),
        "review.reply" => json!({ "reviewId": data["reviewId"], "feedback": words("feedback") }),
        "review.report" | "listing.report" => json!({
            "targetId": data["targetId"],
            "reason": data["reason"],
            "details": words("details"),
        }),
        _ => data.clone(),
    }
}

/// `marketplaceMutationRecoveryResultSchema` of a change nothing is known of.
pub fn unknown(
    kind: &str,
    of: &str,
    fingerprint: &str,
    account: &str,
    target: &str,
    request: &str,
) -> Value {
    json!({
        "schemaVersion": 1,
        "mutationKind": kind,
        "attemptKeyFingerprint": fingerprint,
        "actorBinding": { "accountId": account },
        "target": { "kind": of, "id": target },
        "canonicalRequestHash": request,
        "ownerStatus": "not-observed",
    })
}

pub fn is_plain(text: &str, more: &[u8]) -> bool {
    let is_known = |one: u8| one.is_ascii_alphanumeric() || more.contains(&one);
    text.bytes().all(is_known)
}

/// `marketplaceAttemptIdSchema`: whether a change can have this name.
pub fn is_name(name: &str) -> bool {
    (22..=128).contains(&name.len()) && is_plain(name, b"_-")
}

/// `marketplaceAcceptanceKeySchema`: the name of an acceptance can also say which sale it is of.
fn is_acceptance_name(name: &str) -> bool {
    let is_part = |part: &str| {
        (1..=128).contains(&part.len()) && part.bytes().all(|one| one.is_ascii_graphic())
    };
    let parts: Vec<&str> = name.split(':').collect();
    let is_of_a_sale = match parts[..] {
        ["sell-confirm", sale, line, "selected" | "match", offer] => {
            [sale, line, offer].into_iter().all(is_part)
        }
        _ => false,
    };
    is_name(name) || is_of_a_sale
}

/// What an id can have besides letters and digits.
pub const OF_AN_ID: &[u8] = b"_:.,=|%-";

/// `normalizeId`: whether something can be stored under this id.
pub fn is_id(id: &str) -> bool {
    (1..=1024).contains(&id.len()) && is_plain(id, OF_AN_ID)
}

impl Kind {
    /// Whether its result is all that is told of what it changed.
    fn is_told_whole(&self) -> bool {
        [OFFER_POLICY.id, OFFER_PAYMENT.id].contains(&self.id)
            || [&LISTING_REPORT, &OFFER_ACCEPT].contains(&self)
    }

    /// Whether a change of this kind can have this name.
    pub fn takes(&self, name: &str) -> bool {
        match *self == OFFER_ACCEPT {
            true => is_acceptance_name(name),
            false => is_name(name),
        }
    }

    /// Refuses an id nothing it is about can have.
    pub fn check(&self, target: &str) -> Result<(), Stop> {
        match is_id(target) {
            true => Ok(()),
            false => Err(Stop::Refused(self.invalid)),
        }
    }
}

impl Attempt {
    /// `asked` has the fields that `request` takes for the kind.
    pub fn named(
        kind: &'static Kind,
        account: &str,
        target: &str,
        id: &str,
        asked: &Value,
    ) -> Result<Self, Stop> {
        Self::matching(kind, account, target, id, None, asked)
    }

    /// The same, where its caller may say what the hash of it is.
    pub fn matching(
        kind: &'static Kind,
        account: &str,
        target: &str,
        id: &str,
        hash: Option<&str>,
        asked: &Value,
    ) -> Result<Self, Stop> {
        if !kind.takes(id) {
            return Err(Stop::Attempt(Trouble::Unnamed));
        }
        let request = hashed(&request(kind, asked));
        if hash.is_some_and(|hash| hash != request) {
            return Err(Stop::Attempt(Trouble::Unmatched));
        }
        kind.check(target)?;
        Ok(Self {
            batch: ["acceptanceBatchId", "acceptanceBatchSize"].map(|name| asked[name].clone()),
            ..Self::sent(kind, account, target, id, request)
        })
    }

    /// One that was sent before, of which only the hash of what it asked for is said. Its name and what it is
    /// about are ones an attempt can have.
    pub fn sent(
        kind: &'static Kind,
        account: &str,
        target: &str,
        id: &str,
        request: String,
    ) -> Self {
        Self {
            kind,
            account: account.to_owned(),
            target: target.to_owned(),
            // The name of an acceptance is one for all accounts and offers.
            fingerprint: match *kind == OFFER_ACCEPT {
                true => sha256(id),
                false => fingerprint(account, kind.name, kind.of, target, id),
            },
            request,
            as_sent: None,
            batch: [Value::Null, Value::Null],
        }
    }

    /// Of a request whose names were sent with something around them.
    pub fn sent_as(self, asked: &Value) -> Self {
        Self {
            as_sent: Some(hashed(&request(self.kind, asked))),
            ..self
        }
    }

    pub fn kind(&self) -> &'static Kind {
        self.kind
    }

    pub fn account(&self) -> &str {
        &self.account
    }

    pub fn target(&self) -> &str {
        &self.target
    }

    /// `marketplaceAttemptStream`
    pub fn stream(&self) -> String {
        let of = match *self.kind == OFFER_ACCEPT {
            true => "offer-acceptance-attempt",
            false => "offer-attempt",
        };
        format!("marketplace.{of}-v1-{}", self.fingerprint)
    }

    /// What is stored of it before anything is known to have come of it.
    pub fn recovery(&self) -> Value {
        let Kind { name, of, .. } = self.kind;
        unknown(
            name,
            of,
            &self.fingerprint,
            &self.account,
            &self.target,
            &self.request,
        )
    }

    fn completed(&self, done: &Done) -> Value {
        let mut recovery = self.recovery();
        recovery["ownerStatus"] = "committed".into();
        recovery["ownerReceipt"] = json!({ "id": done.id, "version": done.version });
        let mut completed = json!({ "recovery": recovery, "result": done.result(self.kind) });
        if *self.kind == OFFER_ACCEPT {
            completed["acceptance"] =
                offer_acceptance::bound(&self.account, &self.request, &self.batch, done);
        }
        completed
    }

    /// What it came to when it was sent before. The answer names its event again, so that a read can wait
    /// for it.
    pub async fn read(&self, db: &Pool, maker: &Maker) -> Result<Option<Done>, Stop> {
        let mut session = db.session().await.map_err(Failed::from)?;
        let history = history(&mut session, &self.stream()).await?;
        let history = history.ok_or(Stop::Attempt(Trouble::HistoryIncomplete))?;
        if history.is_empty() {
            return Ok(None);
        }
        let done = self.first(&history).map_err(Stop::Attempt)?;
        if !self.is_proved(&mut session, &done).await? {
            return Err(Stop::Attempt(Trouble::Unconfirmed));
        }
        maker.commits.record(NAME, &history);
        Ok(Some(done))
    }

    /// What the one event of its stream says.
    pub fn first(&self, history: &[Stored]) -> Result<Done, Trouble> {
        let read = || {
            let [event] = history else { return None };
            let stored = &event.payload;
            let done = Done::read(self.kind, stored.get("result")?)?;
            let request = stored["recovery"]["canonicalRequestHash"].as_str()?;
            // The stream is of this name of this account's for this target, so only what was asked for can
            // be another. That of an acceptance is of the name alone.
            let is_accepting = *self.kind == OFFER_ACCEPT;
            let accepted = &stored["acceptance"];
            let target = stored["recovery"]["target"]["id"].as_str()?;
            let as_asked = Self {
                account: match is_accepting {
                    true => event.for_account_id.clone(),
                    false => self.account.clone(),
                },
                target: match is_accepting {
                    true => target.to_owned(),
                    false => self.target.clone(),
                },
                request: request.to_owned(),
                batch: ["batchId", "batchSize"].map(|name| accepted[name].clone()),
                ..self.clone()
            };
            let is_bound = !is_accepting || (is_id(target) && offer_acceptance::is_bound(accepted));
            let is_whole = is_bound
                && event.kind == COMPLETED
                && event.for_account_id == as_asked.account
                && is_hash(request)
                && *stored == as_asked.completed(&done);
            is_whole.then_some((done, as_asked))
        };
        let (done, first) = read().ok_or(Trouble::HistoryIncomplete)?;
        let is_same = first.account == self.account
            && first.target == self.target
            && (first.request == self.request || Some(first.request) == self.as_sent);
        if !is_same {
            return Err(Trouble::Reused);
        }
        Ok(done)
    }

    /// Whether the events of the change itself say the same: `validateReviewReportOutcome`. Of an offer, of
    /// a policy and of how a buyer pays they are not asked.
    pub async fn is_proved(&self, session: &mut Session, done: &Done) -> Result<bool, Stop> {
        if [&REPORT, &LISTING_REPORT].contains(&self.kind) {
            let told = reports::stored(session, self).await;
            return match told {
                Ok(report) => Ok(report
                    .is_some_and(|report| report.id == done.id && report.version == done.version)),
                Err(Stop::Failed(failed)) => Err(Stop::Failed(failed)),
                Err(_) => Ok(false),
            };
        }
        if self.kind.id == OFFER_SUBMIT.id || self.kind.is_told_whole() {
            return Ok(true);
        }
        let stream = format!("marketplace.review-{}", done.id);
        let events = history(session, &stream).await?;
        Ok(events.is_some_and(|events| self.is_told_by(&events, done)))
    }

    fn is_told_by(&self, events: &[Stored], done: &Done) -> bool {
        const SUBMITTED: &str = "marketplace.review.submitted";
        const REPLIED: &str = "marketplace.review.reply-submitted";
        let Some((origin, later)) = events.split_first() else {
            return false;
        };
        let first = &origin.payload;
        if origin.kind != SUBMITTED
            || later.iter().any(|event| event.kind == SUBMITTED)
            || first["reviewId"] != *done.id
            || done.version > events.len() as i64
        {
            return false;
        }
        if *self.kind == SUBMIT {
            return first["authorAccountId"] == *self.account
                && first["orderId"] == *self.target
                && origin.for_account_id == self.account
                && done.version == 1
                && hashed(&request(self.kind, first)) == self.request;
        }
        let mut replies = later.iter().filter(|event| event.kind == REPLIED);
        let (Some(reply), None) = (replies.next(), replies.next()) else {
            return false;
        };
        let asked = json!({ "reviewId": done.id, "feedback": reply.payload["feedback"] });
        done.id == self.target
            && first["subjectAccountId"] == *self.account
            && reply.for_account_id == self.account
            && reply.payload["replyId"].as_str() == done.reply.as_deref()
            && reply.version == done.version
            && hashed(&request(self.kind, &asked)) == self.request
    }

    /// Stores a change with its name: `commit`. Where another send of it was first, what that one came to is
    /// told, and nothing is stored.
    pub async fn commit(
        &self,
        db: &Pool,
        maker: &Maker,
        change: &[Append<'_>],
        done: Done,
    ) -> Result<Done, Stop> {
        let stream = self.stream();
        let own = [event(COMPLETED, self.completed(&done))];
        let mut appends = change.to_vec();
        appends.push(Append {
            stream: &stream,
            expected: Expected::Version(0),
            context: &maker.context,
            events: &own,
        });
        let stored = {
            let mut session = db.session().await.map_err(Failed::from)?;
            append_all(&mut session, &appends).await
        };
        match stored {
            Ok(stored) => {
                // The name comes first in what the answer says was stored, and then the rest as it was.
                let (change, own) = stored.split_at(change.len());
                for stored in own.iter().chain(change) {
                    maker.commits.record(NAME, stored);
                }
                Ok(done)
            }
            Err(StoreError::Conflict) => {
                let first = self.read(db, maker).await?;
                first.ok_or(Stop::Overtaken)
            }
            Err(error) => Err(error.into()),
        }
    }
}

/// `readMarketplaceRecoveryHistory`: every event of a stream. None where they cannot be understood.
pub async fn history(session: &mut Session, stream: &str) -> Result<Option<Vec<Stored>>, Failed> {
    match read_stream(session, stream, MOST).await {
        Ok(history) => Ok(Some(history)),
        Err(StoreError::History | StoreError::TooLong) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub const ACCOUNT: &str = "acc_1";
    pub const NAMED: &str = "a_name_of_22_characters";

    const REVIEW: &str = "rev_1";
    const ORDER: &str = "ord_1";
    const STREAM: &str = "marketplace.offer-attempt-v1-bdf5b3f1ac3207e1db45ff53fb047f5f916fa82a04076d8b94dcce50bcf4f951";
    const REQUEST: &str = "98cc804da9c2b705c2fbff02c3328abcf27e9d9d78815739e47f10c0e22722d0";

    fn written(feedback: &str) -> Value {
        json!({ "orderId": ORDER, "subjectAccountId": "acc_2", "rating": 5, "feedback": feedback })
    }

    fn submitting(feedback: &str) -> Attempt {
        Attempt::named(&SUBMIT, ACCOUNT, ORDER, NAMED, &written(feedback)).unwrap()
    }

    fn replying(feedback: &str) -> Attempt {
        let asked = json!({ "reviewId": REVIEW, "feedback": feedback });
        Attempt::named(&REPLY, ACCOUNT, REVIEW, NAMED, &asked).unwrap()
    }

    fn done(reply: Option<&str>, version: i64) -> Done {
        Done {
            id: REVIEW.into(),
            reply: reply.map(str::to_owned),
            version,
            ..Done::default()
        }
    }

    fn stored(kind: &str, version: i64, account: &str, payload: Value) -> Stored {
        Stored {
            id: format!("evt_{version}"),
            version,
            position: version,
            kind: kind.into(),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: account.into(),
        }
    }

    /// The hashes are those the TypeScript makes of the same.
    #[test]
    fn a_name_and_a_request_are_hashed_as_the_typescript_hashes_them() {
        let attempt = submitting(" Fast. ");
        assert_eq!(attempt.stream(), STREAM);
        assert_eq!(attempt.request, REQUEST);
        assert_eq!(submitting("Fast.").request, REQUEST);
        assert_ne!(submitting("Slow.").request, REQUEST);
        let empty = json!({ "reviewId": "r", "feedback": " " });
        assert_eq!(request(&REPLY, &empty)["feedback"], Value::Null);
    }

    #[test]
    fn a_name_is_long_enough_that_nobody_guesses_it() {
        let named = |id: &str, target: &str| {
            Attempt::named(&REPLY, ACCOUNT, target, id, &json!({})).map(|_| ())
        };
        for id in ["", "short", &"a".repeat(129), "a_name_of_22_character "] {
            assert_eq!(
                named(id, REVIEW),
                Err(Stop::Attempt(Trouble::Unnamed)),
                "{id}"
            );
        }
        for target in ["", "a b", "a/b", &"a".repeat(1025), "a\u{0}"] {
            assert_eq!(
                named(NAMED, target),
                Err(Stop::Refused(NO_REVIEW)),
                "{target}"
            );
        }
        assert_eq!(named(NAMED, "a_:.,=|%-9"), Ok(()));
    }

    #[test]
    fn what_an_attempt_came_to_is_read_from_its_one_event() {
        let attempt = submitting("Fast.");
        let done = done(None, 1);
        let event = stored(COMPLETED, 1, ACCOUNT, attempt.completed(&done));
        let of = |attempt: &Attempt, event: &Stored| attempt.first(std::slice::from_ref(event));
        assert_eq!(of(&attempt, &event), Ok(done));
        assert_eq!(of(&submitting("Slow."), &event), Err(Trouble::Reused));
        assert_eq!(
            attempt.first(&[event.clone(), event.clone()]),
            Err(Trouble::HistoryIncomplete)
        );
        for (part, name, value) in [
            ("result", "version", json!(0)),
            ("result", "version", json!(2)),
            ("result", "replyId", json!("rvr_1")),
            ("result", "reviewId", json!("")),
            ("recovery", "canonicalRequestHash", json!("x")),
            ("recovery", "ownerStatus", json!("prepared")),
            (
                "recovery",
                "target",
                json!({ "kind": "review", "id": ORDER }),
            ),
        ] {
            let mut event = event.clone();
            event.payload[part][name] = value;
            assert_eq!(
                of(&attempt, &event),
                Err(Trouble::HistoryIncomplete),
                "{name}"
            );
        }
        let another = stored(COMPLETED, 1, "acc_9", event.payload.clone());
        assert_eq!(of(&attempt, &another), Err(Trouble::HistoryIncomplete));
        let another = stored("marketplace.review.submitted", 1, ACCOUNT, event.payload);
        assert_eq!(of(&attempt, &another), Err(Trouble::HistoryIncomplete));
    }

    /// The review itself has always been stored without what is around the names.
    #[test]
    fn an_attempt_stored_as_it_was_sent_is_still_the_same() {
        let mut spaced = written("Fast.");
        spaced["orderId"] = format!(" {ORDER}\n").into();
        let earlier = Attempt::named(&SUBMIT, ACCOUNT, ORDER, NAMED, &spaced).unwrap();
        let done = done(None, 1);
        let event = stored(COMPLETED, 1, ACCOUNT, earlier.completed(&done));
        let of = |attempt: Attempt| attempt.first(std::slice::from_ref(&event));
        assert_eq!(of(submitting("Fast.").sent_as(&spaced)), Ok(done));
        assert_eq!(of(submitting("Fast.")), Err(Trouble::Reused));
        spaced["rating"] = 4.into();
        let other = submitting("Fast.").sent_as(&spaced);
        assert_eq!(of(other), Err(Trouble::Reused));
    }

    #[test]
    fn a_review_proves_the_attempt_that_wrote_it() {
        let attempt = submitting("Fast.");
        let mut origin = written("Fast.");
        origin["reviewId"] = REVIEW.into();
        origin["authorAccountId"] = ACCOUNT.into();
        let submitted = |account, payload: &Value| {
            stored("marketplace.review.submitted", 1, account, payload.clone())
        };
        let is_told = |events: &[Stored]| attempt.is_told_by(events, &done(None, 1));
        assert!(is_told(&[submitted(ACCOUNT, &origin)]));
        assert!(!is_told(&[]));
        assert!(!is_told(&[submitted("acc_9", &origin)]));
        let twice = [submitted(ACCOUNT, &origin), submitted(ACCOUNT, &origin)];
        assert!(!is_told(&twice));
        for name in ["reviewId", "orderId", "authorAccountId", "feedback"] {
            let mut origin = origin.clone();
            origin[name] = "another".into();
            assert!(!is_told(&[submitted(ACCOUNT, &origin)]), "{name}");
        }
    }

    #[test]
    fn a_reply_proves_the_attempt_that_made_it() {
        let attempt = replying("Thanks.");
        let origin = json!({ "reviewId": REVIEW, "subjectAccountId": ACCOUNT });
        let origin = stored("marketplace.review.submitted", 1, "acc_2", origin);
        let reply = json!({ "reviewId": REVIEW, "replyId": "rvr_1", "feedback": "Thanks." });
        let reply = stored("marketplace.review.reply-submitted", 2, ACCOUNT, reply);
        let told = |events: &[Stored], done: &Done| attempt.is_told_by(events, done);
        let events = [origin.clone(), reply.clone()];
        assert!(told(&events, &done(Some("rvr_1"), 2)));
        assert!(!told(&events, &done(Some("rvr_2"), 2)));
        assert!(!told(&events, &done(Some("rvr_1"), 1)));
        assert!(!told(&events, &done(Some("rvr_1"), 3)));
        assert!(!told(&events[..1], &done(Some("rvr_1"), 1)));
        let twice = [origin, reply.clone(), reply];
        assert!(!told(&twice, &done(Some("rvr_1"), 2)));
    }
}
