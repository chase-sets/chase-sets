//! An account adds money to its balance, by card or from a bank account, asks how that payment stands, and has some of it paid back: the three
//! `POST`s of `wallet-funding/api/route.ts`, with `create`, `check` and `refund` of `runtime.ts` behind them.
//!
//! Stripe is asked to create a payment or to refund one only by the request that recorded first that it would, each
//! under a key of its own. The same request again gets what is on record, and what nobody knows of is left to
//! `payments.wallet-funding-reconciliation`, which asks how it stands and never asks for it again.

use super::{
    books::{Books, Halt, rule, settlement},
    listed, requested, whole,
};
use crate::{
    availability::{self, Allowance, Created, Rules, Sources, UNAVAILABLE},
    fees, methods,
};
use chase_sets_api_mounts::{Answer, Commits, Failed, money};
use chase_sets_event_store::{
    Context, DbError, Param, Pool, Session, Type, column, create_id, is_id, now,
};
use chase_sets_payments_account_limits::Method;
use chase_sets_payments_wallet_funding_outcome_runner::{
    self as runner, Funding,
    asked::{NewRefund, Wrong},
    refund::{NO_AUTHORITY, Next, REFUSED_BY_AUTHORITY},
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use chase_sets_settlement_fulfillment_source_runner::wallet::refund::Refund;
use chase_sets_stripe::{
    Stripe,
    fundings::{self, NewFunding, Saved},
    payments::{Hidden, Outcome, Payment},
    refunds,
};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};

const FAILED: &str = "funding_request_failed";
const NOT_REFUNDED: &str = "refund_request_failed";
const NOT_FOUND: &str = "funding_not_found";
/// `PaymentsDomainError` without a code of its own.
const NO_AMOUNT: &str = "validation_failed";
/// How the names of a funding and of a refund begin.
const FUNDING: &str = "wfp";
const REFUND: &str = "wfr";

/// The longest one statement of a start, or its wait for the account's turn, may take.
const LIMIT: &str =
    "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true)";
const MOST: &str = "5000ms";
/// How old a claim may be when Stripe is asked for its payment (`CLAIM_SEND_LIMIT_MS`). That is far less than the day
/// after which one that Stripe knows nothing of is ended, so none is asked for that has ended.
const FRESH: i64 = 60_000;
/// Whoever creates payments of one account waits for its turn here, so that together they stay within its limit.
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const RESERVED: &str = "\
SELECT account_id, requested_amount::text, released
FROM payments_wallet_funding_creation_reservations
WHERE funding_id = $1";
const RESERVE: &str = "\
INSERT INTO payments_wallet_funding_creation_reservations (funding_id, account_id, requested_amount, created_at, payment_method_category)
VALUES ($1, $2, $3::text::numeric, now(), $4)";

/// What the three need.
pub struct Till<'a> {
    pub payments: &'a Pool,
    pub settlement: &'a Pool,
    pub identity: &'a Pool,
    pub terms: &'a Pool,
    pub stripe: &'a Stripe,
    pub rules: &'a Rules,
    pub publishable_key: Option<&'a str>,
    /// Whoever asks, for its own account.
    pub context: Context,
    pub commits: Commits,
}

/// An amount as its caller writes it (`normalizeMoneyAmount`).
fn cents(text: &str) -> Result<i64, Halt> {
    let cents = money::cents(js::trim(text)).filter(|cents| *cents > 0);
    cents.ok_or(Halt::Rule(NO_AMOUNT))
}

/// What a statement of `reserve` that failed is told as: one that took too long is a refusal, with nothing written.
fn slow(error: DbError) -> Halt {
    match error {
        DbError::Refused(code) if code == "55P03" || code == "57014" => Halt::Rule(UNAVAILABLE),
        error => error.into(),
    }
}

fn is_fresh(claimed_at: &str, at: &str) -> bool {
    let (Parsed::Ms(claimed_at), Parsed::Ms(at)) = (time::parse(claimed_at), time::parse(at))
    else {
        return false;
    };
    at - claimed_at <= FRESH
}

