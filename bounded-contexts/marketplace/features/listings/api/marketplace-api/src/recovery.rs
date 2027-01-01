//! What became of a change whose caller lost the answer, by the name the caller gave it: `route.ts` and
//! `lookup.ts` of `mutation-recovery`, and `createListingMutationLookup` of `listing-attempt.ts`. Nothing is
//! stored here, and what another account sent under the name is told as if nobody had sent it.

use crate::{
    NAME,
    attempts::{self, KINDS, Kind, Trouble, is_id},
    batches::is_hash,
    commands::{self, Misnamed},
    refused, streams,
};
use chase_sets_api_mounts::{Answer, Query};
use chase_sets_event_store::{Pool, Stored};
use chase_sets_marketplace_listing_command_runner::attempt::{Attempt, Key, Mutation, listing_id};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// The most of a target or of a listing's id that is looked at.
const LONGEST: usize = 1024;
const CREATE: &str = "listing.create";

/// A kind of change, as its caller names it: `marketplaceMutationKindSchema`.
#[derive(Clone, Copy)]
pub enum Sent {
    /// Its name has a stream of its own.
    Named(&'static Kind),
    /// Its name is kept in the events of what it changed.
    Stamped(&'static Mutation),
}

/// Who may ask what became of a change is who may send it: `refuseOfferAttemptAccess`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Whose {
    /// An offer that is made.
    Submitter,
    /// An offer that is answered.
    Seller,
    /// A buyer's own offers.
    Buyer,
    /// Every account.
    Anyone,
}

/// What is found under a name.
#[derive(Debug, PartialEq)]
enum Found {
    Nothing,
    /// The name is of another request.
    Another,
    /// Nobody can say.
    Unknown,
    /// What it came to, and the event that says so.
    Done(Value, Box<Stored>),
}

impl Sent {
    pub fn asked(query: &Query) -> Option<Self> {
        let kind = query.get("kind")?;
        let named = KINDS.into_iter().find(|known| known.name == kind);
        let stamped = || Mutation::named(kind).map(Self::Stamped);
        named.map(Self::Named).or_else(stamped)
    }

    pub fn whose(self) -> Whose {
        match self {
            Self::Named(kind) => match kind.name {
                "offer.submit" => Whose::Submitter,
                "offer.accept" | "offer.decline" => Whose::Seller,
                "offer.update-price"
                | "offer-policy.command"
                | "offer-payment-authorization.command" => Whose::Buyer,
                _ => Whose::Anyone,
            },
            Self::Stamped(_) => Whose::Anyone,
        }
    }

