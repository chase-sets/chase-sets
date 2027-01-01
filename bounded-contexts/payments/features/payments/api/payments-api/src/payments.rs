//! An account's payments: `getAccountPayment`, `getPaymentMoneyTimeline` and `getCheckoutPaymentStart`
//! of `runtime.ts`, with the queries behind them.

use crate::{Row, disputes, fold, text};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Pool, Stored, Type, read_stream};
use chase_sets_projection_runner::{js, time};
use chase_sets_stripe::{
    Stripe,
    payments::{Deposits, Payment},
};
use http::StatusCode;
use serde_json::{Value, json};

/// `paymentSelect` without what `buyerPayment` leaves out.
const PAGE: &str = "\
SELECT
  payment_id,
  buyer_account_id,
  order_ids,
  order_refund_caps,
  amount::text AS amount,
  balance_credit_amount::text AS balance_credit_amount,
  processor_amount::text AS processor_amount,
  marketplace_checkout_fee_amount::text AS marketplace_checkout_fee_amount,
  marketplace_checkout_fee_policy_version,
  marketplace_checkout_fee_quote_fingerprint,
  payment_method_category,
  saved_checkout_instrument_id,
  currency_code,
  processor_name,
  processor_payment_kind,
  processor_payment_reference,
  processor_client_secret,
  processor_redirect_url,
  processor_status,
  source_context,
  source_reference_id,
  status,
  failure_code,
  failure_message,
  created_at,
  updated_at,
  captured_at,
  failed_at,
  cancelled_at,
  refunded_at,
  refunded_amount::text AS refunded_amount,
  order_refunded_amounts,
  disputed_at
FROM payments_payment_pages
WHERE payment_id = $1
  AND buyer_account_id = $2";

const PROVIDER_EVENTS: &str = "\
SELECT
  provider_event_id,
  provider_name,
  event_kind,
  provider_object_reference,
  received_at
FROM payments_provider_webhook_events
WHERE provider_name = $1
  AND (
    provider_object_reference = $2
    OR provider_object_reference = $3
  )
ORDER BY received_at ASC, provider_event_id ASC
LIMIT 25";

/// `listPaymentProviderIdempotencyKeys`
const OPERATIONS: &str = "\
SELECT
  operation_key,
  operation_kind,
  provider_object_reference,
  created_at
FROM payments_provider_idempotency_keys
WHERE account_id = $1
ORDER BY created_at DESC, operation_key DESC
LIMIT 100";

/// `getPaymentBySource`
const STARTED: &str = "\
SELECT payment_id, status
FROM payments_payment_pages
WHERE source_context = $1
  AND source_reference_id = $2
  AND buyer_account_id = $3";

/// `getActivePaymentCreationReservationBySource`, with an ended one whose payment was recorded.
const RESERVED: &str = "\
SELECT payment_id, buyer_account_id
FROM payments_payment_creation_reservations
WHERE source_context = $1
  AND source_reference_id = $2
  AND (status = 'active' OR EXISTS (
    SELECT 1 FROM payments_provider_operations AS operation
    WHERE operation.operation_key = 'payment:' || payments_payment_creation_reservations.payment_id || ':create'
      AND operation.creation_protocol = 'record-before-send'
  ))
ORDER BY created_at ASC, payment_id ASC
LIMIT 1";

/// `withPaymentLock`: held by who changes the payment.
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

/// No payment has as many events, and no wallet funding.
pub(crate) const MOST_EVENTS: usize = 10_000;

pub(crate) const NOT_FOUND: &str = "Payment not found.";

fn not_found() -> Answer {
    Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND)
}

/// The payment as the projection has it.
async fn page(db: &Pool, account: &str, id: &str) -> Result<Option<Row>, Failed> {
    let binds = [Bind::Text(id), Bind::Text(account)];
    let row = all(db, PAGE, &binds).await?.into_iter().next();
    Ok(row.map(mapped))
}