/// `Boolean(value)`
fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(is) => *is,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// What a request to add money says (`CreateWalletFundingInput`).
#[derive(Debug, Eq, PartialEq)]
struct Asked {
    funding: String,
    amount: String,
    currency: String,
    method: String,
    fingerprint: Option<String>,
    /// The saved method to pay with, also where its name is empty.
    saved: Option<String>,
}

impl Asked {
    fn of(body: &Value) -> Option<Self> {
        let text = |field: &str| body[field].as_str().map(str::to_owned);
        let funding = match &body["fundingId"] {
            Value::String(id) => is_id(FUNDING, id).then(|| id.clone())?,
            _ if is_truthy(&body["quoteFingerprint"]) => return None,
            _ => create_id(FUNDING),
        };
        Some(Self {
            funding,
            amount: text("requestedAmount")?,
            currency: text("currencyCode")?,
            method: text("paymentMethodCategory")?,
            fingerprint: text("quoteFingerprint").filter(|text| !text.is_empty()),
            saved: text("savedInstrumentId"),
        })
    }

    /// `requireSameFunding`
    fn is_for(&self, known: &Funding, account: &str, amount: &str) -> bool {
        let Some(quote) = known.state().get("quote") else {
            return false;
        };
        let quoted = self.fingerprint.as_ref();
        quote["accountId"] == account
            && quote["requestedAmount"] == amount
            && quote["currencyCode"] == self.currency
            && self.method
                == quote["paymentMethodCategory"]
                    .as_str()
                    .unwrap_or(fees::CARD)
            && quote["savedInstrumentId"] == json!(self.saved)
            && quoted.is_none_or(|quoted| quote["quoteFingerprint"] == *quoted)
    }
}

/// What is counted against an account's limits.
struct Reserved<'a> {
    id: &'a str,
    amount: &'a str,
    cents: i64,
    method: Method,
}

/// A payment that was started for the account.
struct Started {
    funding: Funding,
    outcome: &'static str,
    secret: Option<Hidden>,
}

impl Started {
    fn told(self, id: &str, quote: Option<Value>) -> Result<Answer, Halt> {
        let mut body = json!({ "fundingId": id, "outcome": self.outcome });
        if let Some(quote) = quote {
            body["quote"] = quote;
        }
        body["funding"] = whole(&state(&self.funding))?;
        body["processorClientSecret"] = json!(self.secret.map(|secret| secret.0));
        Ok(Answer::new(StatusCode::CREATED, body))
    }
}

fn state(funding: &Funding) -> Value {
    Value::Object(funding.state().clone())
}

/// How a payment stands, and what its buyer goes on with while it can still be paid.
struct Stands {
    state: &'static str,
    /// The secret of the payment, and Stripe's key for the page.
    confirmation: Option<(String, String)>,
}

impl Stands {
    fn at(state: &'static str) -> Self {
        Self {
            state,
            confirmation: None,
        }
    }
}

