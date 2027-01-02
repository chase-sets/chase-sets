//! `POST /payouts`: `requestPayout` of `payouts/api/payout-request-lifecycle.ts`. Whether the seller may be paid out is
//! looked at first. Then the payout is stored together with what it takes from the wallet, and only then is Stripe
//! asked: for a transfer to the seller's account, and for a payout from there to their bank.
//!
//! Each step is on record before the next one begins, so a check of the workers can finish what stops in between. No
//! connection to the database waits for Stripe.

use crate::{
    Stop, cents, milliseconds,
    payouts::{self, Funds},
    preview::{self, Bounds, COOLING, FIELD, Fee},
    readiness::{self, Readiness},
    refused,
    reported::{Books, Counted, Fall, Own, TRIES, Trouble, Write, own, succeeded, undone},
    setup::{self, Seller},
    signals::Signal,
    snapshot::Snapshot,
    wallet,
};
use chase_sets_api_mounts::{Answer, Failed, money};
use chase_sets_event_store::{DbError, Param, Session, StoreError, Type, column, create_id, now};
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::{
    payout::{Debit, Unpaid},
    signed_cents, stream,
};
use chase_sets_settlement_payout_check_runner::{
    Cause, Event, Failure, Payout, Status, UNSENT, USD, payout_stream,
    records::{Kind, Order},
    refusal, sql,
};
use chase_sets_settlement_payout_policy_windows::Policy;
use chase_sets_settlement_payout_runner::{REQUESTED, display_reference};
use chase_sets_stripe::payouts::{Made, Sending, Unmade};
use http::StatusCode;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// `MAX_PAYOUT_IDEMPOTENCY_KEY_LENGTH`
const LONGEST_KEY: usize = 255;
/// How long the renewal of a hold may take: what is left of it has to be enough for what Stripe is asked next
/// (`PROVIDER_REQUESTS_AFTER_RENEWAL_MS`).
const RENEWAL: Duration = Duration::from_secs(90);
/// How long a request may take to find out whether its payout was stored, and how long it waits before it looks a
/// second time, which doubles each time.
const SETTLING: Duration = Duration::from_secs(5);
const AGAIN: Duration = Duration::from_millis(100);

const STALE: &str = "Payout setup status must be refreshed before requesting a payout.";
const UNSTORED: &str =
    "Your payout wasn't requested, and nothing was taken from your balance. Try again.";
/// The code and the words where nobody could say where payouts go: `PayoutDestinationUnavailableError`. Nothing was
/// started, so the same request can be sent again.
pub const UNCHECKED: (&str, &str) = (
    "payout_destination_unavailable",
    "We can't check where your payouts go right now, so we didn't start this one. Try again in a few minutes, \
    and contact support if it keeps happening.",
);

/// `findPayoutRequestIdempotency`
const KNOWN: &str = "SELECT payout_id, requested_amount::text FROM settlement_payout_request_idempotency \
    WHERE account_id = $1 AND idempotency_key = $2";

/// `reservePayoutRequestIdempotency`: the payout that has the key, and whether that is this one.
const RESERVE: &str = "INSERT INTO settlement_payout_request_idempotency AS reservation \
        (account_id, idempotency_key, payout_id, requested_amount, currency_code, created_at) \
    VALUES ($1, $2, $3, $4::text::numeric, $5, $6::text::timestamptz) \
    ON CONFLICT (account_id, idempotency_key) DO UPDATE SET idempotency_key = reservation.idempotency_key \
    RETURNING payout_id, requested_amount::text, xmax = 0";

/// Whoever stores a payout and whoever gives its key back locks the row of the key first (`payout-request-commit.ts`),
/// so whichever comes first decides.
const LOCK: &str = "SELECT payout_id FROM settlement_payout_request_idempotency \
    WHERE account_id = $1 AND idempotency_key = $2 AND payout_id = $3 FOR UPDATE";

/// `releaseUncommittedPayoutRequestIdempotency`: a key whose payout was never stored is free again.
const FREE: &str = "DELETE FROM settlement_payout_request_idempotency \
    WHERE account_id = $1 AND idempotency_key = $2 AND payout_id = $3 \
    AND NOT EXISTS (SELECT 1 FROM event_store_events AS appended WHERE appended.stream_id = $4)";

/// What a seller asks for.
#[derive(Debug, PartialEq, Eq)]
pub struct Asked {
    amount: String,
    destination: Option<String>,
    note: Option<String>,
    email: Option<String>,
    key: Option<String>,
}

