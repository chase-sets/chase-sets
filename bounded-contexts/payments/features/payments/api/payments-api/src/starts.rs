//! An account pays for its orders, and tries again after a payment that did not succeed: the `POST /payments` and
//! `POST /checkout/recover` of `route.ts`, with `createAccountPayment` and `recoverCheckoutPayment` of `runtime.ts`.
//!
//! A payment is reserved for its orders, then recorded, and only then is Stripe asked to create it, under a key of its
//! own. The same request again gets the payment that is on record. When nobody knows what Stripe made of a request, the
//! buyer is told so, and `payments.payment-reconciliation` finds it out. A new card is never sent twice.
//!
//! No part is paid from a balance here. Who asks for that, and agreed in the account to the Terms of Service in force,
//! is left to the TypeScript API, which reserves it at Settlement first. For anybody else none of it may be used, and
//! all is paid as if nobody had asked.

mod asked;
mod closed;
mod found;
mod held;
mod made;
mod priced;
mod sent;

pub(crate) use asked::Buyer;
pub(crate) use made::Authentication;

use crate::{
    Row, changes,
    checkout::{self, NOT_DOLLARS, RECOVERY},
    fees, payments, text,
};
use asked::{Asked, CHECKOUT, Source};
use chase_sets_api_mounts::{Answer, Commits, Failed, Limit};
use chase_sets_event_store::{Context, DbError, Pool, StoreError};
use chase_sets_policy_documents::agreements::TERMS;
use chase_sets_stripe::Stripe;
use found::Finder;
use http::StatusCode;
use serde_json::{Value, json};
use std::borrow::Cow;

const INVALID: &str = "validation_failed";
const IN_PROGRESS: &str = "payment_creation_in_progress";
/// Whether there is a payment is not known, and a new card may have been sent.
const AMBIGUOUS: &str = "payment_start_ambiguous";
const STALE: &str = "fee_quote_stale";
const REJECTED: Rule = (
    "payment_creation_rejected",
    "Payment creation was rejected.",
);
/// It does not say that nothing was charged: an earlier payment can turn out to have gone through.
pub(crate) const NOT_STARTED: &str =
    "The payment provider couldn't start this payment. Try again in a moment.";
const NO_CREDIT: &str =
    "Platform credit must cover the order balance before it can be used as the payment method.";

const NOT_OPEN: &str = "Checkout is closed until public launch.";
pub(crate) const TOO_MANY: &str = "Too many requests. Please retry after the rate-limit window.";
const WINDOW_MS: i64 = 10 * 60 * 1000;

/// How often payments are started for an account and from an address: each limit's surface, `rateLimitEnvKey` of it, and
/// the limit unless the host's settings say otherwise.
pub(crate) const LIMITS: [(&str, &str, Limit); 2] = [
    (
        "payments.payment.create.account",
        "PAYMENTS_PAYMENT_CREATE_ACCOUNT",
        Limit {
            max: 10,
            window_ms: WINDOW_MS,
            disabled: false,
        },
    ),
    (
        "payments.payment.create.ip",
        "PAYMENTS_PAYMENT_CREATE_IP",
        Limit {
            max: 20,
            window_ms: WINDOW_MS,
            disabled: false,
        },
    ),
];

/// A refusal's code, and what the caller is told.
type Rule = (&'static str, &'static str);

/// Why no payment is answered.
#[derive(Debug, PartialEq)]
pub(crate) enum Halt {
    /// `PaymentsDomainError`
    Rule(&'static str, Cow<'static, str>),
    /// The fee is another one by now: this quote.
    Stale(Value),
    /// The card was declined too often. The seconds until it may be tried again.
    Limited(i64),
    /// How often it was declined is not known.
    NoLimit,
    /// The reason is logged and not told.
    Failed(String),
    /// The provider failed before it was asked for a payment.
    Provider(chase_sets_stripe::Error),
    /// The TypeScript API does it. Nothing was stored.
    Relayed,
}

fn refused(message: impl Into<Cow<'static, str>>) -> Halt {
    Halt::Rule(INVALID, message.into())
}

fn refused_as((code, message): Rule) -> Halt {
    Halt::Rule(code, message.into())
}

/// `paymentCreationInProgress`
fn unknown(is_new_card: bool) -> Halt {
    let code = if is_new_card { AMBIGUOUS } else { IN_PROGRESS };
    refused_as((code, "Payment status is not yet known."))
}