/// `mapPaymentRow`
fn mapped(mut row: Row) -> Row {
    let is_amount = |one: &Value| one["orderId"].is_string() && one["amount"].is_string();
    let mut keep = |column: &str, is_kept: &dyn Fn(&Value) -> bool| {
        let kept = match row.get_mut(column).map(Value::take) {
            Some(Value::Array(mut values)) => {
                values.retain(is_kept);
                values
            }
            _ => Vec::new(),
        };
        row.insert(column.to_owned(), kept.into());
    };
    keep("order_ids", &Value::is_string);
    keep("order_refund_caps", &is_amount);
    keep("order_refunded_amounts", &is_amount);
    row
}

/// The events of a payment, once nobody is changing it.
pub(crate) async fn history(db: &Pool, id: &str) -> Result<Vec<Stored>, Failed> {
    let mut session = db.session().await?;
    session.begin().await?;
    let lock = format!("payments:payment:{id}");
    session.query(LOCK, &[(&lock, Type::TEXT)]).await?;
    let stream = format!("payments.payment-{id}");
    let events = read_stream(&mut session, &stream, MOST_EVENTS).await?;
    session.commit().await?;
    Ok(events)
}

fn of(events: &[Stored]) -> impl Iterator<Item = (&str, &Value)> {
    let events = events.iter();
    events.map(|event| (event.kind.as_str(), &event.payload))
}

fn unreadable(_: fold::Malformed) -> Failed {
    Failed("a payment's events could not be read".into())
}

/// `loadExistingPaymentSnapshot`: the payment as its events tell it.
pub(crate) async fn recorded(db: &Pool, account: &str, id: &str) -> Result<Option<Row>, Failed> {
    let events = history(db, id).await?;
    let payment = fold::payment(of(&events)).map_err(unreadable)?;
    Ok(payment.filter(|payment| payment["buyer_account_id"] == account))
}

pub(crate) async fn provider_events(db: &Pool, payment: &Row) -> Result<Vec<Row>, Failed> {
    let id = text(payment, "payment_id")?;
    let reference = payment.get("processor_payment_reference");
    let reference = reference.and_then(Value::as_str).unwrap_or(id);
    let name = text(payment, "processor_name")?;
    let binds = [Bind::Text(name), Bind::Text(reference), Bind::Text(id)];
    all(db, PROVIDER_EVENTS, &binds).await
}

/// `publishable_key` is what a browser needs to confirm a payment with the provider. `stripe` is asked how a payment
/// stands that its buyer may still have to do something for.
pub async fn single(
    db: &Pool,
    stripe: Option<&Stripe>,
    publishable_key: Option<&str>,
    account: &str,
    id: &str,
) -> Result<Answer, Failed> {
    let told = told(db, stripe, publishable_key, account, id).await?;
    Ok(told.map_or_else(not_found, |payment| Answer::ok(payment.into())))
}

/// `getAccountPayment`
pub(crate) async fn told(
    db: &Pool,
    stripe: Option<&Stripe>,
    publishable_key: Option<&str>,
    account: &str,
    id: &str,
) -> Result<Option<Row>, Failed> {
    let payment = match page(db, account, id).await? {
        Some(payment) => Some(payment),
        None => recorded(db, account, id).await?,
    };
    let Some(mut payment) = payment else {
        return Ok(None);
    };
    let events = provider_events(db, &payment).await?;
    let mut action = None;
    if let (Some(stripe), Some(waits), Some(reference)) =
        (stripe, Waits::of(&payment), reference(&payment))
    {
        // What Stripe does not say is not told, and what is recorded stays as it is.
        let standing = Standing::of(stripe, reference).await;
        action = waits.shown(&mut payment, standing);
    }
    // Only the payment's own events tell its disputes apart.
    let reports = match payment.get("disputed_at") {
        None | Some(Value::Null) => Vec::new(),
        Some(_) => history(db, id).await?,
    };
    let [state, ended_at] = disputes::told(of(&reports)).map_err(unreadable)?;
    let mut told = exposed(payment, publishable_key, events);
    told.insert("dispute_state".into(), state);
    told.insert("dispute_ended_at".into(), ended_at);
    told.extend(action.map(|action| ("buyer_action".into(), action)));
    Ok(Some(told))
}