impl Asked {
    /// A body that the TypeScript cannot read an amount from is a failure there, and no refusal.
    pub fn read(body: &Value, key: Option<&str>) -> Result<Self, Stop> {
        if body.is_null() {
            return Err(Failed("a body that is null".into()).into());
        }
        let Ok(amount) = preview::given(body) else {
            return Err(Failed("an amount that is no text".into()).into());
        };
        let text = |name: &str| body.get(name)?.as_str().map(str::to_owned);
        let asked = Self {
            amount,
            destination: text("destinationReference"),
            note: text("note"),
            email: text("notificationEmail"),
            key: key
                .map(js::trim)
                .filter(|key| !key.is_empty())
                .map(str::to_owned),
        };
        if asked
            .key
            .as_ref()
            .is_some_and(|key| js::length(key) > LONGEST_KEY)
        {
            return Err(refused("Idempotency key is too long."));
        }
        Ok(asked)
    }

    /// `settlement.payout.requested`
    fn event(&self, id: &str, account: &str, amount: i64, fee: i64, at: &str) -> Event {
        let said = |text: &Option<String>| {
            let text = text.as_deref().map(js::trim);
            text.filter(|text| !text.is_empty()).map(str::to_owned)
        };
        let requested = money::amount(amount);
        let payload = json!({
            "payoutId": id,
            "accountId": account,
            "amount": requested,
            "requestedAmount": requested,
            "feeAmount": money::amount(fee),
            "netAmount": money::amount(amount - fee),
            "currencyCode": USD,
            "destinationReference": said(&self.destination),
            "note": said(&self.note),
            "notificationEmail": said(&self.email),
            "requestedAt": at,
        });
        (REQUESTED, payload)
    }
}

/// `assertPayoutAmountWithinPolicy`, in cents.
fn within(amount: &str, bounds: &Bounds) -> Result<i64, Stop> {
    let amount = cents(amount, FIELD, false).map_err(|why| refused(&why))?;
    let told = |limit: i64| format!("{} USD.", money::amount(limit));
    if amount < bounds.least {
        return Err(refused(&format!(
            "{FIELD} must be at least {}",
            told(bounds.least)
        )));
    }
    if amount > bounds.most {
        return Err(refused(&format!(
            "{FIELD} cannot exceed {}",
            told(bounds.most)
        )));
    }
    Ok(amount)
}

/// The amount that the row of a key is made with, in cents, and nothing that is more than the row can hold
/// (`LARGEST_KEPT_AMOUNT`): that is the most an amount of money can be. What a policy allows is looked at later.
fn to_keep(amount: &str) -> Result<i64, Stop> {
    cents(amount, FIELD, false).map_err(|why| refused(&why))
}

/// What the wallet says to a payout of so many cents.
fn covered(funds: &Funds, amount: i64) -> Result<(), Stop> {
    let is_short = funds.available < amount;
    let why = if funds.is_negative()? {
        "Negative balance must be recovered before requesting payout."
    } else if funds.on_hold > 0 {
        "Open support requests must be resolved before requesting this payout."
    } else if funds.set_aside > 0 && is_short {
        Unpaid::Reserved.told()
    } else if is_short {
        Unpaid::Low.told()
    } else {
        return Ok(());
    };
    Err(refused(why))
}

/// Why a payout account cannot be paid to: its kind, and what the seller is told.
fn unready(
    readiness: &Readiness,
    today: i64,
) -> Result<Option<(&'static str, &'static str)>, DbError> {
    Ok(if !readiness.is_ready() {
        Some((
            "setup_incomplete",
            "Payout setup must be complete before requesting payouts.",
        ))
    } else if !readiness.has_provider_account() {
        Some((
            "missing_provider_account",
            "Payout setup must include a provider account.",
        ))
    } else if readiness.is_stale(today)? {
        Some(("setup_stale", STALE))
    } else if readiness.has_missing_requirements() {
        Some((
            "requirements_open",
            "Payout setup requirements must be resolved before requesting a payout.",
        ))
    } else {
        None
    })
}

impl From<Trouble> for Stop {
    fn from(trouble: Trouble) -> Self {
        Failed(trouble.reason().into()).into()
    }
}

/// Why a write was not taken: before the end of its transaction was asked for, or after, or at the key.
enum Unput {
    Before(Trouble),
    After(Trouble),
}

/// The answer to a request that failed here. It is no refusal: whoever takes it for one asks again under another key,
/// and may be paid twice.
pub fn unconfirmed(why: &Failed, key: Option<&str>) -> Answer {
    tracing::error!(%why, "A payout request could not be confirmed.");
    let next = if key.is_some_and(|key| !js::trim(key).is_empty()) {
        " If you send this request again, use the same idempotency key."
    } else {
        ""
    };
    let message = format!(
        "We couldn't confirm your payout request, but it may have gone through. A new payout can take a few minutes \
        to show. Check your payouts before you request another, or contact support.{next}"
    );
    Answer::error(
        StatusCode::SERVICE_UNAVAILABLE,
        "payout_request_unconfirmed",
        &message,
    )
}