impl Till<'_> {
    fn account(&self) -> &str {
        &self.context.for_account_id
    }

    fn books<'a>(&'a self, id: &'a str) -> Books<'a> {
        Books {
            payments: self.payments,
            context: &self.context,
            commits: &self.commits,
            id,
        }
    }

    fn sources(&self) -> Sources<'_> {
        Sources {
            payments: self.payments,
            settlement: self.settlement,
            identity: self.identity,
        }
    }

    /// Refuses an account that cannot pay now, whatever the amount.
    async fn open(&self) -> Result<Created, Halt> {
        availability::open(self.sources(), self.rules, self.account()).await
    }

    /// Whether the account can pay now.
    async fn is_open(&self) -> Result<bool, Halt> {
        match self.open().await {
            Ok(_) => Ok(true),
            Err(Halt::Rule(_)) => Ok(false),
            Err(failed) => Err(failed),
        }
    }

    pub async fn create(&self, body: &Value) -> Answer {
        let Some(asked) = Asked::of(body) else {
            let status = StatusCode::BAD_REQUEST;
            return Answer::refused(status, "funding_input_invalid", None);
        };
        let created = self.created(&asked).await;
        created.unwrap_or_else(|halt| halt.answer(FAILED))
    }

    /// Quotes an amount, or starts its payment once the quote is sent back. An id whose payment was started answers with
    /// that payment before anything else is looked at.
    async fn created(&self, asked: &Asked) -> Result<Answer, Halt> {
        let cents = cents(&asked.amount)?;
        let (id, amount, account) = (&*asked.funding, money::amount(cents), self.account());
        let books = self.books(id);
        let known = books.read().await?;
        if known.account().is_some() && known.is_started() {
            let is_same = asked.is_for(&known, account, &amount);
            rule(is_same, "funding_identity_conflict")?;
            return self.started(id, known).await.told(id, None);
        }
        let bounds = availability::bounds(self.payments).await?;
        let is_taken = bounds.takes_dollars && asked.currency == "usd";
        rule(is_taken, availability::NO_CURRENCY)?;
        let method = Method::of(&asked.method).filter(|method| bounds.methods.contains(method));
        let method = method.ok_or(Halt::Rule(availability::NO_METHOD))?;
        rule(cents >= bounds.least, "funding_below_minimum")?;
        rule(cents <= bounds.most, availability::TOO_MUCH)?;
        let created = self.open().await?;
        let own = availability::own_limits(self.sources()).await?;
        let allowance = Allowance::of(self.settlement, account, created, own, bounds).await?;
        rule(cents <= allowance.bounds.most, availability::TOO_MUCH)?;
        let (policy, _) = fees::in_force(self.terms).await?;
        let quote = fees::quote(&policy, method.name(), cents, 0)?;
        let quoted = |outcome: &str| json!({ "fundingId": id, "outcome": outcome, "quote": quote });
        let Some(fingerprint) = &asked.fingerprint else {
            let mut db = self.payments.session().await?;
            allowance.fits(&mut db, account, cents).await??;
            return Ok(Answer::ok(quoted("quoted")));
        };
        if quote["quote_fingerprint"] != **fingerprint {
            let stale = quoted("fee_quote_stale");
            return Ok(Answer::new(StatusCode::CONFLICT, stale));
        }
        let saved = self.saved(method, asked.saved.as_deref()).await?;
        let mut offer = json!({
            "fundingId": id,
            "accountId": account,
            "requestedAmount": amount,
            "feeAmount": quote["marketplace_checkout_fee_amount"],
            "grossAmount": quote["processor_amount"],
            "currencyCode": "usd",
            "quoteFingerprint": quote["quote_fingerprint"],
            "quotedAt": now(),
            "savedInstrumentId": asked.saved,
        });
        // A quote that says nothing of it is for a card.
        if method != Method::Card {
            offer["paymentMethodCategory"] = method.name().into();
        }
        let offer = offer.as_object().cloned().unwrap_or_default();
        books.record(|it| it.offer(offer.clone())).await?;
        let new = Reserved {
            id,
            amount: &amount,
            cents,
            method,
        };
        self.reserve(&new, &allowance).await?;
        let claimed_at = now();
        let (claimed, is_new) = books.record(|it| it.claim_creation(&claimed_at)).await?;
        if !is_new {
            return self.started(id, claimed).await.told(id, None);
        }
        // That it is fresh is seen last, with nothing waited for between this and Stripe.
        let fits = self.still_fits(id, cents, allowance.most_held).await;
        if let Err(halt) = fits.and_then(|()| rule(is_fresh(&claimed_at, &now()), UNAVAILABLE)) {
            // Only whoever claimed a creation asks Stripe for it. This one did and never will.
            books.record(|it| it.never_asked(&now())).await?;
            return Err(halt);
        }
        let charged = quote["processor_amount"].as_str().and_then(money::cents);
        let charged = charged.ok_or_else(|| Halt::Failed("a fee quote has no amount".into()))?;
        let started = match self.made(id, method, charged, saved.as_ref()).await {
            Ok(made) => Started {
                funding: books.record(|it| it.made(&made.reference)).await?.0,
                outcome: "created",
                secret: made.client_secret,
            },
            Err(Failed(why)) => {
                tracing::warn!(%why, funding_id = id, "A wallet funding's payment creation was not confirmed.");
                Started {
                    funding: claimed,
                    outcome: "reconciliation-required",
                    secret: None,
                }
            }
        };
        started.told(id, Some(quote))
    }

    /// The saved method to begin with, and the account's name at Stripe.
    async fn saved(
        &self,
        method: Method,
        saved: Option<&str>,
    ) -> Result<Option<(String, Option<String>)>, Halt> {
        let Some(saved) = saved.filter(|saved| !saved.is_empty()) else {
            return Ok(None);
        };
        let mut db = self.payments.session().await?;
        let found = methods::one(&mut db, self.account(), saved).await?;
        let text = |field: &str| found.as_ref()?.get(field)?.as_str();
        let is_ready = text("payment_method_category") == Some(method.name())
            && text("readiness") == Some("ready")
            && text("removed_at").is_none();
        rule(is_ready, "funding_instrument_unavailable")?;
        let reference = text("provider_reference");
        let reference =
            reference.ok_or_else(|| Halt::Failed("a saved method has no reference".into()))?;
        let customer = text("provider_customer_reference").map(str::to_owned);
        Ok(Some((reference.to_owned(), customer)))
    }

    /// `reserveWalletFundingCreation`: counts the amount against the account's limits, once. Nothing but this
    /// connection is waited for while it has the account's turn.
    async fn reserve(&self, new: &Reserved<'_>, allowance: &Allowance) -> Result<(), Halt> {
        let mut db = self.payments.session().await?;
        db.begin().await?;
        let counted = self.count(&mut db, new, allowance).await;
        counted.map_err(slow)??;
        Ok(db.commit().await?)
    }

    async fn count(
        &self,
        db: &mut Session,
        new: &Reserved<'_>,
        allowance: &Allowance,
    ) -> Result<Result<(), Halt>, DbError> {
        let (account, id, amount) = (self.account(), new.id, new.amount);
        db.query(LIMIT, &[(&MOST, Type::TEXT)]).await?;
        let name = format!("payments.wallet-funding-limits:{account}");
        db.query(LOCK, &[(&name, Type::TEXT)]).await?;
        let prior = db.query(RESERVED, &[(&id, Type::TEXT)]).await?;
        if let Some(prior) = prior.first() {
            let (whose, of, is_released): (&str, &str, bool) =
                (column(prior, 0)?, column(prior, 1)?, column(prior, 2)?);
            let is_same = whose == account && of == amount && !is_released;
            return Ok(rule(is_same, "funding_creation_identity_conflict"));
        }
        if let Err(halt) = allowance.fits(db, account, new.cents).await? {
            return Ok(Err(halt));
        }
        let of: [Param<'_>; 4] = [
            (&id, Type::TEXT),
            (&account, Type::TEXT),
            (&amount, Type::TEXT),
            (&new.method.name(), Type::TEXT),
        ];
        db.execute(RESERVE, &of).await?;
        Ok(Ok(()))
    }

    /// `requireReservedFundingStillFits`: money may have come back to the wallet since the request first looked. Every
    /// start looks here after its own amount is counted, so of two that do not fit together the later look sees both.
    /// One whose amount is not counted any more has ended. No connection to Payments is held while the wallet is read.
    async fn still_fits(&self, id: &str, cents: i64, most: i64) -> Result<(), Halt> {
        let account = self.account();
        let room = availability::look(Some(id), async {
            let held = availability::held(self.settlement, account).await?;
            let mut db = self.payments.session().await?;
            let room = availability::room(&mut db, account, &held, most, Some(id)).await?;
            room.ok_or(Halt::Rule(UNAVAILABLE))
        });
        rule(cents <= room.await?, availability::NO_ROOM)
    }

    /// Has Stripe create the payment. After any failure it may be there or not.
    async fn made(
        &self,
        id: &str,
        method: Method,
        amount: i64,
        saved: Option<&(String, Option<String>)>,
    ) -> Result<fundings::Funding, Failed> {
        let new = NewFunding {
            funding: id,
            account: self.account(),
            is_debit: method == Method::Bank,
            amount,
            saved: saved.map(|(reference, customer)| Saved {
                reference,
                customer: customer.as_deref(),
            }),
            idempotency_key: &format!("payments:wallet-funding:{id}:create"),
        };
        self.stripe.begin_funding(&new).await.map_err(unsaid)
    }

    /// `startedPayment`: a payment that was started before. The secret of its step at Stripe is there only while the
    /// account may still pay for it.
    async fn started(&self, id: &str, funding: Funding) -> Started {
        let secret = self.secret(id, &funding).await;
        let secret = secret.unwrap_or_else(|Failed(why)| {
            tracing::warn!(%why, funding_id = id, "A started wallet funding's payment step could not be read.");
            None
        });
        let outcome = match funding.reference() {
            Some(_) => "created",
            None => "reconciliation-required",
        };
        Started {
            funding,
            outcome,
            secret,
        }
    }

    async fn secret(&self, id: &str, funding: &Funding) -> Result<Option<Hidden>, Failed> {
        let is_over = funding.captured() || funding.is_cancelled();
        let is_payable = !is_over && !funding.is_debit_out_of_hand();
        let Some(reference) = funding.reference().filter(|_| is_payable) else {
            return Ok(None);
        };
        if !self.is_open().await? {
            return Ok(None);
        }
        let secret = self.stripe.funding_secret(id, reference);
        secret.await.map_err(unsaid)
    }
    /// Asks Stripe how one of the account's own payments stands and records it. It never creates one.
    pub async fn check(&self, id: &str) -> Result<Answer, Failed> {
        let absent = || Ok(Answer::refused(StatusCode::NOT_FOUND, NOT_FOUND, None));
        if !is_id(FUNDING, id) {
            return absent();
        }
        let books = self.books(id);
        let before = books.read().await?;
        if before.account() != Some(self.account()) {
            return absent();
        }
        let stands = self.stands(&books, &before).await;
        let stands = stands.unwrap_or_else(|halt| {
            let Failed(why) = halt.into();
            tracing::warn!(%why, funding_id = id, "A wallet funding could not be checked.");
            Stands::at("unknown")
        });
        // A report may have recorded the capture while Stripe was asked.
        let funding = books.read().await?;
        let is_captured = funding.captured();
        let mut told = listed(id, &state(&funding))?;
        let how = if is_captured {
            "captured"
        } else {
            stands.state
        };
        told.insert("paymentState".into(), how.into());
        let confirmation = stands.confirmation.filter(|_| !is_captured);
        let confirmation = confirmation
            .map(|(secret, key)| json!({ "processorClientSecret": secret, "publishableKey": key }));
        told.insert("confirmation".into(), confirmation.into());
        let mut answer = Answer::ok(told.into());
        let unkept = (header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        answer.headers.push(unkept);
        Ok(answer)
    }

    /// `currentPayment`
    async fn stands(&self, books: &Books<'_>, before: &Funding) -> Result<Stands, Halt> {
        if before.captured() {
            return Ok(Stands::at("captured"));
        }
        if before.closed() {
            return Ok(Stands::at("closed"));
        }
        if !before.is_started() {
            return Ok(Stands::at("unknown"));
        }
        let Some(payment) = observed(books, self.stripe, before).await? else {
            return Ok(Stands::at("unknown"));
        };
        // A debit that failed is not confirmed a second time.
        let is_debit_over = before.is_bank() && before.has_failed();
        let state = match payment.outcome {
            Outcome::Unknown => return Ok(Stands::at("unknown")),
            Outcome::Captured => return Ok(Stands::at("captured")),
            Outcome::Cancelled => return Ok(Stands::at("closed")),
            Outcome::Authorized => return Ok(Stands::at("processing")),
            _ if payment.status == "processing" => return Ok(Stands::at("processing")),
            Outcome::Failed if before.is_bank() => return Ok(Stands::at("unknown")),
            _ if is_debit_over => return Ok(Stands::at("unknown")),
            Outcome::Failed => "declined",
            Outcome::Pending => "ready",
        };
        if !self.is_open().await? {
            return Ok(Stands::at("unavailable"));
        }
        let secret = self.stripe.funding_secret(books.id, &payment.reference);
        let secret = secret.await.map_err(unsaid)?.map(|secret| secret.0);
        let key = self.publishable_key.map(str::to_owned);
        Ok(match secret.zip(key) {
            Some(confirmation) => Stands {
                state,
                confirmation: Some(confirmation),
            },
            None => Stands::at("unknown"),
        })
    }

    pub async fn refund(&self, id: &str, body: &Value) -> Answer {
        let refund = body["refundId"].as_str().filter(|id| is_id(REFUND, id));
        let asked = refund.zip(body["amount"].as_str());
        let Some((refund, amount)) = asked.filter(|_| is_id(FUNDING, id)) else {
            let status = StatusCode::BAD_REQUEST;
            return Answer::refused(status, "refund_input_invalid", None);
        };
        match self.refunded(id, refund, amount).await {
            Ok(operation) => {
                let status = if operation["status"] == "refused" {
                    StatusCode::CONFLICT
                } else {
                    StatusCode::ACCEPTED
                };
                Answer::new(status, json!({ "refund": requested(&operation) }))
            }
            Err(halt) => halt.answer(NOT_REFUNDED),
        }
    }

    /// The refund as it stands once everything was done for it that can be done now.
    async fn refunded(&self, id: &str, refund: &str, amount: &str) -> Result<Value, Halt> {
        let new = NewRefund {
            account: self.account(),
            funding: id,
            refund,
            cents: cents(amount)?,
        };
        let books = self.books(id);
        let asked = books.record(|funding| funding.request_refund(&new, &now()));
        let funding = asked.await?.0;
        rule(funding.reference().is_some(), "refund_not_found")?;
        let funding = self.executed(&books, refund, funding).await?;
        let operation = funding.refund(refund).cloned();
        Ok(operation.ok_or(Halt::Rule("refund_not_found"))?.into())
    }

    /// `executeRefund`: the refund's money is set aside, then Stripe is asked for it, once, and then Settlement does what
    /// it owes.
    async fn executed(
        &self,
        books: &Books<'_>,
        id: &str,
        funding: Funding,
    ) -> Result<Funding, Halt> {
        let mut reservation = None;
        if funding.next(id)? == Next::Reserve {
            match self.set_aside(books.id, id, &funding).await? {
                Ok(own) => reservation = Some(own),
                Err(exception) => return except(books, id, exception).await,
            }
        }
        let claim = |funding: &mut Funding| {
            let at = now();
            if let Some(reservation) = &reservation {
                funding.reserve(id, reservation, &at)?;
            }
            Ok(funding.claim(id, &at)?)
        };
        let Some(submission) = books.record(claim).await?.1 else {
            return self.settled(books, id).await;
        };
        let new = refunds::NewRefund {
            intent: &submission.intent,
            payment_id: books.id,
            refund_id: id,
            order_ids: &[],
            amount: submission.cents,
            reason: "Wallet Funding Refund",
            purpose: Some("wallet-funding"),
            idempotency_key: &submission.key,
        };
        let answer = self.stripe.refund(&new).await;
        let submitted = books.record(|funding| Ok(funding.submitted(id, &answer, &now())?));
        if submitted.await?.1 {
            let intent = &submission.intent;
            let found = self.stripe.wallet_refund(books.id, id, intent, None).await;
            let proved = books.record(|funding| Ok(funding.proved(id, &found, &now())?));
            proved.await?;
        }
        self.settled(books, id).await
    }

    /// Has Settlement set the refund's money aside. The reservation, or why there is none.
    async fn set_aside(
        &self,
        funding: &str,
        id: &str,
        of: &Funding,
    ) -> Result<Result<String, &'static str>, Halt> {
        if !self.rules.is_held {
            return Ok(Err(REFUSED_BY_AUTHORITY));
        }
        let money = of.money(id)?;
        let refund = Refund {
            funding,
            refund: id,
            cents: money.cents,
        };
        let told = settlement(
            (self.settlement, &self.commits),
            &money.account,
            |wallet, at| wallet.reserve_refund(&refund, at),
            |wallet| wallet.refund_reserved(&refund),
        );
        Ok(match told.await {
            Some(told) => told.map_err(|_| REFUSED_BY_AUTHORITY),
            None => Err(NO_AUTHORITY),
        })
    }

    async fn settled(&self, books: &Books<'_>, id: &str) -> Result<Funding, Halt> {
        settled(books, (self.settlement, self.rules.is_held), id).await
    }
}

