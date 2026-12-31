//! What Stripe tells of payouts and payout accounts: `processMoneyMovementWebhook` of `payout-provider-events.ts`,
//! `parseMoneyMovementWebhook` of infrastructure/stripe-connect, and how `route.ts` answers it.
//!
//! Stripe sends a delivery again until it is answered with 200. So what cannot be done now is answered with 400,
//! and what will never be done with 200.

use crate::{
    account::Account,
    reported::{Books, Report, Trouble},
    signals::Signal,
};
use chase_sets_api_mounts::{Answer, coerce};
use chase_sets_event_store::{DbError, Param, Pool, Type, now};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use chase_sets_settlement_payout_check_runner::records::PROVIDER;
use chase_sets_stripe::{
    accounts::AccountsApi,
    webhooks::{Refused, Secrets},
};
use http::StatusCode;
use opentelemetry::{KeyValue, global, metrics::Counter};
use serde_json::{Value, json};
use std::sync::OnceLock;

/// `hasProcessedProviderWebhookEvent`
const PROCESSED: &str =
    "SELECT 1 FROM settlement_money_movement_webhook_events WHERE provider_event_id = $1 LIMIT 1";
/// `recordProviderWebhookEvent`
const RECORD: &str = "INSERT INTO settlement_money_movement_webhook_events \
        (provider_event_id, provider_name, event_kind, provider_object_reference, received_at) \
    VALUES ($1, $2, $3, $4, $5::text::timestamptz) \
    ON CONFLICT (provider_event_id) DO NOTHING";

/// The whole number JavaScript still tells from the next one.
const SAFE: f64 = 9_007_199_254_740_991.0;

/// `ProviderWebhookFailureClass`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    /// With why, for whoever sent it.
    Signature(&'static str),
    Unknown,
    Schema,
    Failure,
    /// It was taken in before.
    Repeated,
}

impl Class {
    fn name(self) -> &'static str {
        match self {
            Self::Signature(_) => "signature-invalid",
            Self::Unknown => "unknown-event",
            Self::Schema => "schema-mismatch",
            Self::Failure => "handler-failure",
            Self::Repeated => "inbox-conflict",
        }
    }

    /// `providerWebhookFailureResponse`
    fn answer(self) -> Answer {
        let (code, message) = match self {
            Self::Signature(why) => ("provider_webhook_signature_invalid", why),
            Self::Failure => (
                "provider_webhook_handler_failure",
                "Provider webhook handler failed.",
            ),
            _ => {
                return Answer::ok(json!({
                    "received": true,
                    "ignored": true,
                    "failure_class": self.name(),
                }));
            }
        };
        let error = json!({
            "code": code,
            "message": message,
            "failure_class": self.name(),
            "retryable": true,
        });
        Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }))
    }
}

/// What a delivery is about.
#[derive(Debug, PartialEq, Eq)]
enum Told {
    /// How the payout account with this name is has changed. Stripe has to be asked how it is now.
    Account(String),
    Paid(Report),
    Failed(Report),
}

#[derive(Debug, PartialEq, Eq)]
struct Event {
    /// What it is known by when it comes again.
    id: String,
    told: Told,
}

/// Why there is nothing to take in.
#[derive(Debug, PartialEq, Eq)]
enum Unread {
    Class(Class),
    /// A payout without a name. It is answered as received, without a word why.
    Nameless,
    /// JavaScript throws, or this host cannot tell what it would do.
    Unclear,
}

/// `value?.trim() || null` of what may be no text.
fn named(value: &Value) -> Option<&str> {
    value.as_str().map(js::trim).filter(|name| !name.is_empty())
}

/// `stripeEventOccurredAt`
fn occurred_at(created: &Value) -> Result<String, Unread> {
    let seconds = |seconds: f64| {
        let ms = seconds * 1_000.0;
        if !ms.is_finite() {
            return Ok(now());
        }
        let ms = ms.trunc();
        let is_a_time = ms.abs() <= 8.64e15;
        let at = is_a_time.then(|| time::iso(ms as i64)).flatten();
        at.ok_or(Unread::Unclear)
    };
    match created {
        Value::Number(created) => seconds(created.as_f64().ok_or(Unread::Unclear)?),
        Value::String(created) => {
            let digits = js::trim(created);
            if !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()) {
                return seconds(digits.parse().map_err(|_| Unread::Unclear)?);
            }
            // V8 reads no time without a digit, and a day alone as its start in UTC.
            if !created.bytes().any(|byte| byte.is_ascii_digit()) {
                return Ok(now());
            }
            let is_a_day = created.len() == 10 && !created.contains(char::is_whitespace);
            let start = is_a_day.then(|| format!("{created}T00:00:00Z"));
            match time::parse(start.as_deref().unwrap_or(created)) {
                Parsed::Ms(ms) => time::iso(ms).ok_or(Unread::Unclear),
                Parsed::NaN => Ok(now()),
                Parsed::Unknown => Err(Unread::Unclear),
            }
        }
        _ => Ok(now()),
    }
}