fn reference(payment: &Row) -> Option<&str> {
    let reference = payment.get("processor_payment_reference")?.as_str();
    reference.filter(|reference| !reference.is_empty())
}

/// What its buyer may still have to do for a payment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Waits {
    /// `isDeferredCheckoutPayment`: it was confirmed without a form of the provider's, which may send its buyer on.
    is_deferred: bool,
    /// It is by bank account, which its buyer may have to confirm.
    is_by_bank: bool,
}

impl Waits {
    fn of(payment: &Row) -> Option<Self> {
        let is = |name: &str, word: &str| payment.get(name).is_some_and(|told| told == word);
        let has = |name: &str| {
            let told = payment.get(name).and_then(Value::as_str);
            told.is_some_and(|told| !told.is_empty())
        };
        let waits = Self {
            is_deferred: is("source_context", "checkout")
                && is("processor_payment_kind", "payment-intent")
                && !has("processor_client_secret")
                && !has("saved_checkout_instrument_id"),
            is_by_bank: is("payment_method_category", "bank-account")
                && is("status", "pending-confirmation"),
        };
        (waits.is_deferred || waits.is_by_bank).then_some(waits)
    }

    /// Tells how the payment stands at Stripe, and returns what its buyer has to do. Whatever is of another payment
    /// counts for nothing.
    fn shown(self, payment: &mut Row, standing: Option<Standing>) -> Option<Value> {
        let standing = standing.filter(|Standing { payment: told, .. }| {
            payment.get("payment_id").and_then(Value::as_str) == told.payment_id.as_deref()
                && reference(payment) == Some(&told.reference)
        });
        if self.is_deferred {
            let url = standing.as_ref().and_then(|Standing { payment, .. }| {
                let url = payment.redirect_url.as_ref()?;
                (payment.status == "requires_action").then(|| url.0.clone())
            });
            payment.insert("processor_redirect_url".into(), url.into());
            if let Some(standing) = &standing {
                let status = standing.payment.status.as_str();
                payment.insert("processor_status".into(), status.into());
            }
        }
        standing?.action.filter(|_| self.is_by_bank)
    }
}

/// How a payment stands at Stripe, and what it waits for its buyer to do.
struct Standing {
    payment: Payment,
    action: Option<Value>,
}

impl Standing {
    /// None when Stripe does not say it.
    async fn of(stripe: &Stripe, reference: &str) -> Option<Self> {
        let told = stripe.standing_and_deposits(js::trim(reference)).await;
        let (payment, deposits) = told.ok()??;
        let action = match deposits {
            Some(deposits) => Some(confirming(&deposits)?),
            None => None,
        };
        Some(Self { payment, action })
    }
}

/// None for deposits that arrive after the year 9999.
fn confirming(Deposits { kind, arrive, url }: &Deposits) -> Option<Value> {
    let at = match arrive {
        Some(seconds) => Some(time::iso((seconds * 1_000.0).trunc() as i64)?),
        None => None,
    };
    Some(json!({
        "kind": "confirm-bank-deposits",
        "deposit_type": kind,
        "arrives_at": at,
        "url": url.0,
    }))
}

/// `exposePayment`: what confirms a payment is only told while it can be confirmed.
pub(crate) fn exposed(mut payment: Row, publishable_key: Option<&str>, events: Vec<Row>) -> Row {
    let is_open = payment
        .get("status")
        .is_some_and(|told| told == "pending-confirmation");
    let secret = payment
        .get("processor_client_secret")
        .and_then(Value::as_str);
    let has_form = is_open && secret.is_some_and(|secret| !secret.is_empty());
    let mut set = |column: &str, value: Value| _ = payment.insert(column.to_owned(), value);
    if !has_form {
        set("processor_client_secret", Value::Null);
    }
    if !is_open {
        set("processor_redirect_url", Value::Null);
    }
    let publishable_key = publishable_key.filter(|_| has_form);
    set("processor_publishable_key", publishable_key.into());
    set("provider_events", json!(events));
    payment
}

