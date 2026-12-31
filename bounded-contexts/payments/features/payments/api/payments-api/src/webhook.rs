//! What Stripe tells of payments and saved payment methods: `processWebhook` of `runtime.ts`,
//! `createPaymentWebhookRunner` of `webhook-transaction.ts`, and how `route.ts` answers it.
//!
//! Stripe sends a delivery again until it is answered with 200. So what cannot be done now is answered with 400, and what
//! will never be done with 200. A delivery is kept in an inbox in the transaction of what it changes, so it changes
//! that once, however often and at however many hosts it comes.
//!
//! What this host does not take in yet is left to the TypeScript API, and nothing of it is stored here: money that is added
//! to a balance.

mod asides;
mod course;
pub mod declines;
mod effects;
mod intents;
mod refunds;
mod saved;

use crate::NAME;
use chase_sets_api_mounts::{
    Answer, Commits, Failed, Limit,
    reports::{Class, Ingested, Unclear, now_in_seconds, occurred_at},
};
use chase_sets_event_store::{
    Context, DbError, Param, Pool, Session, StoreError, Stored, Type, now,
};
use chase_sets_stripe::{
    Stripe,
    events::{self, Event, Happened},
    webhooks::{Refused, Secrets},
};
use serde_json::{Value, json};
use std::borrow::Cow;

/// `recordProviderWebhookEvent`
const RECEIVE: &str = "\
INSERT INTO payments_provider_webhook_events (
  provider_event_id, provider_name, event_kind, provider_object_reference, received_at
) VALUES ($1, 'stripe', $2, $3, $4::text::timestamptz)
ON CONFLICT (provider_event_id) DO NOTHING";

/// `fundingIdForProcessorReference`
const FUNDING: &str =
    "SELECT 1 FROM payments_wallet_funding_pages WHERE processor_payment_reference = $1 LIMIT 1";
/// How the id of a payment into a balance begins.
const FUNDED: &str = "wfp_";

const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const MARK: &str = "SAVEPOINT payment_webhook_processing";
const BACK: &str = "ROLLBACK TO SAVEPOINT payment_webhook_processing";

/// One delivery, with what Stripe was asked for besides.
#[derive(Debug)]
struct Delivery {
    id: String,
    /// When it happened.
    at: String,
    event: Event,
}

/// Why a delivery was not taken in.
#[derive(Debug, PartialEq, Eq)]
enum Trouble {
    /// The TypeScript API takes it in. Nothing of it stays here.
    Left,
    /// The payment will never take it, by this rule. Stripe is not to send it again.
    Never(&'static str),
    /// What it is about is not known here yet.
    Early(&'static str),
    Refused(&'static str),
    /// Refused as well, in words that name what it is about.
    Rule(String),
    Provider(String),
    /// A few words that are safe to log.
    Other(String),
}

impl Trouble {
    fn of(why: &str) -> Self {
        Self::Other(why.to_owned())
    }

    fn why(&self) -> Cow<'_, str> {
        match self {
            Self::Left => "it is left to the TypeScript API".into(),
            Self::Never(why) | Self::Early(why) | Self::Refused(why) => (*why).into(),
            Self::Provider(why) => format!("Stripe: {why}").into(),
            Self::Rule(why) | Self::Other(why) => why.into(),
        }
    }

    /// `paymentWebhookFailureCause`
    fn cause(&self) -> &'static str {
        match self {
            Self::Early(_) => "payment_webhook_target_not_ready",
            Self::Never(_) | Self::Refused(_) | Self::Rule(_) => "PaymentsDomainError",
            Self::Provider(_) => "ProviderAdapterError",
            Self::Left | Self::Other(_) => "Error",
        }
    }
}

impl From<DbError> for Trouble {
    fn from(error: DbError) -> Self {
        Self::Other(error.to_string())
    }
}

impl From<StoreError> for Trouble {
    fn from(error: StoreError) -> Self {
        Self::Other(error.to_string())
    }
}

impl From<Failed> for Trouble {
    fn from(Failed(why): Failed) -> Self {
        Self::Other(why)
    }
}

impl From<Unclear> for Trouble {
    fn from(_: Unclear) -> Self {
        Self::of("a time could not be read")
    }
}

impl From<chase_sets_stripe::Error> for Trouble {
    fn from(error: chase_sets_stripe::Error) -> Self {
        Self::Provider(format!("{error:?}"))
    }
}

/// What came of a delivery that is answered with 200: `PaymentWebhookResult`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Told {
    is_ignored: bool,
    class: Option<Class>,
    /// The rule that will never let it in.
    invariant: Option<&'static str>,
    /// What an operator is told of it in the log.
    cause: Option<&'static str>,
}