/// `observeProvider` of a payment nobody gives up: asks Stripe how it stands and records it. A bank debit that failed is
/// then cancelled, because it could still be tried again. None when Stripe has no payment for it, or has money that this
/// funding cannot count, which is neither added nor unpaid.
pub async fn observed(
    books: &Books<'_>,
    stripe: &Stripe,
    before: &Funding,
) -> Result<Option<Payment>, Halt> {
    let found = match before.reference() {
        Some(reference) => stripe.standing(reference).await,
        None => stripe.standing_for(books.id).await,
    };
    let Some(payment) = found.map_err(unsaid)? else {
        return Ok(None);
    };
    let record = async |payment: &Payment| {
        let seen = runner::Answer::of(payment, runner::seen(payment.outcome));
        books
            .record(|funding| Ok(funding.observe(&seen, &now())?))
            .await
    };
    let (funding, uncounted) = record(&payment).await?;
    if uncounted.is_some() {
        return Ok(None);
    }
    if !before.is_to_cancel(&payment, false) || !funding.open() {
        return Ok(Some(payment));
    }
    let cancelled = stripe.cancel(&payment.reference).await.map_err(unsaid)?;
    let cancelled = Payment {
        reference: payment.reference,
        ..cancelled
    };
    let (_, uncounted) = record(&cancelled).await?;
    Ok(uncounted.is_none().then_some(cancelled))
}