pub async fn timeline(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let happened = happened(db, account, id).await?;
    Ok(happened.map_or_else(not_found, Answer::ok))
}

/// `getPaymentMoneyTimeline`: none for a payment that has no page yet.
pub(crate) async fn happened(db: &Pool, account: &str, id: &str) -> Result<Option<Value>, Failed> {
    let Some(payment) = page(db, account, id).await? else {
        return Ok(None);
    };
    let events = provider_events(db, &payment).await?;
    let operations = all(db, OPERATIONS, &[Bind::Text(account)]).await?;
    Ok(Some(json!({
        "payment_id": payment["payment_id"],
        "account_id": payment["buyer_account_id"],
        "items": in_order(&payment, &operations, &events)?,
    })))
}

/// What happened at the same time stays as it is told here. `operations` are all of the account's.
fn in_order(payment: &Row, operations: &[Row], events: &[Row]) -> Result<Vec<Value>, Failed> {
    let id = text(payment, "payment_id")?;
    let reference = &payment["processor_payment_reference"];
    let happened = |at: &str, kind: &str, label: &str, reference: &Value| {
        let of_payment = json!({
            "occurred_at": payment[at],
            "kind": kind,
            "label": label,
            "reference": reference,
            "amount": payment["amount"],
            "currency_code": payment["currency_code"],
        });
        (!payment[at].is_null()).then_some(of_payment)
    };
    let step = |at: &Value, kind: &Value, label: &str, reference: &Value| {
        json!({
            "occurred_at": at,
            "kind": kind,
            "label": label,
            "reference": reference,
            "amount": null,
            "currency_code": null,
        })
    };
    let begun = happened(
        "created_at",
        "payment-created",
        "Payment started",
        &payment["payment_id"],
    );
    let mut items: Vec<Value> = begun.into_iter().collect();
    for operation in operations {
        let key = text(operation, "operation_key")?;
        let object = &operation["provider_object_reference"];
        let is_of_payment = !reference.is_null() && object == reference || key.contains(id);
        if is_of_payment {
            let name = match object {
                Value::Null => &operation["operation_key"],
                object => object,
            };
            let (at, kind) = (&operation["created_at"], &operation["operation_kind"]);
            items.push(step(at, kind, "Provider operation submitted", name));
        }
    }
    for event in events {
        let (at, kind) = (&event["received_at"], &event["event_kind"]);
        let name = &event["provider_event_id"];
        items.push(step(at, kind, "Provider event received", name));
    }
    let ends = [
        ("captured_at", "payment-captured", "Payment captured"),
        ("failed_at", "payment-failed", "Payment failed"),
        ("refunded_at", "payment-refunded", "Payment refunded"),
        ("disputed_at", "payment-disputed", "Payment disputed"),
    ];
    items.extend(
        ends.iter()
            .filter_map(|(at, kind, label)| happened(at, kind, label, reference)),
    );
    if !items.iter().all(|item| item["occurred_at"].is_string()) {
        return Err(unread());
    }
    items.sort_by(|one, other| {
        one["occurred_at"]
            .as_str()
            .cmp(&other["occurred_at"].as_str())
    });
    Ok(items)
}

/// A payment found by what it was started for.
pub(crate) struct Named {
    pub id: String,
    /// None while it is only reserved.
    page: Option<Row>,
}

pub(crate) async fn named(
    db: &Pool,
    account: &str,
    source: &str,
    reference: &str,
) -> Result<Option<Named>, Failed> {
    let binds = [
        Bind::Text(source),
        Bind::Text(reference),
        Bind::Text(account),
    ];
    let page = all(db, STARTED, &binds).await?.into_iter().next();
    if let Some(page) = page {
        let id = text(&page, "payment_id")?.to_owned();
        return Ok(Some(Named {
            id,
            page: Some(page),
        }));
    }
    let reserved = all(db, RESERVED, &binds[..2]).await?.into_iter().next();
    let reserved = reserved.filter(|row| row["buyer_account_id"] == account);
    let id = reserved.map(|row| text(&row, "payment_id").map(str::to_owned));
    Ok(id.transpose()?.map(|id| Named { id, page: None }))
}