/// A request that nothing stands in the way of.
struct Request<'a> {
    asked: &'a Asked,
    id: &'a str,
    /// In cents.
    amount: i64,
    fees: &'a Value,
    at: &'a str,
}

/// A payout that fails before Stripe has made all of it. The wallet is told the same reason.
fn unsent<'a>(failure: &Failure<'a>, at: &'a str, attempt: Option<&'a str>) -> Fall<'a> {
    Fall {
        failure: *failure,
        words: failure.reason,
        at,
        attempt,
    }
}

/// What a payout takes from its wallet: what is sent, and then the fee where there is one.
fn debits(id: &str, note: Option<&str>, sent: i64, fee: i64) -> Vec<Debit> {
    let reference = display_reference(id);
    let words = note.map_or_else(|| format!("Payout {reference}"), str::to_owned);
    let mut debits = vec![Debit {
        entry: format!("led_payout_{id}"),
        kind: "payout",
        cents: sent,
        description: words,
    }];
    if fee > 0 {
        debits.push(Debit {
            entry: format!("led_payout_fee_{id}"),
            kind: "fee",
            cents: fee,
            description: format!("Payout fee for {reference}"),
        });
    }
    debits
}

/// A seller who asks for a payout.
pub struct Requester<'a> {
    pub seller: Seller<'a>,
    /// The same database and Stripe, and the seller's own name.
    pub books: Books<'a>,
}