const DONE: Told = Told {
    is_ignored: false,
    class: None,
    invariant: None,
    cause: None,
};
const IGNORED: Told = Told {
    is_ignored: true,
    ..DONE
};
/// It names a payment of ours, and something at Stripe that is not that payment's.
const OF_ANOTHER: Told = Told {
    class: Some(Class::Failure),
    cause: Some("payment_webhook_reference_mismatch"),
    ..IGNORED
};

impl Told {
    const fn classed(class: Class) -> Self {
        Self {
            class: Some(class),
            ..IGNORED
        }
    }

    fn answer(self) -> Answer {
        let mut told = json!({ "received": true, "ignored": self.is_ignored });
        if let Some(class) = self.class {
            told["failure_class"] = class.name().into();
        }
        Answer::ok(told)
    }
}

/// Nobody is signed in: the signature says who sent it.
fn context() -> Context {
    Context {
        tenant_id: "tnt_identity".into(),
        performed_by_user_id: "usr_identity_system".into(),
        for_account_id: "acc_identity_system".into(),
        trace: None,
    }
}

/// `webhookKindsNamedByIntent`: what Stripe tells with the payment intent alone, also of a payment that was made in a
/// Checkout Session and is known by that session.
fn is_named_by_intent(happened: Happened) -> bool {
    matches!(
        happened,
        Happened::Refunded
            | Happened::Disputed
            | Happened::FraudWarning
            | Happened::ReviewOpened
            | Happened::ReviewClosed
    )
}

/// Whether `walletFunding.processWebhook` is asked about it.
fn may_be_funding(happened: Happened) -> bool {
    !matches!(
        happened,
        Happened::MethodSaved
            | Happened::MethodNotSaved
            | Happened::MethodDetached
            | Happened::TokenUsed
            | Happened::TokenDeactivated
    )
}

impl Delivery {
    /// What the inbox says it is about.
    fn object(&self) -> &str {
        let event = &self.event;
        let (object, payment) = (event.object.as_deref(), event.payment.as_deref());
        let named = match event.happened {
            Happened::TokenUsed | Happened::TokenDeactivated => object.or(payment),
            _ => payment.or(object),
        };
        named.unwrap_or(&event.reference)
    }
}

/// Takes in what Stripe tells.
pub struct Ear<'a> {
    pub db: &'a Pool,
    pub stripe: &'a Stripe,
    /// How often a card may be declined before that is logged.
    pub declines: Limit,
    pub commits: &'a Commits,
}