/// `providerEventIdFromEvent`
fn id(event: &Value, reference: &str) -> String {
    let kind = event["type"].as_str().unwrap_or("event");
    named(&event["id"]).map_or_else(|| format!("stripe:{kind}:{reference}"), str::to_owned)
}

/// `handlesReadinessWebhook`: each interface has its own names.
fn is_of_an_account(kind: &str, api: AccountsApi) -> bool {
    match api {
        AccountsApi::V1 => kind == "account.updated",
        AccountsApi::V2 => matches!(
            kind,
            "v2.core.account[requirements].updated" | "v2.core.account.updated"
        ),
    }
}

/// `Number.isSafeInteger`
fn whole(amount: &Value) -> Option<i64> {
    let amount = amount.as_f64()?;
    (amount.fract() == 0.0 && amount.abs() <= SAFE).then_some(amount as i64)
}

fn read(event: &Value, api: AccountsApi) -> Result<Event, Unread> {
    let kind = event["type"].as_str().unwrap_or_default();
    let object = &event["data"]["object"];
    if is_of_an_account(kind, api) {
        let names = [
            &object["id"],
            &event["related_object"]["id"],
            &event["account"],
        ];
        let reference = names.into_iter().find_map(named);
        let reference = reference.ok_or(Unread::Class(Class::Schema))?.to_owned();
        // When it was is not used, but has to be a time.
        occurred_at(&event["created"])?;
        return Ok(Event {
            id: id(event, &reference),
            told: Told::Account(reference),
        });
    }
    if !(object.is_object() || object.is_array()) {
        return Err(Unread::Class(Class::Schema));
    }
    let at = occurred_at(&event["created"])?;
    let usual = match kind {
        "payout.paid" => "paid",
        "payout.failed" => "failed",
        _ => return Err(Unread::Class(Class::Unknown)),
    };
    let reference = coerce::text(object.get("id")).ok_or(Unread::Unclear)?;
    let reference = js::trim(&reference).to_owned();
    if reference.is_empty() {
        return Err(Unread::Nameless);
    }
    let text = |name: &str| object[name].as_str().map(str::to_owned);
    let currency = text("currency").map(|currency| js::trim(&currency).to_lowercase());
    let has_failed = kind == "payout.failed";
    let report = Report {
        payout: named(&object["metadata"]["payout_id"]).map(str::to_owned),
        status: match &object["status"] {
            Value::Null => usual.into(),
            status => coerce::string(status).ok_or(Unread::Unclear)?,
        },
        cents: whole(&object["amount"]),
        currency: currency.filter(|currency| !currency.is_empty()),
        failure_code: has_failed.then(|| text("failure_code")).flatten(),
        failure_message: has_failed.then(|| text("failure_message")).flatten(),
        at,
        reference,
    };
    Ok(Event {
        id: id(event, &report.reference),
        told: if has_failed {
            Told::Failed(report)
        } else {
            Told::Paid(report)
        },
    })
}

impl Event {
    /// Its name in the inbox, and that of what it is about at Stripe.
    fn names(&self) -> (&'static str, &str) {
        match &self.told {
            Told::Account(reference) => ("payout-readiness-updated", reference),
            Told::Paid(report) => ("payout-completed", &report.reference),
            Told::Failed(report) => ("payout-failed", &report.reference),
        }
    }

    /// Whether it was taken in before.
    async fn is_known(&self, db: &Pool) -> Result<bool, DbError> {
        let mut db = db.session().await?;
        let rows = db.query(PROCESSED, &[(&self.id, Type::TEXT)]).await?;
        Ok(!rows.is_empty())
    }