/// How far the payment of a checkout session has come. One that Stripe never had is followed by one that is named
/// after it (`checkoutPaymentReference`), and the last of them counts.
pub async fn start(db: &Pool, account: &str, session: &str) -> Result<Answer, Failed> {
    let mut reference = session.to_owned();
    let state = loop {
        let Some(Named { id, page }) = named(db, account, "checkout", &reference).await? else {
            break NOT_STARTED;
        };
        let payment = recorded(db, account, &id).await?;
        if payment.as_ref().is_some_and(is_followed) {
            reference = format!("{session}:after:{id}");
            continue;
        }
        match progress(page.as_ref(), payment.as_ref()) {
            RECORDED => return Ok(Answer::ok(json!({ "state": RECORDED, "paymentId": id }))),
            state => break state,
        }
    };
    Ok(Answer::ok(json!({ "state": state })))
}

/// Whether the next payment of its checkout has a name of its own: this one was rejected, and Stripe has nothing of
/// it.
pub(crate) fn is_followed(payment: &Row) -> bool {
    let reference = payment["processor_payment_reference"].as_str();
    payment["failure_code"] == fold::REJECTED && reference.is_none_or(str::is_empty)
}

const NOT_STARTED: &str = "not-started";
const AMBIGUOUS: &str = "ambiguous";
const RECORDED: &str = "recorded";