impl Requester<'_> {
    /// The payout as it is once Stripe was asked for it, or the one that the same key asked for before.
    pub async fn request(&self, asked: &Asked) -> Result<Answer, Stop> {
        let shown = self.requested(asked).await?;
        let (version, status) = (shown.version, shown.status().to_owned());
        let payout = crate::seller::payout(shown.page());
        let told = json!({
            "id": payout["payout_id"],
            "version": version,
            "status": status,
            "payout": payout,
        });
        Ok(Answer::new(StatusCode::CREATED, told))
    }

    /// The key is taken before anything is looked at that can change. Whoever finds it taken, and its payout not stored,
    /// goes on with that payout, so the requests with one key store one at most. Any of them may be refused, which gives
    /// the key back first: from then on none of them can store that payout, and whoever takes the key next is paid anew.
    async fn requested(&self, asked: &Asked) -> Result<Snapshot, Stop> {
        let unknown = |why: &str| Err(Failed(why.into()).into());
        let Some(key) = &asked.key else {
            let made = self.made(asked, &create_id("pyo")).await?;
            return made.map_or_else(|| unknown("a payout without a key lost it"), Ok);
        };
        let amount = match to_keep(&asked.amount) {
            Ok(amount) => amount,
            Err(why) => {
                // What was asked for with this key before may still come.
                return match self.known(key).await? {
                    Some((_, None)) => unknown("the amount is none, and a payout may still come"),
                    _ => Err(why),
                };
            }
        };
        let (id, reserved, is_own) = self.reserve(key, &create_id("pyo"), amount).await?;
        if !is_own {
            let is_alike = signed_cents(&reserved) == Some(amount);
            match own(&mut self.books.db.session().await?, &id).await? {
                Some(stored) if is_alike => return Ok(stored.shown),
                Some(_) => {
                    return Err(refused(
                        "This idempotency key was already used for a different payout amount.",
                    ));
                }
                None if is_alike => {}
                // It may still come, and a new key would pay beside it.
                None => return unknown("the payout of another amount may still come"),
            }
        }
        match self.made(asked, &id).await {
            Ok(Some(shown)) => return Ok(shown),
            Err(Stop::Refused(why)) => {
                if self.free(key, &id).await? {
                    return Err(why.into());
                }
            }
            Err(why) => return Err(why),
            Ok(None) => {}
        }
        // Somebody else stored the payout, or gave the key back.
        match self.known(key).await? {
            Some((reserved, Some(stored))) if signed_cents(&reserved) == Some(amount) => {
                Ok(stored.shown)
            }
            _ => unknown("the key does not name the payout any more"),
        }
    }

    /// `makePayout`: looks at everything that can be in the way, stores the payout under the name it was given, unless
    /// somebody did before, and has it sent. None where its key does not name it any more.
    async fn made(&self, asked: &Asked, id: &str) -> Result<Option<Snapshot>, Stop> {
        let (db, account) = (self.books.db, self.seller.account);
        let mut session = db.session().await?;
        let wallet = wallet::read(&mut session, account).await?;
        let readiness = readiness::read(&mut session, account).await?;
        let at = now();
        let (bounds, _) = payouts::policy(&mut session, Policy::Bounds, &now()).await?;
        let (fees, _) = payouts::policy(&mut session, Policy::Fee, &at).await?;
        drop(session);
        let amount = within(&asked.amount, &Bounds::of(&bounds)?)?;
        let readiness = self.ready(readiness, milliseconds(&at)?).await?;

        let mut session = db.session().await?;
        let (has_failed, is_unconfirmed) = preview::risk(&mut session, account).await?;
        if has_failed {
            return Err(refused(
                "Recent payout failures must be reviewed before requesting another payout.",
            ));
        }
        if is_unconfirmed {
            return Err(refused(
                "A previous payout request needs reconciliation before requesting another payout.",
            ));
        }
        covered(
            &payouts::held(&mut session, account, wallet).await?,
            amount,
        )?;
        drop(session);
        let is_first = preview::is_first(db, account, &at).await?;
        let fee = Fee::of(amount, &fees, is_first)?;
        if amount <= fee.all() {
            return Err(refused(
                "Requested payout amount must exceed the payout fee.",
            ));
        }
        // Whether it is the first is only certain once it is stored, so the platform has to have the most it can be.
        let platform = preview::within(self.seller.platform().await?)?;
        if platform < amount - fee.each {
            Signal::PlatformShort.record(Some(account), None);
            return Err(refused("Platform balance is too low for this payout."));
        }

        let request = Request {
            asked,
            id,
            amount,
            fees: &fees,
            at: &at,
        };
        let Some(stored) = self.store(&request).await? else {
            return Ok(None);
        };
        Signal::PayoutRequested.record(Some(account), None);
        let connected = readiness.get("provider_reference").as_str();
        let connected = connected.unwrap_or_default();
        Ok(Some(self.pay(&stored, connected).await))
    }

    /// What a key that was used before is of, and the payout it names where that is stored. Its own events say so, since
    /// its page may not have it yet.
    async fn known(&self, key: &str) -> Result<Option<(String, Option<Own>)>, Stop> {
        let params: [Param<'_>; 2] = [(&self.seller.account, Type::TEXT), (&key, Type::TEXT)];
        let mut db = self.books.db.session().await?;
        let rows = db.query(KNOWN, &params).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let (payout, reserved): (String, String) = (column(row, 0)?, column(row, 1)?);
        Ok(Some((reserved, own(&mut db, &payout).await?)))
    }

    /// The setup, or why it does not do. Stripe is asked how it is now when nothing is wrong with it but its age: the
    /// recorded one may not show a destination that was changed a moment ago. Asking stores the change, which starts
    /// the wait and tells the seller. It is not asked for that while a seller waits already. Whether they do is judged by
    /// when this was requested, here and below: a wait that ends in between would let a request through unasked.
    async fn ready(&self, known: Readiness, requested_at: i64) -> Result<Readiness, Stop> {
        let account = Some(self.seller.account);
        let blocked = |readiness: &Readiness, kind, why: Stop| {
            let status = readiness.get("status").as_str();
            Signal::PayoutBlocked.record_with(account, Some(kind), status);
            Err(why)
        };
        let today = || milliseconds(&now());
        let is_asked = known.is_complete()
            && (!known.is_cooling(requested_at)? || known.is_stale(today()?)?);
        let readiness = if is_asked {
            match self.seller.check(&known).await {
                Ok(checked) => checked,
                // That is for the seller to settle in payout setup. Anything else may pass by itself.
                Err(setup::Trouble::Moved) => {
                    return blocked(&known, "setup_stale", refused(STALE));
                }
                Err(_) => {
                    let (code, words) = UNCHECKED;
                    let why = Answer::error(StatusCode::SERVICE_UNAVAILABLE, code, words);
                    return blocked(&known, "destination_unavailable", why.into());
                }
            }
        } else {
            known
        };
        if let Some((kind, why)) = unready(&readiness, today()?)? {
            return blocked(&readiness, kind, refused(why));
        }
        if readiness.is_cooling(requested_at)? {
            Signal::PayoutTooSoon.record(account, None);
            return Err(
                Answer::error(StatusCode::BAD_REQUEST, "step_up_required", COOLING.1).into(),
            );
        }
        Ok(readiness)
    }

    /// The payout that has the key now, how much it is of, and whether that is this one.
    async fn reserve(
        &self,
        key: &str,
        id: &str,
        amount: i64,
    ) -> Result<(String, String, bool), DbError> {
        let (amount, at) = (money::amount(amount), now());
        let params: [Param<'_>; 6] = [
            (&self.seller.account, Type::TEXT),
            (&key, Type::TEXT),
            (&id, Type::TEXT),
            (&amount, Type::TEXT),
            (&USD, Type::TEXT),
            (&at, Type::TEXT),
        ];
        let rows = self
            .books
            .db
            .session()
            .await?
            .query(RESERVE, &params)
            .await?;
        let row = rows.first().ok_or(DbError::Column)?;
        Ok((column(row, 0)?, column(row, 1)?, column(row, 2)?))
    }

    /// Stores the payout, with the month that counts it and what it takes from the wallet, unless it is there already.
    /// A refusal says that this request left nothing stored. None where the key does not name the payout any more: then
    /// nothing is stored either, and nobody may say here that no payout comes of the request.
    async fn store(&self, request: &Request<'_>) -> Result<Option<Own>, Stop> {
        let mut tried = 1;
        loop {
            let mut db = self.books.db.session().await?;
            let (own, writes) = self.plan(&mut db, request).await?;
            if writes.is_empty() {
                return Ok(Some(own));
            }
            let unput = match self.put(&mut db, request, writes).await {
                Ok(is_stored) => return Ok(is_stored.then_some(own)),
                Err(unput) => unput,
            };
            drop(db);
            let has_key = request.asked.key.is_some();
            // Whoever wrote first, or a connection that went before the end was asked for, leaves nothing stored.
            let (trouble, is_over, is_worth_it) = match unput {
                Unput::Before(trouble) => (trouble, true, true),
                Unput::After(trouble) => (trouble, false, !has_key),
            };
            let is_passing = matches!(trouble, Trouble::Overtaken | Trouble::Lost);
            if !(is_over && is_passing)
                && let Some(stored) = self.settled(request.id).await?
            {
                return Ok(Some(stored));
            }
            // Nothing is stored, and nothing is left that could store it.
            if !(is_worth_it && is_passing) || tried == TRIES {
                let why = trouble.reason();
                tracing::warn!(why, "A payout could not be stored.");
                return Err(refused(UNSTORED));
            }
            tried += 1;
        }
    }

    /// Adds to streams in the transaction the session has open, and ends it. Where the request has a key, only while
    /// that names its payout; whether it did.
    async fn put(
        &self,
        db: &mut Session,
        request: &Request<'_>,
        writes: Vec<Write>,
    ) -> Result<bool, Unput> {
        if let Some(key) = &request.asked.key {
            let locked = self.locks(db, key, request.id).await;
            if !locked.map_err(|why| Unput::After(why.into()))? {
                return Ok(false);
            }
        }
        let stored = self.books.append(db, writes).await;
        let stored = stored.map_err(Unput::Before)?;
        let ended = db.commit().await.map_err(StoreError::from);
        ended.map_err(|why| Unput::After(why.into()))?;
        self.books.tell(&stored);
        Ok(true)
    }

    /// Locks the key until the transaction that is open ends, if it names the payout.
    async fn locks(&self, db: &mut Session, key: &str, id: &str) -> Result<bool, DbError> {
        let params: [Param<'_>; 3] = [
            (&self.seller.account, Type::TEXT),
            (&key, Type::TEXT),
            (&id, Type::TEXT),
        ];
        Ok(!db.query(LOCK, &params).await?.is_empty())
    }

    /// `settleUnansweredAppend`: what became of a payout that was stored without an answer. It is there, or can never be
    /// any more, or nobody can say in time, which is a failure.
    async fn settled(&self, id: &str) -> Result<Option<Own>, Stop> {
        let looked = tokio::time::timeout(SETTLING, async {
            let mut apart = AGAIN;
            for _ in 1..TRIES {
                if let Ok(settled) = self.look(id).await {
                    return Ok(settled);
                }
                tokio::time::sleep(apart).await;
                apart *= 2;
            }
            self.look(id).await
        });
        let Ok(settled) = looked.await else {
            return Err(Failed("nobody said in time whether a payout is stored".into()).into());
        };
        Ok(settled?)
    }

    /// The payout where it is stored. Otherwise its stream is taken as it is, without an event: that waits for whoever
    /// still stores something there, and goes well only when nobody did.
    async fn look(&self, id: &str) -> Result<Option<Own>, Trouble> {
        let mut db = self.books.db.session().await?;
        db.begin().await?;
        let own = own(&mut db, id).await?;
        if own.is_none() {
            let nothing = Write {
                stream: payout_stream(id),
                version: 0,
                events: Vec::new(),
            };
            self.books.commit(&mut db, vec![nothing]).await?;
        }
        Ok(own)
    }

    /// `commitPayoutRequest`: the payout and what is stored for it. That is nothing where it was stored before, by
    /// another request or by this one without an answer. The first of a month costs more, and only one can be the
    /// first. The wallet's own events say whether it has enough that no hold reserves, whatever its pages said.
    async fn plan(
        &self,
        db: &mut Session,
        request: &Request<'_>,
    ) -> Result<(Own, Vec<Write>), Stop> {
        let (id, account) = (request.id, self.seller.account);
        db.begin().await?;
        if let Some(own) = own(db, id).await? {
            return Ok((own, Vec::new()));
        }
        let counted = Counted::read(db, account, request.at).await?;
        let (is_first, events) = counted
            .month
            .count(account, id, counted.baseline, request.at);
        let fee = Fee::of(request.amount, request.fees, is_first)?.all();
        if request.amount <= fee {
            return Err(refused(
                "Payout requested amount must exceed the payout fee.",
            ));
        }
        let requested = request
            .asked
            .event(id, account, request.amount, fee, request.at);
        let own = Own::new(requested.clone())?;
        let (wallet, version) = wallet::folded(db, account).await.map_err(Failed::from)?;
        let note = request.asked.note.as_deref();
        let debits = debits(id, note, request.amount - fee, fee);
        let taken = wallet.pay_out(id, &debits, &request.at.into());
        let taken = taken.map_err(|_| Failed("the wallet does not take a payout".into()))?;
        let taken = taken.map_err(|unpaid| refused(unpaid.told()))?;
        let month = Write {
            stream: counted.stream,
            version: counted.version,
            events,
        };
        let payout = Write {
            stream: payout_stream(id),
            version: 0,
            events: vec![requested],
        };
        let wallet = Write {
            stream: stream(account),
            version,
            events: taken,
        };
        Ok((own, vec![month, payout, wallet]))
    }

    /// Gives a key back whose payout was never stored, and says whether it did. Deleting it is a statement of its own,
    /// so that it sees what was stored while this waited for the key.
    async fn free(&self, key: &str, id: &str) -> Result<bool, DbError> {
        let stream = payout_stream(id);
        let params: [Param<'_>; 4] = [
            (&self.seller.account, Type::TEXT),
            (&key, Type::TEXT),
            (&id, Type::TEXT),
            (&stream, Type::TEXT),
        ];
        let mut db = self.books.db.session().await?;
        db.begin().await?;
        let is_free = self.locks(&mut db, key, id).await? && db.execute(FREE, &params).await? == 1;
        db.commit().await?;
        Ok(is_free)
    }

    /// Has Stripe send a payout that is stored and paid for. The payout as it is then. Whatever fails from here on is no
    /// refusal, since the payout is there: a check of the workers finishes it.
    async fn pay(&self, own: &Own, connected: &str) -> Snapshot {
        let mut last = own.shown.clone();
        if let Err(trouble) = self.held(own, connected, &mut last).await {
            let why = trouble.reason();
            tracing::error!(payout = %own.payout.id, why, "A requested payout was left to reconciliation.");
        }
        last
    }

    async fn held(&self, own: &Own, connected: &str, last: &mut Snapshot) -> Result<(), Trouble> {
        let (id, attempt) = (&own.payout.id, create_id("att"));
        if !self.books.holds(sql::HOLD, id, &attempt).await? {
            // A check of the workers has it, and finishes it.
            return Ok(());
        }
        let sent = self.send(own, connected, &attempt, last).await;
        // A hold that is not ended runs out by itself.
        let _ = self.books.holds(sql::RELEASE, id, &attempt).await;
        sent
    }

    /// Has Stripe send a payout that this request holds, as far as it goes. What is not known to have been made,
    /// or could not be stored here, is for a check of the workers. `last` is the payout as it is stored so far.
    async fn send(
        &self,
        own: &Own,
        connected: &str,
        attempt: &str,
        last: &mut Snapshot,
    ) -> Result<(), Trouble> {
        let id = &*own.payout.id;
        // This may have taken so long that a check closed the payout, or sent it.
        let current = self.books.own(id).await?;
        match current.payout.status {
            Status::Requested => {}
            Status::InTransit | Status::Completed => {
                *last = current.shown;
                return Ok(());
            }
            Status::Failed => {
                let at = now();
                let fall = unsent(&UNSENT, &at, Some(attempt));
                *last = self.books.close(&current.payout, &fall).await?;
                return Ok(());
            }
        }
        // Whoever asks Stripe puts that on record first, while holding the payout. It may have been done without an
        // answer, so a check looks for it at Stripe before anything is sent.
        if self.books.has_asked(id).await? {
            *last = current.shown;
            return Ok(());
        }
        let payout = &own.payout;
        let sending = Sending {
            payout_id: id,
            account_id: &payout.account,
            connected,
            amount: payout.cents,
            currency: USD,
        };

        let order = Order::new(Kind::Transfer, payout, connected, &[])?;
        if !self.may_ask(&order, attempt).await? {
            return Ok(());
        }
        let made = self.books.stripe.transfer_out(&sending, &order.key).await;
        let transfer = match made {
            Ok(made) => made.reference,
            Err(why) => {
                let refused = self.not_made(&order, &why).await?;
                if let Some(words) = refused {
                    let cause = Cause::TransferRefused;
                    *last = self.refused(payout, cause, words, attempt).await?;
                }
                return Ok(());
            }
        };
        match self.transferred(&order, &transfer).await {
            Ok(shown) => *last = shown,
            Err(why) => return self.unrecorded(&order, &why).await,
        }

        let order = Order::new(Kind::Payout(transfer.clone()), payout, connected, &[])?;
        if !self.may_ask(&order, attempt).await? {
            return Ok(());
        }
        let made = match self.books.stripe.pay_out(&sending, &order.key).await {
            Ok(made) => made,
            Err(why) => {
                let refused = self.not_made(&order, &why).await?;
                Signal::PayoutFailed.record(Some(&payout.account), None);
                if let Some(words) = refused {
                    let cause = Cause::PayoutRefused;
                    *last = self.refused(payout, cause, words, attempt).await?;
                }
                return Ok(());
            }
        };
        if let Err(why) = self.paid_out(&order, &transfer, &made, last).await {
            self.unrecorded(&order, &why).await?;
            Signal::PayoutFailed.record(Some(&payout.account), None);
        }
        Ok(())
    }

    /// Puts on record what Stripe is asked for, and says whether it may be. It may only while this request has held
    /// the payout since before it read it, and for long enough to hear the answer.
    async fn may_ask(&self, order: &Order, attempt: &str) -> Result<bool, Trouble> {
        self.books.begin(order).await?;
        let asked = Instant::now();
        let id = &order.payout.id;
        let is_held = self.books.holds(sql::RENEW, id, attempt).await?;
        Ok(is_held && asked.elapsed() < RENEWAL)
    }

    /// Puts on record why Stripe did not make something. Its own words where it never will.
    async fn not_made<'a>(
        &self,
        order: &Order,
        why: &'a Unmade,
    ) -> Result<Option<&'a str>, Trouble> {
        let mut db = self.books.db.session().await?;
        match why {
            Unmade::Refused(words) => {
                undone(&mut db, order, words).await?;
                Ok(Some(words))
            }
            Unmade::Failed(fault) => {
                undone(&mut db, order, &fault.to_string()).await?;
                Ok(None)
            }
        }
    }

    /// Stripe made it and it is not all on record here. The check of the workers finds it there.
    async fn unrecorded(&self, order: &Order, why: &Trouble) -> Result<(), Trouble> {
        why.log_unrecorded();
        let mut db = self.books.db.session().await?;
        undone(&mut db, order, "What was made could not be recorded.").await?;
        Ok(())
    }

    /// Closes a payout that Stripe will not make. The transfer goes back to the platform, and then the money to the
    /// wallet.
    async fn refused(
        &self,
        payout: &Payout,
        cause: Cause,
        words: &str,
        attempt: &str,
    ) -> Result<Snapshot, Trouble> {
        if cause == Cause::TransferRefused {
            Signal::PayoutFailed.record(Some(&payout.account), None);
        }
        let (failure, at) = (refusal(cause, words), now());
        let fall = unsent(&failure, &at, Some(attempt));
        self.books.close(payout, &fall).await
    }

    /// Puts on record that Stripe moved the money to the seller's account.
    async fn transferred(&self, order: &Order, transfer: &str) -> Result<Snapshot, Trouble> {
        self.took_effect(order, transfer).await?;
        let at = now();
        let named = |payout: &Payout| payout.referenced(Some(transfer), None, None, &at);
        let shown = self.books.change(&order.payout.id, named).await?;
        Signal::TransferSent.record(Some(&order.payout.account), None);
        Ok(shown)
    }

    /// Puts on record that Stripe is paying it out.
    async fn paid_out(
        &self,
        order: &Order,
        transfer: &str,
        made: &Made,
        last: &mut Snapshot,
    ) -> Result<(), Trouble> {
        let (reference, status) = (&*made.reference, &*made.status);
        self.took_effect(order, reference).await?;
        let (books, id) = (&self.books, &order.payout.id);
        let at = now();
        let named =
            |payout: &Payout| payout.referenced(Some(transfer), Some(reference), Some(status), &at);
        *last = books.change(id, named).await?;
        Signal::PayoutSent.record(Some(&order.payout.account), None);
        let at = now();
        let sent = |payout: &Payout| payout.sent(transfer, reference, status, &at);
        *last = books.change(id, sent).await?;
        Ok(())
    }

    async fn took_effect(&self, order: &Order, reference: &str) -> Result<(), Trouble> {
        let mut db = self.books.db.session().await?;
        db.begin().await?;
        succeeded(&mut db, order, reference).await?;
        db.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message<T>(told: Result<T, Stop>) -> String {
        let Err(Stop::Refused(refused)) = told else {
            panic!("it was not refused");
        };
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        let message = refused.body["error"]["message"].as_str();
        message.unwrap().to_owned()
    }

    #[test]
    fn a_body_is_read_as_in_javascript() {
        let asked = Asked::read(
            &json!({ "amount": 10, "destinationReference": 5, "note": " Mine ", "notificationEmail": " " }),
            Some(" a key "),
        )
        .unwrap();
        assert_eq!(asked.amount, "10");
        assert_eq!(asked.key.as_deref(), Some("a key"));
        let at = "2027-01-02T03:04:05.006Z";
        let (kind, payload) = asked.event("pyo_1", "acc_1", 1_000, 28, at);
        assert_eq!(kind, "settlement.payout.requested");
        assert_eq!(
            payload.to_string(),
            r#"{"payoutId":"pyo_1","accountId":"acc_1","amount":"10.00","requestedAmount":"10.00","feeAmount":"0.28","netAmount":"9.72","currencyCode":"usd","destinationReference":null,"note":"Mine","notificationEmail":null,"requestedAt":"2027-01-02T03:04:05.006Z"}"#
        );
        for none in [None, Some(""), Some("  ")] {
            assert_eq!(Asked::read(&json!([]), none).unwrap().key, None);
        }
        let null = Asked::read(&Value::Null, Some(&"k".repeat(256)));
        assert!(matches!(null, Err(Stop::Failed(_))));
        assert_eq!(
            message(Asked::read(&json!({}), Some(&"k".repeat(256)))),
            "Idempotency key is too long."
        );
        assert!(Asked::read(&json!({}), Some(&"k".repeat(255))).is_ok());
    }

    #[test]
    fn an_amount_is_held_to_its_bounds() {
        let bounds = Bounds {
            least: 500,
            most: 1_000_000,
        };
        assert_eq!(within(" 5.00 ", &bounds).ok(), Some(500));
        assert_eq!(within("10000", &bounds).ok(), Some(1_000_000));
        for (amount, told) in [
            ("4.99", "Payout amount must be at least 5.00 USD."),
            ("10000.01", "Payout amount cannot exceed 10000.00 USD."),
            ("0", "Payout amount must be greater than zero."),
            ("x", "Payout amount must be a valid decimal."),
        ] {
            assert_eq!(message(within(amount, &bounds)), told);
        }
    }

    #[test]
    fn a_key_holds_no_more_than_its_row() {
        assert_eq!(to_keep(" 0.01 ").ok(), Some(1));
        assert_eq!(to_keep("9999999999.99").ok(), Some(999_999_999_999));
        for (amount, told) in [
            ("10000000000", "Payout amount must be a valid decimal."),
            ("0", "Payout amount must be greater than zero."),
            ("", "Payout amount must be a valid decimal."),
        ] {
            assert_eq!(message(to_keep(amount)), told);
        }
    }

    #[test]
    fn a_payout_takes_what_is_sent_and_then_its_fee() {
        let id = "pyo_01JZZZZZZZZZZZZZZZZZZZZZZZ";
        let told = |note, fee| {
            let debits = debits(id, note, 972, fee);
            let told = debits.into_iter();
            let told = told.map(|it| (it.entry, it.kind, it.cents, it.description));
            told.collect::<Vec<_>>()
        };
        let reference = display_reference(id);
        let sent = |words: &str| (format!("led_payout_{id}"), "payout", 972, words.to_owned());
        let fee = (
            format!("led_payout_fee_{id}"),
            "fee",
            28,
            format!("Payout fee for {reference}"),
        );
        assert_eq!(told(None, 28), [sent(&format!("Payout {reference}")), fee]);
        assert_eq!(told(Some(" For rent "), 0), [sent(" For rent ")]);
    }

    #[test]
    fn what_is_not_known_is_no_refusal() {
        let again = " If you send this request again, use the same idempotency key.";
        for (key, next) in [
            (Some("a key"), again),
            (Some(" \u{a0}"), ""),
            (Some(""), ""),
            (None, ""),
        ] {
            let told = unconfirmed(&Failed("why".into()), key);
            assert_eq!(told.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(
                told.body["error"],
                json!({
                    "code": "payout_request_unconfirmed",
                    "message": format!(
                        "We couldn't confirm your payout request, but it may have gone through. A new payout can take a few minutes to show. Check your payouts before you request another, or contact support.{next}"
                    ),
                })
            );
        }
        assert!(matches!(Trouble::Lost.into(), Stop::Failed(_)));
    }
}