    /// Remembers that it was taken in. False where somebody else did so meanwhile.
    async fn keep(&self, db: &Pool) -> Result<bool, DbError> {
        let ((kind, reference), at) = (self.names(), now());
        let params: [Param<'_>; 5] = [
            (&self.id, Type::TEXT),
            (&PROVIDER, Type::TEXT),
            (&kind, Type::TEXT),
            (&reference, Type::TEXT),
            (&at, Type::TEXT),
        ];
        Ok(db.session().await?.execute(RECORD, &params).await? > 0)
    }
}

/// How a delivery ended, for the count and the log: `recordProviderWebhookIngestion`. No word of Stripe's is in it
/// but the name of the event and its kind.
fn count(class: Option<Class>, id: Option<&str>, kind: Option<&str>) {
    static INGESTED: OnceLock<Counter<u64>> = OnceLock::new();
    let is_failure = matches!(class, Some(Class::Signature(_) | Class::Failure));
    let status = if is_failure { 400 } else { 200 };
    let outcome = match class {
        None => "processed",
        Some(_) if is_failure => "failed",
        Some(_) => "ignored",
    };
    let class = class.map_or("none", Class::name);
    let ingested = INGESTED.get_or_init(|| {
        global::meter("@chase-sets/observability")
            .u64_counter("chase_sets_stripe_webhook_ingestion_total")
            .build()
    });
    ingested.add(
        1,
        &[
            KeyValue::new("endpoint", "settlement"),
            KeyValue::new("failure_class", class),
            KeyValue::new("outcome", outcome),
            KeyValue::new("status_code", status),
            KeyValue::new("retryable", if is_failure { "true" } else { "false" }),
            KeyValue::new("event_kind", label(kind)),
            KeyValue::new("invariant_code", "none"),
        ],
    );
    macro_rules! log {
        ($level:ident, $words:literal) => {
            tracing::$level!(
                r#type = "provider.webhook.ingestion",
                endpoint = "settlement",
                failure_class = class,
                outcome,
                status_code = status,
                retryable = is_failure,
                provider_event_id = id,
                event_kind = kind,
                $words
            )
        };
    }
    match outcome {
        "failed" => log!(error, "Provider webhook ingestion failed."),
        "ignored" => log!(warn, "Provider webhook ingestion classified."),
        _ => log!(info, "Provider webhook ingestion completed."),
    }
}

/// `boundedMetricLabel`
fn label(kind: Option<&str>) -> String {
    let kind = kind.map(js::trim).unwrap_or_default();
    let mut label = String::new();
    let mut is_replaced = false;
    for char in kind.chars() {
        if char.is_ascii_alphanumeric() || "_.-".contains(char) {
            label.push(char);
            is_replaced = false;
        } else if !is_replaced {
            label.push('_');
            is_replaced = true;
        }
    }
    label.truncate(80);
    if label.is_empty() {
        "none".into()
    } else {
        label
    }
}

fn received(is_ignored: bool) -> Answer {
    Answer::ok(json!({ "received": true, "ignored": is_ignored }))
}