impl From<Failed> for Halt {
    fn from(Failed(why): Failed) -> Self {
        Self::Failed(why)
    }
}

impl From<DbError> for Halt {
    fn from(error: DbError) -> Self {
        Self::Failed(error.to_string())
    }
}

impl From<StoreError> for Halt {
    fn from(error: StoreError) -> Self {
        Self::Failed(error.to_string())
    }
}

impl From<changes::Stop> for Halt {
    fn from(stop: changes::Stop) -> Self {
        match stop {
            changes::Stop::Provider(error) => Self::Provider(error),
            stop => Self::Failed(stop.why()),
        }
    }
}

impl From<checkout::Stop> for Halt {
    fn from(stop: checkout::Stop) -> Self {
        match stop {
            checkout::Stop::Refused(code, message) => Self::Rule(code, message.into()),
            checkout::Stop::Failed(failed) => failed.into(),
        }
    }
}

impl Halt {
    /// `is_new_card` for a request that brings one: after a failure its buyer is not told to send it again.
    fn answer(self, is_new_card: bool) -> Result<Answer, Failed> {
        let ambiguous = || Answer::error(StatusCode::CONFLICT, AMBIGUOUS, "Payment in progress");
        Ok(match self {
            Self::Relayed => Answer::relayed(),
            Self::Rule(AMBIGUOUS, _) => ambiguous(),
            Self::Rule(code, message) => {
                let is_there = code == IN_PROGRESS || code == REJECTED.0;
                let status = if is_there {
                    StatusCode::CONFLICT
                } else {
                    StatusCode::BAD_REQUEST
                };
                Answer::error(status, code, &message)
            }
            Self::Stale(quote) => {
                let message = "Marketplace checkout fee quote is stale.";
                let mut answer = Answer::error(StatusCode::CONFLICT, STALE, message);
                answer.body["marketplace_checkout_fee"] = quote;
                answer
            }
            Self::Limited(seconds) => {
                let message =
                    "Too many payment attempts. Please retry after the rate-limit window.";
                limited(crate::webhook::declines::SURFACE, message, seconds)
            }
            Self::NoLimit => Answer::error(
                StatusCode::SERVICE_UNAVAILABLE,
                "payment_decline_limit_unavailable",
                "Payment attempts are temporarily unavailable. Please retry later.",
            ),
            Self::Failed(why) if is_new_card => {
                tracing::error!(%why, "Whether a payment was started is not known.");
                ambiguous()
            }
            Self::Failed(why) => return Err(Failed(why)),
            Self::Provider(error) if is_new_card => {
                tracing::error!(?error, "Whether a payment was started is not known.");
                ambiguous()
            }
            Self::Provider(error) => {
                tracing::error!(?error, "A payment could not be started at the provider.");
                Answer::error(StatusCode::BAD_REQUEST, INVALID, NOT_STARTED)
            }
        })
    }
}

/// Nobody pays by mistake: whatever does not say that checkout is open closes it.
pub(crate) fn is_closed(setting: Option<&str>) -> bool {
    let said = setting.map(str::to_lowercase);
    !matches!(said.as_deref(), Some("0" | "false" | "no" | "off"))
}

pub(crate) fn not_open() -> Answer {
    let status = StatusCode::SERVICE_UNAVAILABLE;
    Answer::error(status, "checkout_closed", NOT_OPEN)
}

/// Too many requests of one kind.
pub(crate) fn limited(surface: &str, message: &str, seconds: i64) -> Answer {
    let error = json!({
        "code": "rate_limited",
        "message": message,
        "surface": surface,
        "retryAfterSeconds": seconds,
    });
    let status = StatusCode::TOO_MANY_REQUESTS;
    Answer::new(status, json!({ "error": error })).retry_after(seconds)
}

/// What starting a payment needs.
pub(crate) struct Starter<'a> {
    pub db: &'a Pool,
    /// Says what was agreed to.
    pub identity: &'a Pool,
    /// Who pays. An agent pays for whom it acts for.
    pub user: &'a str,
    pub terms: &'a Pool,
    pub stripe: &'a Stripe,
    /// How often a card may be declined.
    pub declines: Limit,
    pub publishable_key: Option<&'a str>,
    /// Whoever asks, for its own account.
    pub context: Context,
    pub commits: Commits,
}