    /// Whether another request under the same name is told as one. Of the others it is told that there is
    /// nothing.
    fn tells_another(self) -> bool {
        match self {
            Self::Named(kind) => {
                kind.name.starts_with("review.")
                    || [&attempts::LISTING_REPORT, &attempts::OFFER_PAYMENT].contains(&kind)
            }
            Self::Stamped(_) => false,
        }
    }
}

/// `GET /mutation-attempts/{attemptId}`, for a caller who may ask it.
pub async fn single(
    db: &Pool,
    account: &str,
    id: &str,
    sent: Option<Sent>,
    query: &Query,
) -> Answer {
    let target = query.get("target").unwrap_or_default();
    let is_payment = matches!(sent, Some(Sent::Named(kind)) if *kind == attempts::OFFER_PAYMENT);
    if is_payment && !target.is_empty() && target != account {
        return refused(StatusCode::NOT_FOUND, "not_found");
    }
    let hash = query.get("requestHash").filter(|hash| is_hash(hash));
    // Only a listing that is made can be asked for at an id, and whoever did says that here too.
    let is_made = matches!(sent, Some(Sent::Stamped(change)) if change.kind() == CREATE);
    let listing = query.get("listingId").filter(|_| is_made).map(js::trim);
    let listing = listing.filter(|listing| !listing.is_empty());
    let is_short = |text: &str| js::length(text) <= LONGEST;
    let is_right = !target.is_empty() && is_short(target) && listing.is_none_or(is_short);
    let told = match (sent, hash) {
        (Some(sent), Some(hash)) if is_right && is_id(account) => {
            became(db, account, sent, id, (target, listing), hash).await
        }
        _ => None,
    };
    let Some((mut told, found)) = told else {
        return refused(StatusCode::BAD_REQUEST, "invalid_attempt");
    };
    let mut committed = None;
    match found {
        Found::Nothing => {}
        Found::Another => told["ownerStatus"] = "conflict".into(),
        Found::Unknown => {
            told["ownerStatus"] = "ambiguous".into();
            told["reason"] = "history-incomplete".into();
        }
        Found::Done(receipt, last) => {
            told["ownerStatus"] = "committed".into();
            told["ownerReceipt"] = receipt;
            committed = Some(*last);
        }
    }
    // This question stores nothing. It names the commit that the change's own answer named.
    Answer::ok(told).telling(NAME, committed.as_slice())
}

/// What is told of a change before anything is known of it, and what is found. None for a name or a target
/// no change of the kind has.
async fn became(
    db: &Pool,
    account: &str,
    sent: Sent,
    id: &str,
    (target, listing): (&str, Option<&str>),
    hash: &str,
) -> Option<(Value, Found)> {
    match sent {
        Sent::Named(kind) => {
            if !kind.takes(id) || !is_id(target) {
                return None;
            }
            let attempt = attempts::Attempt::sent(kind, account, target, id, hash.to_owned());
            let found = named(db, sent, &attempt).await;
            Some((attempt.recovery(), found))
        }
        Sent::Stamped(mutation) => {
            // What is asked of a seller is of the caller's own account, whatever is named.
            let target = match mutation.target() {
                "seller" => account,
                _ => target,
            };
            let attempt = Attempt::sent(mutation, account, id, target, hash)?;
            let (fingerprint, request) = attempt.hashes();
            let (kind, of) = (mutation.kind(), mutation.target());
            let told = attempts::unknown(kind, of, fingerprint, account, target, request);
            let (stream, changed) = owner(mutation, account, id, (target, listing))?;
            Some((told, stamped(db, &stream, &changed, &attempt).await))
        }
    }
}

/// `ownerStream` of a change, and the id its receipt has. A listing that is made has the id it was asked for at, or
/// the one that the name of its request gives.
fn owner(
    mutation: &Mutation,
    account: &str,
    id: &str,
    (target, listing): (&str, Option<&str>),
) -> Option<(String, String)> {
    Some(match mutation.kind() {
        "seller.order-capacity" => (
            format!("marketplace.seller-order-capacity-{account}"),
            account.to_owned(),
        ),
        "seller.availability" | "seller.away" => (
            format!("marketplace.seller-listing-availability-{account}"),
            account.to_owned(),
        ),
        kind => {
            let listing = match (kind, listing) {
                (CREATE, Some(listing)) => listing.to_owned(),
                (CREATE, None) => listing_id(account, &Key::given(id)?),
                _ => target.to_owned(),
            };
            (format!("marketplace.listing-{listing}"), listing)
        }
    })
}

/// A database that fails is a history nobody can read, as in the TypeScript.
async fn named(db: &Pool, sent: Sent, attempt: &attempts::Attempt) -> Found {
    let Ok(mut session) = db.session().await else {
        return Found::Unknown;
    };
    let history = attempts::history(&mut session, &attempt.stream()).await;
    let Ok(Some(mut history)) = history else {
        return Found::Unknown;
    };
    let is_other = |event: &Stored| event.for_account_id != attempt.account();
    if history.is_empty() || history.iter().any(is_other) {
        return Found::Nothing;
    }
    let done = match attempt.first(&history) {
        Ok(done) => done,
        Err(Trouble::Reused) if sent.tells_another() => return Found::Another,
        Err(Trouble::Reused) => return Found::Nothing,
        Err(_) => return Found::Unknown,
    };
    match (attempt.is_proved(&mut session, &done).await, history.pop()) {
        (Ok(true), Some(last)) => Found::Done(
            json!({ "id": done.id, "version": done.version }),
            last.into(),
        ),
        _ => Found::Unknown,
    }
}

/// Why a change that was made is not shown to have been made under its name.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Unproven {
    /// Nothing is stored under the name, so it was made in another way.
    Elsewhere,
    /// Nobody can say.
    Unread,
}

/// What a change that has a stream of its own stored last, for a context that asked for it.
pub async fn stored(db: &Pool, attempt: &attempts::Attempt) -> Result<Stored, Unproven> {
    match named(db, Sent::Named(attempt.kind()), attempt).await {
        Found::Done(_, last) => Ok(*last),
        Found::Nothing => Err(Unproven::Elsewhere),
        Found::Another | Found::Unknown => Err(Unproven::Unread),
    }
}