/// The events say more than the page, which follows them.
fn progress(page: Option<&Row>, payment: Option<&Row>) -> &'static str {
    let is_pending = |row: &Row| row["status"] == "provider-pending";
    match payment {
        Some(payment) if payment["failure_code"] == fold::REJECTED => NOT_STARTED,
        Some(payment) if is_pending(payment) => AMBIGUOUS,
        None if page.is_none_or(is_pending) => AMBIGUOUS,
        _ => RECORDED,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_stripe::payments::{Hidden, Kind, Outcome};

    fn row(value: Value) -> Row {
        let Value::Object(row) = value else {
            unreachable!()
        };
        row
    }

    /// One that was confirmed without a form, and is still open.
    fn sent(change: Value) -> Row {
        let mut payment = row(json!({
            "payment_id": "pay_1",
            "source_context": "checkout",
            "processor_payment_kind": "payment-intent",
            "processor_payment_reference": "pi_1",
            "processor_client_secret": null,
            "processor_redirect_url": "https://then.example.test",
            "processor_status": "processing",
            "saved_checkout_instrument_id": null,
            "payment_method_category": "card",
            "status": "pending-confirmation",
        }));
        payment.extend(row(change));
        payment
    }

    fn standing(status: &str, reference: &str, payment_id: Option<&str>) -> Standing {
        Standing {
            payment: Payment {
                kind: Kind::Intent,
                reference: reference.into(),
                outcome: Outcome::Pending,
                status: status.into(),
                payment_id: payment_id.map(str::to_owned),
                amount: None,
                currency: None,
                failure_code: None,
                failure_message: None,
                redirect_url: Some(Hidden("https://now.example.test".into())),
                client_secret: None,
                declined: false,
                liability: None,
                returned: None,
            },
            action: Some(json!("act")),
        }
    }

    #[test]
    fn stripe_is_asked_only_where_a_buyer_may_still_have_to_do_something() {
        let by_bank = json!({ "payment_method_category": "bank-account" });
        let waits = |change: Value| {
            Waits::of(&sent(change)).map(|waits| (waits.is_deferred, waits.is_by_bank))
        };
        assert_eq!(waits(json!({})), Some((true, false)));
        assert_eq!(waits(by_bank.clone()), Some((true, true)));
        for (name, value) in [
            ("source_context", json!("order")),
            ("source_context", Value::Null),
            ("processor_payment_kind", json!("checkout-session")),
            ("processor_client_secret", json!("secret")),
            ("saved_checkout_instrument_id", json!("sci_1")),
        ] {
            let mut change = row(by_bank.clone());
            change.insert(name.into(), value.clone());
            assert_eq!(waits(Value::Object(change)), Some((false, true)), "{name}");
            assert_eq!(waits(json!({ name: value })), None, "{name}");
        }
        let empty = json!({ "processor_client_secret": "", "status": "captured" });
        assert_eq!(waits(empty), Some((true, false)));
    }

    #[test]
    fn only_what_stripe_says_of_this_payment_is_told() {
        let told = |standing: Option<Standing>, change: Value| {
            let mut payment = sent(change);
            let waits = Waits::of(&payment).unwrap();
            let action = waits.shown(&mut payment, standing);
            let (status, url) = (
                &payment["processor_status"],
                &payment["processor_redirect_url"],
            );
            json!([status, url, action])
        };
        let (now, then) = ("https://now.example.test", "https://then.example.test");
        let by_bank = json!({ "payment_method_category": "bank-account" });
        let form = json!({ "payment_method_category": "bank-account", "processor_client_secret": "secret" });
        let right = |status: &str| Some(standing(status, "pi_1", Some("pay_1")));
        for (standing, change, expected) in [
            (
                right("requires_action"),
                json!({}),
                json!(["requires_action", now, null]),
            ),
            (
                right("succeeded"),
                json!({}),
                json!(["succeeded", null, null]),
            ),
            (None, json!({}), json!(["processing", null, null])),
            (
                Some(standing("requires_action", "pi_2", Some("pay_1"))),
                by_bank.clone(),
                json!(["processing", null, null]),
            ),
            (
                Some(standing("requires_action", "pi_1", Some("pay_2"))),
                by_bank.clone(),
                json!(["processing", null, null]),
            ),
            (
                Some(standing("requires_action", "pi_1", None)),
                by_bank.clone(),
                json!(["processing", null, null]),
            ),
            (
                right("requires_action"),
                by_bank,
                json!(["requires_action", now, "act"]),
            ),
            // One with a form keeps what is recorded of it.
            (
                right("requires_action"),
                form.clone(),
                json!(["processing", then, "act"]),
            ),
            (None, form, json!(["processing", then, null])),
        ] {
            assert_eq!(told(standing, change), expected);
        }
    }

    #[test]
    fn deposits_say_when_they_arrive() {
        let told = |arrive| {
            confirming(&Deposits {
                kind: "amounts",
                arrive,
                url: Hidden("https://bank.example.test".into()),
            })
        };
        let at = |time: Value| {
            Some(json!({
                "kind": "confirm-bank-deposits",
                "deposit_type": "amounts",
                "arrives_at": time,
                "url": "https://bank.example.test",
            }))
        };
        assert_eq!(told(None), at(Value::Null));
        assert_eq!(told(Some(1.5)), at(json!("1970-01-01T00:00:01.500Z")));
        let last = json!("9999-12-31T23:59:59.000Z");
        assert_eq!(told(Some(253_402_300_799.0)), at(last));
        for later in [253_402_300_800.0, f64::MAX] {
            assert_eq!(told(Some(later)), None);
        }
    }

    #[test]
    fn what_confirms_a_payment_is_only_told_while_it_can_be_confirmed() {
        let fields = [
            "processor_client_secret",
            "processor_redirect_url",
            "processor_publishable_key",
        ];
        for (status, secret, told) in [
            (
                "pending-confirmation",
                json!("s"),
                json!(["s", "https://a", "pk"]),
            ),
            (
                "pending-confirmation",
                json!(null),
                json!([null, "https://a", null]),
            ),
            (
                "pending-confirmation",
                json!(""),
                json!([null, "https://a", null]),
            ),
            ("captured", json!("s"), json!([null, null, null])),
            ("provider-pending", json!("s"), json!([null, null, null])),
        ] {
            let payment = row(json!({
                "status": status, "processor_client_secret": secret,
                "processor_redirect_url": "https://a", "disputed_at": null,
            }));
            let shown = exposed(payment, Some("pk"), Vec::new());
            let values: Value = fields.iter().map(|field| shown[*field].clone()).collect();
            assert_eq!(values, told, "{status}");
            assert_eq!(
                shown.keys().collect::<Vec<_>>(),
                [
                    "status",
                    "processor_client_secret",
                    "processor_redirect_url",
                    "disputed_at",
                    "processor_publishable_key",
                    "provider_events",
                ]
            );
        }
    }

    #[test]
    fn a_page_s_lists_hold_only_what_they_should() {
        let told = mapped(row(json!({
            "order_ids": ["ord_1", 2, null],
            "order_refund_caps": [
                { "orderId": "ord_1", "amount": "1.00" }, { "orderId": "ord_1" }, { "amount": "1.00" },
                { "orderId": "ord_1", "amount": 1 }, null, "ord_1",
            ],
            "order_refunded_amounts": null,
            "status": "captured",
        })));
        assert_eq!(
            Value::Object(told).to_string(),
            json!({
                "order_ids": ["ord_1"],
                "order_refund_caps": [{ "orderId": "ord_1", "amount": "1.00" }],
                "order_refunded_amounts": [],
                "status": "captured",
            })
            .to_string()
        );
    }

    #[test]
    fn a_timeline_is_in_the_order_things_happened() {
        let at = |minute: u32| format!("2026-12-01T10:{minute:02}:00.000Z");
        let payment = |reference: Value| {
            row(json!({
                "payment_id": "pay_1", "processor_payment_reference": reference, "amount": "5.00",
                "currency_code": "usd", "created_at": at(1), "captured_at": at(4), "failed_at": null,
                "refunded_at": at(6), "disputed_at": null,
            }))
        };
        let operation = |key: &str, object: Value, minute: u32| {
            row(json!({
                "operation_key": key, "operation_kind": "op", "provider_object_reference": object,
                "created_at": at(minute),
            }))
        };
        let operations = [
            operation("refund:1", json!("pi_1"), 5),
            operation("payment:pay_1:create", json!(null), 1),
            operation("payment:pay_2:create", json!("pi_2"), 2),
            operation("customer:1", json!(null), 0),
        ];
        let events = [row(json!({
            "provider_event_id": "evt_1", "event_kind": "succeeded", "received_at": at(4),
        }))];
        let told = |reference: Value| {
            let items = in_order(&payment(reference), &operations, &events).unwrap();
            let named = items
                .iter()
                .map(|item| (item["kind"].clone(), item["reference"].clone()));
            named
                .map(|(kind, name)| json!([kind, name]))
                .collect::<Value>()
        };
        assert_eq!(
            told(json!("pi_1")),
            json!([
                ["payment-created", "pay_1"],
                ["op", "payment:pay_1:create"],
                ["succeeded", "evt_1"],
                ["payment-captured", "pi_1"],
                ["op", "pi_1"],
                ["payment-refunded", "pi_1"],
            ])
        );
        // Without a reference, an operation without one is not taken for its own.
        assert_eq!(told(json!(null)).as_array().unwrap().len(), 5);
    }

    #[test]
    fn a_start_is_what_the_events_say() {
        let payment = |status: &str, failure: Value| {
            row(json!({ "status": status, "failure_code": failure }))
        };
        let pending = payment("provider-pending", json!(null));
        let open = payment("pending-confirmation", json!(null));
        let declined = payment("failed", json!("card_declined"));
        let refused = payment("failed", json!(fold::REJECTED));
        for (page, told, state) in [
            (None, None, AMBIGUOUS),
            (Some(&pending), None, AMBIGUOUS),
            (Some(&open), None, RECORDED),
            (Some(&open), Some(&pending), AMBIGUOUS),
            (Some(&pending), Some(&open), RECORDED),
            (None, Some(&declined), RECORDED),
            (Some(&pending), Some(&refused), NOT_STARTED),
        ] {
            assert_eq!(progress(page, told), state, "{page:?} {told:?}");
        }
    }
}