impl Starter<'_> {
    fn account(&self) -> &str {
        &self.context.for_account_id
    }

    fn finder(&self) -> Finder<'_> {
        Finder {
            db: self.db,
            account: self.account(),
        }
    }

    /// `POST /payments`
    pub async fn create(&self, buyer: &Buyer, body: &Value) -> Result<Answer, Failed> {
        let is_new_card = !body["confirmationTokenId"].is_null();
        let started = match self.created(buyer, body).await {
            Ok(payment) => self.told(payment, true).await,
            Err(halt) => Err(halt),
        };
        started.or_else(|halt| halt.answer(is_new_card))
    }

    /// `POST /checkout/recover`
    pub async fn recover(&self, buyer: &Buyer, body: &Value) -> Result<Answer, Failed> {
        let started = match self.recovered(buyer, body).await {
            Ok(payment) => self.told(payment, false).await,
            Err(halt) => Err(halt),
        };
        started.or_else(|halt| halt.answer(false))
    }

    /// `startedPayment` and `buyerPayment`: the first also tells what the sellers get.
    async fn told(&self, payment: Row, has_sellers: bool) -> Result<Answer, Halt> {
        let mut first = None;
        if has_sellers {
            let events = payments::history(self.db, text(&payment, "payment_id")?).await?;
            first = events.into_iter().next().map(|event| event.payload);
        }
        let payment = payments::exposed(payment, self.publishable_key, Vec::new());
        let payment = match first {
            Some(first) => with_sellers(payment, &first),
            None => payment,
        };
        Ok(Answer::new(StatusCode::CREATED, payment.into()))
    }

    /// Leaves a payment to the TypeScript API that the balance may pay a part of, before anything is looked at or
    /// stored. So is one where nobody can say whether it may.
    async fn without_credit(&self, asked: &Asked) -> Result<(), Halt> {
        if asked.credit <= 0 {
            return Ok(());
        }
        let agreed = TERMS
            .acceptance(self.identity, self.user, self.account())
            .await;
        match agreed {
            Ok(agreed) if !agreed.is_given() => Ok(()),
            Ok(_) => Err(Halt::Relayed),
            Err(Failed(why)) => {
                tracing::warn!(%why, "Whether a balance may pay a part of a payment could not be read.");
                Err(Halt::Relayed)
            }
        }
    }

    async fn created(&self, buyer: &Buyer, body: &Value) -> Result<Row, Halt> {
        let mut asked = Asked::of(body, buyer.is_guest, true)?;
        self.without_credit(&asked).await?;
        let next = match asked.source.whole() {
            Some((context, session)) if context == CHECKOUT => {
                Some(self.finder().reference(session).await?)
            }
            _ => None,
        };
        if next.is_some() {
            asked.source.reference = next;
        }
        self.started(&asked, buyer, false).await
    }

    async fn recovered(&self, buyer: &Buyer, body: &Value) -> Result<Row, Halt> {
        let mut asked = Asked::of(body, buyer.is_guest, false)?;
        self.without_credit(&asked).await?;
        let orders: Vec<&str> = asked.orders.iter().map(String::as_str).collect();
        let first = checkout::reference(
            self.account(),
            &orders,
            &asked.currency,
            asked.credit,
            asked.method,
        );
        let (mut reference, is_there) = self.finder().next(&first).await?;
        if !is_there {
            self.close_declined(&asked).await?;
            // One of them can turn out to be paid.
            reference = self.finder().next(&first).await?.0;
        }
        asked.source = Source {
            context: Some(RECOVERY.to_owned()),
            reference: Some(reference),
        };
        self.started(&asked, buyer, true).await
    }

    /// The payment of a request, which is a new one where there is none yet. `is_closed` says that the declined ones
    /// were closed before.
    async fn started(&self, asked: &Asked, buyer: &Buyer, is_closed: bool) -> Result<Row, Halt> {
        let finder = self.finder();
        if let Some(payment) = finder.earlier(asked).await? {
            return Ok(payment);
        }
        if !is_closed {
            self.close_declined(asked).await?;
            if let Some(payment) = finder.earlier(asked).await? {
                return Ok(payment);
            }
        }
        if asked.currency != "usd" {
            return Err(refused(NOT_DOLLARS));
        }
        let (orders, amount) = self.payable(asked).await?;
        // Somebody may have started one since.
        if let Some(payment) = finder.earlier(asked).await? {
            return Ok(payment);
        }
        if asked.method == fees::CREDIT {
            return Err(refused(NO_CREDIT));
        }
        let new = self.quoted(asked, buyer, &orders, amount).await?;
        if !self.reserve(&new).await? {
            let held = finder.in_the_way(asked).await?;
            let payment = finder.reserved(asked, &held).await?;
            return payment.ok_or_else(Finder::being_made);
        }
        self.make(&new).await?;
        let payment = payments::recorded(self.db, self.account(), &new.id).await?;
        payment.ok_or_else(|| unknown(asked.token.is_some()))
    }
}