/// `settle`: has Settlement take a paid refund's money, give back that of one that failed since, or free that of one
/// that never happened. Settlement does nothing unless `is_held` says that it holds such money.
pub async fn settled(
    books: &Books<'_>,
    (pool, is_held): (&Pool, bool),
    id: &str,
) -> Result<Funding, Halt> {
    let funding = books.read().await?;
    let owed = match funding.owed(id) {
        Ok(Some(owed)) => owed,
        Ok(None) => return Ok(funding),
        Err(_) => {
            rule(funding.is_proven(id)?, "refund_terminal_evidence_required")?;
            return except(books, id, NO_AUTHORITY).await;
        }
    };
    let (account, of) = (&owed.money.account, (books.id, id));
    let mut is_done = is_held;
    for step in owed.steps() {
        is_done = is_done
            && settlement(
                (pool, books.commits),
                account,
                |wallet, at| owed.decide(step, of, wallet, at),
                |wallet| owed.is_done(step, of, wallet),
            )
            .await
            .unwrap_or(false);
    }
    if is_done {
        let settled = books.record(|funding| Ok(funding.paid_up(id, &owed.how, &now())?));
        match settled.await {
            Ok((funding, ())) => return Ok(funding),
            Err(halt) => {
                let Failed(why) = halt.into();
                tracing::warn!(%why, funding_id = books.id, "What Settlement did for a refund was not recorded.");
            }
        }
    }
    except(books, id, NO_AUTHORITY).await
}

