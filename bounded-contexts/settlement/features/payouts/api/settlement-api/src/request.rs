//! `POST /payouts`: `requestPayout` of `payouts/api/payout-request-lifecycle.ts`. Whether the seller may be paid out is
//! looked at first. Then the payout is stored, the wallet is charged, and only then is Stripe asked: for a transfer to
//! the seller's account, and for a payout from there to their bank.
//!
//! Each step is on record before the next one begins, so a check of the workers can finish what stops in between. No
//! connection to the database waits for Stripe.

use crate::{
    Stop, cents, milliseconds,
    payouts::{self, Funds},
    preview::{self, Bounds, COOLING, FIELD, Fee},
    readiness::{self, Readiness},
    refused,
    reported::{
        Books, Counted, Fall, Own, PAYLOAD_LIMIT, TRIES, Trouble, Write, own, succeeded, undone,
    },
    setup::Seller,
    signals::Signal,
    snapshot::Snapshot,
    wallet,
};
use chase_sets_api_mounts::{Answer, Failed, money};
use chase_sets_event_store::{DbError, Param, Session, StoreError, Type, column, create_id, now};
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::{
    POSTED, Posting, Prepaid, Wallet, signed_cents, stream,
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
/// How often a payout is looked for that another request with the same key is storing, and how long apart.
const LOOKS: usize = 20;
const APART: Duration = Duration::from_millis(25);
/// How long the renewal of a hold may take: what is left of it has to be enough for what Stripe is asked next
/// (`PROVIDER_REQUESTS_AFTER_RENEWAL_MS`).
const RENEWAL: Duration = Duration::from_secs(90);

const STALE: &str = "Payout setup status must be refreshed before requesting a payout.";
const LOW: &str = "Available balance is too low for this ledger entry.";

/// `findPayoutRequestIdempotency`
const KNOWN: &str = "SELECT payout_id, requested_amount::text FROM settlement_payout_request_idempotency \
    WHERE account_id = $1 AND idempotency_key = $2";

/// `reservePayoutRequestIdempotency`: the payout that has the key, and whether that is this one.
const RESERVE: &str = "INSERT INTO settlement_payout_request_idempotency AS reservation \
        (account_id, idempotency_key, payout_id, requested_amount, currency_code, created_at) \
    VALUES ($1, $2, $3, $4::text::numeric, $5, $6::text::timestamptz) \
    ON CONFLICT (account_id, idempotency_key) DO UPDATE SET idempotency_key = reservation.idempotency_key \
    RETURNING payout_id, requested_amount::text, xmax = 0";

/// `releaseUncommittedPayoutRequestIdempotency`: a key whose payout was never stored is free again.
const FREE: &str = "DELETE FROM settlement_payout_request_idempotency \
    WHERE account_id = $1 AND idempotency_key = $2 AND payout_id = $3 \
    AND NOT EXISTS (SELECT 1 FROM event_store_events AS appended WHERE appended.stream_id = $4)";

/// Whether the seller sends a token that says it is them. Only the TypeScript API can have it verified, so nothing of
/// such a request may be done here.
pub fn is_confirmed(body: &Value) -> bool {
    let token = body.get("sensitiveActionToken").and_then(Value::as_str);
    token.is_some_and(|token| !js::trim(token).is_empty())
}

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
    pub fn read(body: &Value, key: Option<&str>) -> Result<Self, Stop> {
        if body.is_null() {
            return Err(refused("Cannot read properties of null (reading 'amount')"));
        }
        let text = |name: &str| body.get(name)?.as_str().map(str::to_owned);
        let asked = Self {
            amount: preview::given(body)?,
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

/// What the wallet says to a payout of so many cents.
fn covered(funds: &Funds, amount: i64) -> Result<(), Stop> {
    let is_short = funds.available < amount;
    let why = if funds.is_negative()? {
        "Negative balance must be recovered before requesting payout."
    } else if funds.on_hold > 0 {
        "Open support requests must be resolved before requesting this payout."
    } else if funds.set_aside > 0 && is_short {
        "Wallet balance is reserved for an in-flight checkout and is not yet payable."
    } else if is_short {
        "Available balance is too low for this payout."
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

/// Why a wallet was not charged.
#[derive(Debug)]
enum Uncharged {
    /// It has too little.
    Low,
    /// Nobody can read it, so nothing can have been charged.
    Unreadable,
    Other(Trouble),
}

impl Uncharged {
    fn why(&self) -> &'static str {
        match self {
            Self::Low => LOW,
            Self::Unreadable => "The wallet could not be read.",
            Self::Other(_) => "The wallet could not be charged.",
        }
    }
}

impl<T: Into<Trouble>> From<T> for Uncharged {
    fn from(trouble: T) -> Self {
        Self::Other(trouble.into())
    }
}

impl From<Trouble> for Stop {
    fn from(trouble: Trouble) -> Self {
        match trouble {
            Trouble::Overtaken => {
                refused("Expected stream version does not match current version.")
            }
            Trouble::Refused(refused) => Failed(refused.code.into()).into(),
            Trouble::Other(why) => Failed(why).into(),
        }
    }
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

/// A payout that is stored, and what it costs its wallet beside what is sent.
struct Stored {
    own: Own,
    fee: i64,
}

impl Stored {
    /// One that was stored before.
    fn of(own: Own) -> Result<Self, DbError> {
        let page = own.shown.clone().page();
        let fee = money::stored(page["fee_amount"].as_str().unwrap_or_default())?;
        Ok(Self { own, fee })
    }
}

/// What the event store says of an event it does not take.
fn storable(writes: &[Write]) -> Result<(), Stop> {
    for (_, payload) in writes.iter().flat_map(|write| &write.events) {
        let text = js::stringify(payload);
        if text.len() > PAYLOAD_LIMIT {
            let bytes = text.len();
            return Err(refused(&format!(
                "Event payload is {bytes} bytes, which exceeds the {PAYLOAD_LIMIT} byte limit."
            )));
        }
        let texts = payload
            .as_object()
            .into_iter()
            .flat_map(|data| data.values());
        if texts
            .filter_map(Value::as_str)
            .any(|text| text.contains('\0'))
        {
            return Err(refused("Failed to append events to Postgres event store."));
        }
    }
    Ok(())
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

/// One thing a payout takes from its wallet.
struct Debit {
    entry: String,
    kind: &'static str,
    cents: i64,
    words: String,
}

impl Debit {
    /// The events of a wallet that is charged, and whether it has too little to be. One nobody has opened is opened
    /// first, and that stays.
    fn of(
        &self,
        wallet: &mut Wallet,
        payout: &Payout,
        at: &str,
    ) -> Result<(Vec<Event>, bool), Uncharged> {
        let untaken = |_| Trouble::of("the wallet does not take the entry");
        let at = Value::from(at);
        let mut events = wallet.open(&payout.account, Some(&at)).map_err(untaken)?;
        wallet.record(&events).map_err(untaken)?;
        if wallet.available() < self.cents {
            return Ok((events, true));
        }
        let posting = Posting {
            account: payout.account.clone(),
            entry: self.entry.clone(),
            kind: self.kind,
            credit: false,
            cents: self.cents,
            pending: false,
            order: None,
            payment: None,
            description: self.words.clone(),
            overdraw: false,
            prepaid: Prepaid::Untouched,
            at: Some(&at),
        };
        let mut posted = wallet.post(&posting).map_err(untaken)?;
        for (_, data) in posted.iter_mut().filter(|(kind, _)| *kind == POSTED) {
            data["payoutId"] = payout.id.clone().into();
        }
        events.extend(posted);
        Ok((events, false))
    }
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

    async fn requested(&self, asked: &Asked) -> Result<Snapshot, Stop> {
        let (db, account) = (self.seller.db, self.seller.account);
        if let Some(key) = &asked.key
            && let Some((payout, reserved)) = self.known(key).await?
        {
            return self.replayed(&payout, &reserved, &asked.amount).await;
        }
        let mut session = db.session().await?;
        let readiness = readiness::read(&mut session, account).await?;
        let at = now();
        let (bounds, _) = payouts::policy(&mut session, Policy::Bounds, &now()).await?;
        let (fees, _) = payouts::policy(&mut session, Policy::Fee, &at).await?;
        drop(session);
        let amount = within(&asked.amount, &Bounds::of(&bounds)?)?;
        let readiness = self.ready(readiness).await?;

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
        covered(&payouts::funds(&mut session, account).await?, amount)?;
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

        let id = create_id("pyo");
        if let Some(key) = &asked.key {
            let (payout, reserved, is_own) = self.reserve(key, &id, amount, &at).await?;
            if !is_own {
                let amount = money::amount(amount);
                return self.replayed(&payout, &reserved, &amount).await;
            }
        }
        let request = Request {
            asked,
            id: &id,
            amount,
            fees: &fees,
            at: &at,
        };
        let stored = self.store(&request).await?;
        Signal::PayoutRequested.record(Some(account), None);
        let connected = readiness.get("provider_reference").as_str();
        self.pay(stored, &request, connected.unwrap_or_default())
            .await
    }

    /// The payout a key asked for before, and how much that was.
    async fn known(&self, key: &str) -> Result<Option<(String, String)>, DbError> {
        let params: [Param<'_>; 2] = [(&self.seller.account, Type::TEXT), (&key, Type::TEXT)];
        let rows = self
            .seller
            .db
            .session()
            .await?
            .query(KNOWN, &params)
            .await?;
        let known = rows.first();
        known
            .map(|row| Ok((column(row, 0)?, column(row, 1)?)))
            .transpose()
    }

    /// `replayReservedPayout`: from its own events, since its page may not have it yet.
    async fn replayed(&self, payout: &str, reserved: &str, amount: &str) -> Result<Snapshot, Stop> {
        let is_same =
            signed_cents(reserved).is_some_and(|cents| signed_cents(amount) == Some(cents));
        if !is_same {
            return Err(refused(
                "This idempotency key was already used for a different payout amount.",
            ));
        }
        for _ in 0..LOOKS {
            let own = own(&mut self.seller.db.session().await?, payout).await?;
            if let Some(own) = own {
                return Ok(own.shown);
            }
            tokio::time::sleep(APART).await;
        }
        Err(refused(
            "Payout request is still being created; retry the request shortly.",
        ))
    }

    /// The setup, looked at again where nothing but its age is wrong with it, or why it does not do.
    async fn ready(&self, known: Readiness) -> Result<Readiness, Stop> {
        let account = Some(self.seller.account);
        let blocked = |readiness: &Readiness, kind, why| {
            let status = readiness.get("status").as_str();
            Signal::PayoutBlocked.record_with(account, Some(kind), status);
            Err(refused(why))
        };
        let today = || milliseconds(&now());
        let readiness = if known.is_only_stale(today()?)? {
            match self.seller.check(&known).await {
                Some(checked) => checked,
                None => return blocked(&known, "setup_stale", STALE),
            }
        } else {
            known
        };
        if let Some((kind, why)) = unready(&readiness, today()?)? {
            return blocked(&readiness, kind, why);
        }
        if readiness.is_cooling(today()?)? {
            // Whoever sends a token to confirm it is not answered here (`is_confirmed`).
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
        at: &str,
    ) -> Result<(String, String, bool), DbError> {
        let amount = money::amount(amount);
        let params: [Param<'_>; 6] = [
            (&self.seller.account, Type::TEXT),
            (&key, Type::TEXT),
            (&id, Type::TEXT),
            (&amount, Type::TEXT),
            (&USD, Type::TEXT),
            (&at, Type::TEXT),
        ];
        let rows = self
            .seller
            .db
            .session()
            .await?
            .query(RESERVE, &params)
            .await?;
        let row = rows.first().ok_or(DbError::Column)?;
        Ok((column(row, 0)?, column(row, 1)?, column(row, 2)?))
    }

    /// Stores the payout, with the month that counts it. A key is given back while nothing can have been stored
    /// for it.
    async fn store(&self, request: &Request<'_>) -> Result<Stored, Stop> {
        let mut tried = 1;
        loop {
            let mut db = self.seller.db.session().await?;
            let (stored, writes) = match self.plan(&mut db, request).await {
                Ok(planned) => planned,
                Err(why) => {
                    drop(db);
                    if let Some(key) = &request.asked.key {
                        self.free(key, request.id).await?;
                    }
                    return Err(why);
                }
            };
            if writes.is_empty() {
                return Ok(stored);
            }
            storable(&writes)?;
            match self.books.commit(&mut db, writes).await {
                Ok(()) => return Ok(stored),
                Err(Trouble::Overtaken) if tried < TRIES => tried += 1,
                Err(why) => return Err(why.into()),
            }
        }
    }

    /// `commitPayoutRequest`: the payout and what is stored for it. That is nothing where it was stored before and
    /// nobody heard. The first of a month costs more, and only one can be the first.
    async fn plan(
        &self,
        db: &mut Session,
        request: &Request<'_>,
    ) -> Result<(Stored, Vec<Write>), Stop> {
        let (id, account) = (request.id, self.seller.account);
        db.begin().await?;
        if let Some(own) = own(db, id).await? {
            return Ok((Stored::of(own)?, Vec::new()));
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
        Ok((Stored { own, fee }, vec![month, payout]))
    }

    /// Gives a key back whose payout was never stored.
    async fn free(&self, key: &str, id: &str) -> Result<(), DbError> {
        let stream = payout_stream(id);
        let params: [Param<'_>; 4] = [
            (&self.seller.account, Type::TEXT),
            (&key, Type::TEXT),
            (&id, Type::TEXT),
            (&stream, Type::TEXT),
        ];
        self.seller
            .db
            .session()
            .await?
            .execute(FREE, &params)
            .await?;
        Ok(())
    }

    /// Charges the wallet for a payout that is stored, and has Stripe send it. The payout as it is then.
    async fn pay(
        &self,
        stored: Stored,
        request: &Request<'_>,
        connected: &str,
    ) -> Result<Snapshot, Stop> {
        let Stored { own, fee } = stored;
        let payout = &own.payout;
        if let Err(uncharged) = self.charge(payout, fee, request).await {
            let failure = Failure {
                message: Some(uncharged.why()),
                ..UNSENT
            };
            let at = now();
            let fall = unsent(&failure, &at, None);
            // An unreadable wallet has nothing to give back that anybody can tell.
            return Ok(match uncharged {
                Uncharged::Unreadable => self.books.fail(&payout.id, &fall).await?.shown,
                _ => self.books.close(payout, &fall).await?,
            });
        }
        let attempt = create_id("att");
        if !self.books.holds(sql::HOLD, &payout.id, &attempt).await? {
            // A check of the workers has it, and finishes it.
            return Ok(own.shown);
        }
        let sent = self.send(&own, connected, &attempt).await;
        // A hold that is not ended runs out by itself.
        let _ = self.books.holds(sql::RELEASE, &payout.id, &attempt).await;
        Ok(sent?)
    }

    /// Takes what a payout costs from the wallet: what is sent, and then the fee.
    async fn charge(
        &self,
        payout: &Payout,
        fee: i64,
        request: &Request<'_>,
    ) -> Result<(), Uncharged> {
        let reference = display_reference(&payout.id);
        let note = request.asked.note.clone();
        let sent = Debit {
            entry: format!("led_payout_{}", payout.id),
            kind: "payout",
            cents: payout.cents,
            words: note.unwrap_or_else(|| format!("Payout {reference}")),
        };
        self.debit(payout, &sent, request.at).await?;
        if fee > 0 {
            let fee = Debit {
                entry: format!("led_payout_fee_{}", payout.id),
                kind: "fee",
                cents: fee,
                words: format!("Payout fee for {reference}"),
            };
            self.debit(payout, &fee, request.at).await?;
        }
        Ok(())
    }

    /// `postEntry` of a debit, made anew where somebody else wrote to the wallet first.
    async fn debit(&self, payout: &Payout, debit: &Debit, at: &str) -> Result<(), Uncharged> {
        for _ in 1..TRIES {
            match self.debit_once(payout, debit, at).await {
                Err(Uncharged::Other(Trouble::Overtaken)) => {}
                told => return told,
            }
        }
        self.debit_once(payout, debit, at).await
    }

    async fn debit_once(&self, payout: &Payout, debit: &Debit, at: &str) -> Result<(), Uncharged> {
        let mut db = self.books.db.session().await?;
        db.begin().await?;
        let (mut wallet, version) =
            wallet::folded(&mut db, &payout.account)
                .await
                .map_err(|error| match error {
                    StoreError::History => Uncharged::Unreadable,
                    error => error.into(),
                })?;
        let (events, is_low) = debit.of(&mut wallet, payout, at)?;
        if !events.is_empty() {
            let write = Write {
                stream: stream(&payout.account),
                version,
                events,
            };
            self.books.commit(&mut db, vec![write]).await?;
        }
        if is_low { Err(Uncharged::Low) } else { Ok(()) }
    }

    /// Has Stripe send a payout that this request holds, as far as it goes. What is not known to have been made,
    /// or could not be stored here, is for a check of the workers.
    async fn send(&self, own: &Own, connected: &str, attempt: &str) -> Result<Snapshot, Trouble> {
        let id = &*own.payout.id;
        // This may have taken so long that a check closed the payout, or sent it.
        let current = self.books.own(id).await?;
        match current.payout.status {
            Status::Requested => {}
            Status::InTransit | Status::Completed => return Ok(current.shown),
            Status::Failed => {
                let at = now();
                let fall = unsent(&UNSENT, &at, Some(attempt));
                return self.books.close(&current.payout, &fall).await;
            }
        }
        let shown = own.shown.clone();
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
            return Ok(shown);
        }
        let made = self.books.stripe.transfer_out(&sending, &order.key).await;
        let transfer = match made {
            Ok(made) => made.reference,
            Err(why) => {
                let refused = self.not_made(&order, &why).await?;
                let Some(words) = refused else {
                    return Ok(shown);
                };
                return self
                    .refused(payout, Cause::TransferRefused, words, attempt)
                    .await;
            }
        };
        let shown = match self.transferred(&order, &transfer).await {
            Ok(shown) => shown,
            Err(why) => {
                self.unrecorded(&order, &why).await?;
                return Ok(shown);
            }
        };

        let order = Order::new(Kind::Payout(transfer.clone()), payout, connected, &[])?;
        if !self.may_ask(&order, attempt).await? {
            return Ok(shown);
        }
        let made = match self.books.stripe.pay_out(&sending, &order.key).await {
            Ok(made) => made,
            Err(why) => {
                let refused = self.not_made(&order, &why).await?;
                Signal::PayoutFailed.record(Some(&payout.account), None);
                let Some(words) = refused else {
                    return Ok(shown);
                };
                return self
                    .refused(payout, Cause::PayoutRefused, words, attempt)
                    .await;
            }
        };
        let mut last = shown;
        if let Err(why) = self.paid_out(&order, &transfer, &made, &mut last).await {
            self.unrecorded(&order, &why).await?;
            Signal::PayoutFailed.record(Some(&payout.account), None);
        }
        Ok(last)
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
        self.made(order, transfer).await?;
        let at = now();
        let named = |payout: &Payout| payout.referenced(Some(transfer), None, None, &at);
        let shown = self.books.change(&order.payout.id, named).await?;
        Signal::TransferSent.record(Some(&order.payout.account), None);
        Ok(shown)
    }

    /// Puts on record that Stripe is paying it out. `last` is the payout as it is stored so far.
    async fn paid_out(
        &self,
        order: &Order,
        transfer: &str,
        made: &Made,
        last: &mut Snapshot,
    ) -> Result<(), Trouble> {
        let (reference, status) = (&*made.reference, &*made.status);
        self.made(order, reference).await?;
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

    async fn made(&self, order: &Order, reference: &str) -> Result<(), Trouble> {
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

    fn payout(at: &str) -> Payout {
        let asked = Asked::read(&json!({ "amount": "10.00" }), None).unwrap();
        let event = asked.event("pyo_1", "acc_1", 1_000, 28, at);
        Own::new(event).unwrap().payout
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
        assert_eq!(
            message(Asked::read(&Value::Null, Some(&"k".repeat(256)))),
            "Cannot read properties of null (reading 'amount')"
        );
        assert_eq!(
            message(Asked::read(&json!({}), Some(&"k".repeat(256)))),
            "Idempotency key is too long."
        );
        assert!(Asked::read(&json!({}), Some(&"k".repeat(255))).is_ok());
    }

    #[test]
    fn only_a_token_with_something_in_it_confirms_who_asks() {
        for (token, is_one) in [
            (json!("yes"), true),
            (json!(" a "), true),
            (json!(""), false),
            (json!(" \u{feff}\n"), false),
            (json!(null), false),
            (json!(5), false),
            (json!(["yes"]), false),
        ] {
            let body = json!({ "amount": "10.00", "sensitiveActionToken": token });
            assert_eq!(is_confirmed(&body), is_one, "{body}");
        }
        for body in [json!({}), json!(null), json!([]), json!("yes")] {
            assert!(!is_confirmed(&body), "{body}");
        }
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
    fn a_wallet_is_charged_once_it_has_enough() {
        let at = "2027-01-02T03:04:05.006Z";
        let payout = payout(at);
        let debit = |cents| Debit {
            entry: "led_payout_pyo_1".into(),
            kind: "payout",
            cents,
            words: " ".into(),
        };
        let mut wallet = Wallet::default();
        let (opened, is_low) = debit(972).of(&mut wallet, &payout, at).unwrap();
        assert!(is_low);
        let kinds: Vec<_> = opened.iter().map(|(kind, _)| *kind).collect();
        assert_eq!(kinds, ["settlement.wallet.opened"]);

        let sale = Posting {
            account: "acc_1".into(),
            entry: "led_sale".into(),
            kind: "sale",
            credit: true,
            cents: 972,
            pending: false,
            order: None,
            payment: None,
            description: "Sale".into(),
            overdraw: false,
            prepaid: Prepaid::Untouched,
            at: Some(&at.into()),
        };
        let earned = wallet.post(&sale).unwrap();
        wallet.record(&earned).unwrap();
        assert!(debit(973).of(&mut wallet, &payout, at).unwrap().1);
        let (events, is_low) = debit(972).of(&mut wallet, &payout, at).unwrap();
        assert!(!is_low);
        let [(kind, data)] = &*events else {
            panic!("{events:?}");
        };
        assert_eq!(*kind, POSTED);
        assert_eq!(
            data.to_string(),
            r#"{"accountId":"acc_1","ledgerEntryId":"led_payout_pyo_1","kind":"payout","direction":"debit","amount":"9.72","currencyCode":"usd","fundsStatus":"available","orderId":null,"paymentId":null,"payoutId":"pyo_1","description":null,"postedAt":"2027-01-02T03:04:05.006Z"}"#
        );
    }

    #[test]
    fn an_event_nobody_can_store_is_refused_before() {
        let writes = |note: String| {
            vec![Write {
                stream: "settlement.payout-pyo_1".into(),
                version: 0,
                events: vec![(REQUESTED, json!({ "note": note }))],
            }]
        };
        let most = PAYLOAD_LIMIT - r#"{"note":""}"#.len();
        assert!(storable(&writes("n".repeat(most))).is_ok());
        assert_eq!(
            message(storable(&writes("n".repeat(most + 1)))),
            "Event payload is 65537 bytes, which exceeds the 65536 byte limit."
        );
        assert_eq!(
            message(storable(&writes("a\0b".into()))),
            "Failed to append events to Postgres event store."
        );
    }
}