/// The payment with what its first event says of its sellers' money, where the TypeScript tells it.
fn with_sellers(payment: Row, first: &Value) -> Row {
    let mut told = Row::new();
    for (column, value) in payment {
        let more: &[(&str, &str)] = match column.as_str() {
            "processor_amount" => &[("marketplace_sales_fee_amount", "marketplaceSalesFeeAmount")],
            "saved_checkout_instrument_id" => &[
                ("seller_net_amount", "sellerNetAmount"),
                ("seller_payout_amount", "sellerPayoutAmount"),
                ("seller_payouts", "sellerPayouts"),
            ],
            _ => &[],
        };
        told.insert(column, value);
        for (name, field) in more {
            told.insert((*name).to_owned(), first[*field].clone());
        }
    }
    told
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_card_s_buyer_is_never_told_that_a_payment_failed_when_nobody_knows() {
        let told = |halt: Halt, is_new_card: bool| {
            let answer = halt.answer(is_new_card)?;
            let code = answer.body["error"]["code"].as_str().unwrap().to_owned();
            Ok::<_, Failed>((answer.status.as_u16(), code))
        };
        let ambiguous = || Ok((409, AMBIGUOUS.to_owned()));
        assert_eq!(told(unknown(true), true), ambiguous());
        assert_eq!(told(Halt::Failed("why".into()), true), ambiguous());
        assert_eq!(
            told(Halt::Failed("why".into()), false),
            Err(Failed("why".into()))
        );
        let refused_there = || Halt::Provider(chase_sets_stripe::Error::Refused(500));
        assert_eq!(told(refused_there(), true), ambiguous());
        assert_eq!(told(refused_there(), false), Ok((400, INVALID.into())));
        assert_eq!(told(unknown(false), false), Ok((409, IN_PROGRESS.into())));
        assert_eq!(
            told(refused_as(REJECTED), true),
            Ok((409, REJECTED.0.into()))
        );
        assert_eq!(told(refused(NO_CREDIT), true), Ok((400, INVALID.into())));
        assert_eq!(told(Halt::NoLimit, true).unwrap().0, 503);
        for is_new_card in [true, false] {
            let relayed = Halt::Relayed.answer(is_new_card).unwrap();
            assert!(relayed.is_relayed());
        }
    }

    #[test]
    fn a_refusal_brings_what_its_caller_goes_on_with() {
        let quote = json!({ "quote_fingerprint": "a" });
        let stale = Halt::Stale(quote.clone()).answer(true).unwrap();
        assert_eq!(stale.status, StatusCode::CONFLICT);
        assert_eq!(stale.body["error"]["code"], STALE);
        assert_eq!(stale.body["marketplace_checkout_fee"], quote);
        let limited = Halt::Limited(12).answer(false).unwrap();
        assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            limited.body["error"]["surface"],
            "payments.card-decline.fingerprint"
        );
        assert_eq!(limited.body["error"]["retryAfterSeconds"], 12);
    }

    #[test]
    fn what_the_sellers_get_stands_where_it_always_did() {
        let payment = json!({
            "payment_id": "pay_1", "processor_amount": "2.00", "saved_checkout_instrument_id": null, "status": "captured",
        });
        let first = json!({
            "marketplaceSalesFeeAmount": "0.10", "sellerNetAmount": "1.90", "sellerPayoutAmount": "1.80",
            "sellerPayouts": [],
        });
        let told = with_sellers(payment.as_object().unwrap().clone(), &first);
        assert_eq!(
            Value::Object(told).to_string(),
            json!({
                "payment_id": "pay_1", "processor_amount": "2.00", "marketplace_sales_fee_amount": "0.10",
                "saved_checkout_instrument_id": null, "seller_net_amount": "1.90", "seller_payout_amount": "1.80",
                "seller_payouts": [], "status": "captured",
            })
            .to_string()
        );
    }
}