impl Ear<'_> {
    pub async fn hear(&self, secrets: &Secrets, body: &[u8], signature: Option<&str>) -> Answer {
        let refused = |class: Class, id: Option<&str>, kind: Option<&str>| {
            Ingested::classed(NAME, class, id, kind).record();
            class.answer()
        };
        let failed = |trouble: &Trouble, id: Option<&str>, kind: Option<&str>| {
            let reason = trouble.why();
            tracing::warn!(%reason, "A report from Stripe was not taken in.");
            Ingested {
                cause: Some(trouble.cause()),
                ..Ingested::classed(NAME, Class::Failure, id, kind)
            }
            .record();
            Class::Failure.answer()
        };
        let raw = match secrets.event(body, signature, now_in_seconds()) {
            Ok(event) => event,
            Err(Refused::Signature(why)) => return refused(Class::Signature(why), None, None),
            Err(Refused::Malformed) => return refused(Class::Schema, None, None),
            // The TypeScript can hold it.
            Err(Refused::Unreadable) => return Answer::relayed(),
        };
        let delivery = match self.read(&raw).await {
            Ok(Read::Whole(delivery)) => *delivery,
            Ok(Read::Unknown) => {
                return refused(Class::Unknown, raw["id"].as_str(), raw["type"].as_str());
            }
            Ok(Read::Left) => return Answer::relayed(),
            Err(trouble) => return failed(&trouble, None, None),
        };
        let kind = Some(delivery.event.happened.as_str());
        match self.is_of_a_funding(&delivery.event).await {
            Ok(true) => return Answer::relayed(),
            Ok(false) => {}
            Err(trouble) => return failed(&trouble, Some(&delivery.id), kind),
        }
        let taken = match self.named(&delivery).await {
            Ok(named) => self.take_in(&delivery, &named).await,
            Err(trouble) => Err(trouble),
        };
        match taken {
            Ok(told) => {
                Ingested {
                    endpoint: NAME,
                    class: told.class,
                    is_ignored: told.is_ignored,
                    id: Some(&delivery.id),
                    kind,
                    invariant: told.invariant,
                    cause: told.cause,
                    ..Ingested::default()
                }
                .record();
                told.answer()
            }
            Err(Trouble::Left) => Answer::relayed(),
            Err(trouble) => failed(&trouble, Some(&delivery.id), kind),
        }
    }

    /// `parseWebhook`. No connection is held meanwhile.
    async fn read(&self, raw: &Value) -> Result<Read, Trouble> {
        let at = occurred_at(&raw["created"]);
        let Some(event) = events::read(raw)? else {
            // The TypeScript reads the time of whatever is about something.
            if !raw["data"]["object"].is_null() {
                at?;
            }
            return Ok(Read::Unknown);
        };
        let is_funded = |event: &Event| {
            let payment = event.payment.as_deref();
            may_be_funding(event.happened) && payment.is_some_and(|id| id.starts_with(FUNDED))
        };
        if is_funded(&event) {
            return Ok(Read::Left);
        }
        let at = at?;
        let event = self.stripe.completed(event, raw).await?;
        if is_funded(&event) {
            return Ok(Read::Left);
        }
        Ok(Read::Whole(Box::new(Delivery {
            id: raw["id"].as_str().unwrap_or_default().to_owned(),
            at,
            event,
        })))
    }

    /// Whether a payment into a balance has its name at Stripe.
    async fn is_of_a_funding(&self, event: &Event) -> Result<bool, Trouble> {
        if !may_be_funding(event.happened) {
            return Ok(false);
        }
        is_of_a_funding(&mut self.db.session().await?, &event.reference).await
    }

    /// `runWebhookTransaction`. An error leaves the transaction open, and dropping its session ends it.
    async fn take_in(&self, delivery: &Delivery, named: &intents::Named) -> Result<Told, Trouble> {
        let mut db = self.db.session().await?;
        declines::record(&mut db, delivery, self.declines).await?;
        db.begin().await?;
        let of: [Param<'_>; 4] = [
            (&delivery.id, Type::TEXT),
            (&delivery.event.happened.as_str(), Type::TEXT),
            (&delivery.object(), Type::TEXT),
            (&now(), Type::TEXT),
        ];
        if db.execute(RECEIVE, &of).await? == 0 {
            db.commit().await?;
            return Ok(Told::classed(Class::Repeated));
        }
        db.execute(MARK, &[]).await?;
        let mut work = Work {
            db: &mut db,
            delivery,
            named,
            stored: Vec::new(),
            effect: None,
        };
        let told = work.happen().await;
        let Work { stored, effect, .. } = work;
        let told = match told {
            Err(Trouble::Never(rule)) => {
                // It stays in the inbox, and nothing else does.
                db.execute(BACK, &[]).await?;
                db.commit().await?;
                return Ok(Told {
                    invariant: Some(rule),
                    ..Told::classed(Class::Failure)
                });
            }
            told => told?,
        };
        db.commit().await?;
        drop(db);
        self.commits.record(NAME, &stored);
        if let Some(effect) = effect.filter(|_| !told.is_ignored) {
            effects::attempt(self.db, self.stripe, &effect).await;
        }
        Ok(told)
    }
}

/// What is named after something at Stripe.
fn name_of(prefix: &str, reference: &str) -> String {
    let words = reference.split(|c: char| !c.is_ascii_alphanumeric());
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    format!("{prefix}_{}", words.join("_"))
}

async fn is_of_a_funding(db: &mut Session, reference: &str) -> Result<bool, Trouble> {
    let rows = db.query(FUNDING, &[(&reference, Type::TEXT)]).await?;
    Ok(!rows.is_empty())
}