impl Books<'_> {
    /// Takes in one delivery, and what to answer it with.
    pub async fn hear(&self, secrets: &Secrets, body: &[u8], signature: Option<&str>) -> Answer {
        let seconds = |at: &str| match time::parse(at) {
            Parsed::Ms(ms) => ms.div_euclid(1_000),
            Parsed::NaN | Parsed::Unknown => 0,
        };
        let refused = |class: Class, id: Option<&str>, kind: Option<&str>| {
            count(Some(class), id, kind);
            class.answer()
        };
        let stripe_s = match secrets.event(body, signature, seconds(&now())) {
            Ok(event) => event,
            Err(Refused::Signature(why)) => return refused(Class::Signature(why), None, None),
            Err(Refused::Malformed) => return refused(Class::Schema, None, None),
            Err(Refused::Unreadable) => {
                Trouble::of("it is JSON that cannot be held here").log();
                return refused(Class::Failure, None, None);
            }
        };
        let event = match read(&stripe_s, self.stripe.accounts()) {
            Ok(event) => event,
            Err(Unread::Nameless) => {
                Signal::MoneyWebhookIgnored.record(None, None);
                count(Some(Class::Unknown), None, None);
                return received(true);
            }
            Err(Unread::Class(class)) => {
                let (id, kind) = (stripe_s["id"].as_str(), stripe_s["type"].as_str());
                return refused(class, id, kind);
            }
            Err(Unread::Unclear) => return refused(Class::Failure, None, None),
        };
        // An account is asked for before it is known whether the event was taken in already. It only tells whose it is.
        let account = match &event.told {
            Told::Account(reference) => match self.account(reference).await {
                Ok(account) => Some(account),
                Err(trouble) => {
                    trouble.log();
                    return refused(Class::Failure, None, None);
                }
            },
            _ => None,
        };
        let (kind, _) = event.names();
        let class = match self.take_in(&event, account.as_ref()).await {
            Ok(Some(is_ignored)) => {
                count(None, Some(&event.id), Some(kind));
                return received(is_ignored);
            }
            Ok(None) => Class::Repeated,
            Err(trouble) => {
                trouble.log();
                Class::Failure
            }
        };
        refused(class, Some(&event.id), Some(kind))
    }

    /// `retrieveAccount`. No connection is held meanwhile.
    async fn account(&self, reference: &str) -> Result<Account, Trouble> {
        let told = self.stripe.account(reference).await;
        let told = told.map_err(|error| Trouble::Other(crate::setup::category(error)))?;
        Account::read(&told, self.stripe.accounts())
            .map_err(|_| Trouble::of("Stripe's answer could not be read."))
    }

    /// Whether it changed nothing. None where it was taken in before.
    async fn take_in(
        &self,
        event: &Event,
        account: Option<&Account>,
    ) -> Result<Option<bool>, Trouble> {
        if event.is_known(self.db).await? {
            Signal::MoneyWebhookIgnored.record(None, None);
            return Ok(None);
        }
        let is_changed = match (&event.told, account) {
            (Told::Paid(report), _) => self.paid(report).await?,
            (Told::Failed(report), _) => self.failed(report).await?,
            (Told::Account(reference), Some(account)) => {
                self.set_up(account.owner.as_deref(), reference).await?
            }
            (Told::Account(_), None) => return Err(Trouble::of("nobody asked for the account")),
        };
        Ok(event.keep(self.db).await?.then_some(!is_changed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payout(kind: &str, object: Value) -> Result<Event, Unread> {
        let event = json!({ "id": " evt_1 ", "type": kind, "created": 1_767_000_000, "data": { "object": object } });
        read(&event, AccountsApi::V2)
    }

    #[test]
    fn a_payout_is_told_by_its_name_and_its_money() {
        let whole = json!({
            "id": " po_1 ",
            "status": "paid",
            "amount": 1_250,
            "currency": " USD ",
            "metadata": { "payout_id": " pyo_1 " },
            "failure_code": "account_closed",
            "failure_message": "The bank account has been closed.",
        });
        let paid = payout("payout.paid", whole.clone()).unwrap();
        let mut report = Report {
            reference: "po_1".into(),
            payout: Some("pyo_1".into()),
            status: "paid".into(),
            cents: Some(1_250),
            currency: Some("usd".into()),
            failure_code: None,
            failure_message: None,
            at: "2025-12-29T09:20:00.000Z".into(),
        };
        assert_eq!(paid.id, "evt_1");
        assert_eq!(paid.names(), ("payout-completed", "po_1"));
        assert_eq!(paid.told, Told::Paid(report.clone()));
        report.failure_code = Some("account_closed".into());
        report.failure_message = Some("The bank account has been closed.".into());
        let failed = payout("payout.failed", whole).unwrap();
        assert_eq!(failed.names(), ("payout-failed", "po_1"));
        assert_eq!(failed.told, Told::Failed(report));

        let bare = payout(
            "payout.failed",
            json!({ "id": 5, "amount": 0.5, "currency": " " }),
        );
        let Told::Failed(bare) = bare.unwrap().told else {
            panic!("it is another event");
        };
        assert_eq!((&*bare.reference, &*bare.status), ("5", "failed"));
        assert_eq!((bare.cents, bare.currency, bare.payout), (None, None, None));
    }

    #[test]
    fn what_cannot_be_taken_in_says_why() {
        for (kind, object, why) in [
            ("payout.paid", Value::Null, Unread::Class(Class::Schema)),
            ("payout.paid", json!("po_1"), Unread::Class(Class::Schema)),
            ("payout.paid", json!({}), Unread::Nameless),
            ("payout.failed", json!({ "id": " " }), Unread::Nameless),
            ("payout.failed", json!([]), Unread::Nameless),
            ("charge.failed", Value::Null, Unread::Class(Class::Schema)),
            ("charge.failed", json!({}), Unread::Class(Class::Unknown)),
            ("account.updated", json!({}), Unread::Class(Class::Unknown)),
            ("", json!({}), Unread::Class(Class::Unknown)),
        ] {
            assert_eq!(payout(kind, object), Err(why), "{kind}");
        }
    }

    #[test]
    fn a_payout_account_is_named_in_one_of_three_places() {
        const V2: &str = "v2.core.account[requirements].updated";
        let named = |event: Value, api| match read(&event, api) {
            Ok(Event {
                id,
                told: Told::Account(name),
                ..
            }) => Ok((id, name)),
            Ok(_) => panic!("it is another event"),
            Err(unread) => Err(unread),
        };
        let own = |name: &str| Ok(("evt_1".to_owned(), name.to_owned()));
        for (event, api, told) in [
            (
                json!({ "id": "evt_1", "type": V2, "related_object": { "id": " acct_1 " }, "account": "acct_2" }),
                AccountsApi::V2,
                own("acct_1"),
            ),
            (
                json!({ "id": "evt_1", "type": "v2.core.account.updated", "account": "acct_2" }),
                AccountsApi::V2,
                own("acct_2"),
            ),
            (
                json!({ "id": "evt_1", "type": "account.updated", "data": { "object": { "id": "acct_3" } }, "account": "acct_2" }),
                AccountsApi::V1,
                own("acct_3"),
            ),
            (
                json!({ "id": " ", "type": "account.updated", "account": "acct_2" }),
                AccountsApi::V1,
                Ok(("stripe:account.updated:acct_2".into(), "acct_2".into())),
            ),
            (
                json!({ "id": "evt_1", "type": "account.updated", "account": 5 }),
                AccountsApi::V1,
                Err(Unread::Class(Class::Schema)),
            ),
            (
                json!({ "id": "evt_1", "type": V2, "account": "acct_2" }),
                AccountsApi::V1,
                Err(Unread::Class(Class::Schema)),
            ),
        ] {
            assert_eq!(named(event.clone(), api), told, "{event}");
        }
    }

    #[test]
    fn an_event_has_a_time_in_seconds_or_in_words() {
        for (created, told) in [
            (json!(1.0005), "1970-01-01T00:00:01.000Z"),
            (json!(" 12 "), "1970-01-01T00:00:12.000Z"),
            (json!("2026-01-02T03:04:05Z"), "2026-01-02T03:04:05.000Z"),
            (json!("2026-01-02"), "2026-01-02T00:00:00.000Z"),
        ] {
            assert_eq!(occurred_at(&created), Ok(told.into()));
        }
        for created in [json!(1e300), json!("2026-02-30"), json!("2 Jan 2026")] {
            assert_eq!(occurred_at(&created), Err(Unread::Unclear));
        }
        for created in [json!(null), json!(true), json!(""), json!("soon")] {
            assert!(*occurred_at(&created).unwrap() >= now()[..10]);
        }
    }

    #[test]
    fn stripe_sends_again_what_could_not_be_done() {
        let told = |class: Class| {
            let answer = class.answer();
            (answer.status.as_u16(), answer.body.clone())
        };
        for class in [Class::Unknown, Class::Schema, Class::Repeated] {
            let ignored =
                json!({ "received": true, "ignored": true, "failure_class": class.name() });
            assert_eq!(told(class), (200, ignored));
        }
        let error = json!({ "error": {
            "code": "provider_webhook_signature_invalid",
            "message": "Why.",
            "failure_class": "signature-invalid",
            "retryable": true,
        } });
        assert_eq!(told(Class::Signature("Why.")), (400, error));
        assert_eq!(told(Class::Failure).0, 400);
    }

    #[test]
    fn a_label_is_short_and_plain() {
        for (kind, told) in [
            (None, "none"),
            (Some(" "), "none"),
            (Some("payout.paid"), "payout.paid"),
            (
                Some("v2.core.account[requirements].updated"),
                "v2.core.account_requirements_.updated",
            ),
            (Some("é é"), "_"),
        ] {
            assert_eq!(label(kind), told);
        }
        assert_eq!(label(Some(&"a".repeat(99))).len(), 80);
    }
}