/// `finishObservedRefund`: what is left to do for a refund that Stripe reported, once the report is on record. It may have
/// told of a success after a failure, and then Stripe is asked first. What it does not say is asked again by the
/// reconciliation.
pub async fn finished(
    books: &Books<'_>,
    stripe: &Stripe,
    settlement: (&Pool, bool),
    id: &str,
) -> Result<(), Halt> {
    if let Err(halt) = asked_again(books, stripe, id).await {
        let Failed(why) = halt.into();
        tracing::warn!(%why, funding_id = books.id, "A refund that was reported paid after it failed was not checked.");
    }
    settled(books, settlement, id).await.map(drop)
}

/// `checkSuccessAfterFailure`
async fn asked_again(books: &Books<'_>, stripe: &Stripe, id: &str) -> Result<(), Halt> {
    let funding = books.read().await?;
    let Some((reference, report)) = funding.unverified(id)? else {
        return Ok(());
    };
    let Some(intent) = funding.reference() else {
        return Ok(());
    };
    let found = stripe.wallet_refund(books.id, id, intent, Some(&reference));
    let refunds::Lookup::Found(refund) = found.await else {
        return Ok(());
    };
    let checked = |funding: &mut Funding| Ok(funding.checked(id, &report, &refund, &now())?);
    books.record(checked).await.map(drop)
}