enum Read {
    Whole(Box<Delivery>),
    /// Nobody takes it in.
    Unknown,
    /// The TypeScript API takes it in.
    Left,
}

/// One delivery in its transaction.
struct Work<'a> {
    db: &'a mut Session,
    delivery: &'a Delivery,
    /// What Stripe said of the payment intent it names.
    named: &'a intents::Named,
    stored: Vec<Stored>,
    /// What is tried once this is stored.
    effect: Option<effects::Effect>,
}

impl Work<'_> {
    /// Held until the transaction ends, by everybody who changes what has this name.
    async fn lock(&mut self, name: &str) -> Result<(), Trouble> {
        let name = format!("payments:{name}");
        self.db.query(LOCK, &[(&name, Type::TEXT)]).await?;
        Ok(())
    }

    async fn happen(&mut self) -> Result<Told, Trouble> {
        let event = &self.delivery.event;
        self.lock(&format!("target:stripe:{}", event.reference))
            .await?;
        match event.happened {
            Happened::TokenUsed | Happened::TokenDeactivated => Ok(IGNORED),
            Happened::MethodSaved => self.method_saved().await,
            Happened::MethodNotSaved => self.setup_failed().await,
            Happened::MethodDetached => self.method_detached().await,
            _ => self.go_on().await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delivery(kind: &str, object: &Value) -> Delivery {
        let raw = json!({ "id": "evt_1", "type": kind, "data": { "object": object } });
        Delivery {
            id: "evt_1".into(),
            at: String::new(),
            event: events::read(&raw).unwrap().unwrap(),
        }
    }

    #[test]
    fn the_inbox_names_what_a_report_is_about() {
        let named = json!({ "payment_id": "pay_1" });
        let whole = json!({ "id": "x_1", "payment_intent": "pi_1", "metadata": named });
        let bare = json!({ "id": "x_1", "payment_intent": "pi_1" });
        for (kind, object, name) in [
            ("payment_intent.succeeded", &whole, "pay_1"),
            ("payment_intent.succeeded", &bare, "x_1"),
            ("charge.dispute.created", &whole, "pay_1"),
            ("charge.dispute.created", &bare, "x_1"),
            ("shared_payment.granted_token.used", &whole, "x_1"),
            (
                "shared_payment.granted_token.used",
                &json!({ "metadata": named }),
                "pay_1",
            ),
            ("shared_payment.granted_token.used", &json!({}), "evt_1"),
        ] {
            assert_eq!(delivery(kind, object).object(), name, "{kind} {object}");
        }
    }

    #[test]
    fn only_what_is_paid_can_be_for_a_balance() {
        for (kind, may_be) in [
            ("payment_intent.succeeded", true),
            ("payment_intent.canceled", true),
            ("charge.dispute.created", true),
            ("review.opened", true),
            ("setup_intent.succeeded", false),
            ("payment_method.detached", false),
            ("shared_payment.granted_token.used", false),
        ] {
            let object = json!({ "id": "x_1", "payment_intent": "pi_1", "type": "card" });
            let happened = delivery(kind, &object).event.happened;
            assert_eq!(may_be_funding(happened), may_be, "{kind}");
        }
    }

    #[test]
    fn what_is_named_after_stripe_s_name_has_only_letters_and_digits() {
        for (reference, name) in [
            ("pm_1ABC", "sci_pm_1ABC"),
            ("pm-1..2", "sci_pm_1_2"),
            ("_pm_1_", "sci_pm_1"),
        ] {
            assert_eq!(name_of("sci", reference), name);
        }
    }

    #[test]
    fn stripe_is_told_whether_it_was_taken_in() {
        for (told, body) in [
            (DONE, json!({ "received": true, "ignored": false })),
            (IGNORED, json!({ "received": true, "ignored": true })),
            (
                OF_ANOTHER,
                json!({ "received": true, "ignored": true, "failure_class": "handler-failure" }),
            ),
            (
                Told::classed(Class::Repeated),
                json!({ "received": true, "ignored": true, "failure_class": "inbox-conflict" }),
            ),
        ] {
            assert_eq!(told.answer(), Answer::ok(body));
        }
    }
}