async fn stamped(db: &Pool, stream: &str, changed: &str, attempt: &Attempt) -> Found {
    let Ok(history) = streams::whole(db, stream, None).await else {
        return Found::Unknown;
    };
    match commands::receipt(attempt, &history) {
        Ok(Some(last)) => {
            let receipt = json!({ "id": changed, "version": last.version });
            Found::Done(receipt, last.into())
        }
        Ok(None) | Err(Misnamed::Conflict) => Found::Nothing,
        Err(_) => Found::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Limits;
    use std::time::Duration;

    const ACCOUNT: &str = "acc_1";
    const NAMED: &str = "a_name_of_22_characters";

    fn hash() -> String {
        "0".repeat(64)
    }

    /// Over a database that never answers, where what can be looked for is `ambiguous`.
    async fn told(id: &str, query: &str) -> (u16, Value) {
        let limits = Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let db = Pool::new("postgresql://nowhere.invalid/none", limits);
        let query = Query::parse(Some(query));
        let answer = single(&db, ACCOUNT, id, Sent::asked(&query), &query).await;
        assert!(answer.headers.is_empty());
        (answer.status.as_u16(), answer.body)
    }

    #[tokio::test]
    async fn what_was_asked_for_is_told_when_nobody_can_say_what_became_of_it() {
        let query = format!("kind=review.submit&target=ord_1&requestHash={}", hash());
        let (status, body) = told(NAMED, &query).await;
        assert_eq!(status, 200);
        assert_eq!(body["ownerStatus"], "ambiguous");
        assert_eq!(body["reason"], "history-incomplete");
        assert_eq!(body["target"], json!({ "kind": "order", "id": "ord_1" }));
        assert_eq!(body["actorBinding"], json!({ "accountId": ACCOUNT }));
        assert_eq!(body["canonicalRequestHash"], hash());
        // What a seller sets is of the account, whatever is named.
        let query = format!("kind=seller.away&target=a%20b&requestHash={}", hash());
        let (status, body) = told(NAMED, &query).await;
        assert_eq!(status, 200);
        assert_eq!(body["target"], json!({ "kind": "seller", "id": ACCOUNT }));
    }

    #[tokio::test]
    async fn a_name_a_target_and_a_hash_are_ones_a_change_can_have() {
        let engine = "repricing:rule_1:1";
        let long = format!("repricing:{}", "a".repeat(503));
        let sale = "sell-confirm:sale_1:line_1:match:off_1";
        for (id, kind, target, status) in [
            (NAMED, "listing.create", "inv_1", 200),
            (NAMED, "listing.pause", "a", 200),
            (NAMED, "listing.pause", "a%20b", 400),
            (NAMED, "listing.pause", "", 400),
            (NAMED, "offer.decline", "a%20b", 400),
            (NAMED, "listing.remove", "lst_1", 400),
            (NAMED, "", "lst_1", 400),
            ("short", "listing.pause", "lst_1", 400),
            ("short", "review.reply", "rev_1", 400),
            // Only a price is ever named by the engine, and only an acceptance by its sale.
            (engine, "listing.update-price", "lst_1", 200),
            (engine, "listing.pause", "lst_1", 400),
            (engine, "offer.update-price", "off_1", 400),
            (&long, "listing.update-price", "lst_1", 400),
            (sale, "offer.accept", "off_1", 200),
            (sale, "offer.decline", "off_1", 400),
        ] {
            let query = format!("kind={kind}&target={target}&requestHash={}", hash());
            let (told, body) = told(id, &query).await;
            assert_eq!(told, status, "{id} {kind} {target}");
            let refused = json!({ "error": { "code": "invalid_attempt" } });
            assert!(status == 200 || body == refused, "{id} {kind} {target}");
        }
        for (length, status) in [(LONGEST, 200), (LONGEST + 1, 400)] {
            let (target, hash) = ("a".repeat(length), hash());
            let query = format!("kind=seller.away&target={target}&requestHash={hash}");
            assert_eq!(told(NAMED, &query).await.0, status, "{length}");
        }
        for hash in ["", "0", &"A".repeat(64)] {
            let query = format!("kind=listing.pause&target=lst_1&requestHash={hash}");
            assert_eq!(told(NAMED, &query).await.0, 400, "{hash}");
        }
        assert_eq!(told(NAMED, "kind=listing.pause&target=lst_1").await.0, 400);
    }

    #[tokio::test]
    async fn a_listing_is_looked_for_at_the_id_it_was_asked_for_at() {
        let create = Mutation::named(CREATE).unwrap();
        let of = |mutation, listing| owner(mutation, ACCOUNT, NAMED, ("inv_1", listing)).unwrap();
        let (stream, changed) = of(create, Some("lst_own"));
        assert_eq!(
            (&*stream, &*changed),
            ("marketplace.listing-lst_own", "lst_own")
        );
        let given = listing_id(ACCOUNT, &Key::given(NAMED).unwrap());
        assert_eq!(of(create, None).1, given);
        // No other change is asked for at one.
        let pause = Mutation::named("listing.pause").unwrap();
        assert_eq!(of(pause, None).1, "inv_1");
        for (kind, length, status) in [
            (CREATE, LONGEST, 200),
            (CREATE, LONGEST + 1, 400),
            ("listing.pause", LONGEST + 1, 200),
        ] {
            let listing = format!("%20{}%20", "a".repeat(length));
            let hash = hash();
            let query = format!("kind={kind}&target=one_1&requestHash={hash}&listingId={listing}");
            assert_eq!(told(NAMED, &query).await.0, status, "{kind} {length}");
        }
    }

    /// Before the rest of it is looked at.
    #[tokio::test]
    async fn how_another_account_pays_is_not_found() {
        let kind = "kind=offer-payment-authorization.command";
        let missing = json!({ "error": { "code": "not_found" } });
        let other = format!("{kind}&target=acc_2");
        assert_eq!(told("short", &other).await, (404, missing));
        assert_eq!(told("short", kind).await.0, 400);
        let own = format!("{kind}&target={ACCOUNT}&requestHash={}", hash());
        assert_eq!(told(NAMED, &own).await.0, 200);
    }
}