/// Records why the refund `id` does not go on now.
async fn except(books: &Books<'_>, id: &str, exception: &str) -> Result<Funding, Halt> {
    let except =
        |funding: &mut Funding| -> Result<(), Wrong> { Ok(funding.except(id, exception, &now())?) };
    Ok(books.record(except).await?.0)
}

/// Why Stripe did not say it, without what it said instead.
fn unsaid(error: chase_sets_stripe::Error) -> Failed {
    Failed(format!("the provider: {error:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "wfp_01H00000000000000000000001";

    #[test]
    fn a_claim_is_fresh_for_a_minute() {
        let claimed_at = "2027-01-01T00:00:00.000Z";
        for (at, is) in [
            (claimed_at, true),
            ("2027-01-01T00:01:00.000Z", true),
            ("2027-01-01T00:01:00.001Z", false),
        ] {
            assert_eq!(is_fresh(claimed_at, at), is, "{at}");
        }
    }

    #[test]
    fn a_request_without_an_id_only_asks_for_a_quote() {
        let asked = |more: Value| {
            let mut body = json!({
                "requestedAmount": "20", "currencyCode": "usd", "paymentMethodCategory": "card",
            });
            let more = more.as_object().unwrap().clone();
            body.as_object_mut().unwrap().extend(more);
            Asked::of(&body)
        };
        for quoted in [json!(null), json!(""), json!(0), json!(false)] {
            let new = asked(json!({ "quoteFingerprint": quoted })).unwrap();
            assert!(is_id(FUNDING, &new.funding));
            assert_eq!(new.fingerprint, None, "{quoted}");
        }
        for quoted in [json!("a"), json!(1), json!(true), json!([]), json!({})] {
            let new = asked(json!({ "quoteFingerprint": quoted }));
            assert_eq!(new, None, "{quoted}");
        }
        for id in ["", "wfp_1", "pay_01H00000000000000000000001"] {
            assert_eq!(asked(json!({ "fundingId": id })), None, "{id}");
        }
        let own = asked(json!({ "fundingId": ID, "savedInstrumentId": "" })).unwrap();
        assert_eq!(own.funding, ID);
        assert_eq!(own.saved, Some(String::new()));
        assert_eq!(asked(json!({ "requestedAmount": 20 })), None);
        for body in [json!(null), json!([]), json!("a")] {
            assert_eq!(Asked::of(&body), None);
        }
    }

    #[test]
    fn an_amount_is_more_than_nothing() {
        assert_eq!(cents(" 20.5 "), Ok(2050));
        for wrong in ["", "0", "-1", "1.234", "a", "10000000000"] {
            assert_eq!(cents(wrong), Err(Halt::Rule(NO_AMOUNT)), "{wrong}");
        }
    }

    #[test]
    fn an_id_is_only_sent_again_for_the_payment_it_started() {
        let quote = json!({
            "accountId": "acc_1", "requestedAmount": "20.00", "currencyCode": "usd", "quoteFingerprint": "a",
            "savedInstrumentId": null, "fundingId": ID, "feeAmount": "0.91", "grossAmount": "20.91",
        });
        let mut known = Funding::of([]).unwrap();
        known.offer(quote.as_object().unwrap().clone()).unwrap();
        let same = || Asked {
            funding: ID.into(),
            amount: "20".into(),
            currency: "usd".into(),
            method: "card".into(),
            fingerprint: Some("a".into()),
            saved: None,
        };
        let with = |change: fn(&mut Asked)| {
            let mut asked = same();
            change(&mut asked);
            asked.is_for(&known, "acc_1", "20.00")
        };
        assert!(with(|_| {}));
        assert!(with(|asked| asked.fingerprint = None));
        assert!(!with(|asked| asked.fingerprint = Some("b".into())));
        assert!(!with(|asked| asked.currency = "eur".into()));
        assert!(!with(|asked| asked.method = "bank-account".into()));
        assert!(!with(|asked| asked.saved = Some(String::new())));
        assert!(!same().is_for(&known, "acc_2", "20.00"));
        assert!(!same().is_for(&known, "acc_1", "20.01"));
    }
}
