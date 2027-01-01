//! The payment of a checkout, which Payments starts: `createCheckoutPaymentThroughPayments` and
//! `RecordPaymentStarted`.
//!
//! Payments knows an order a moment after Ordering has made it, so it is asked again until it does. With the card
//! in hand a start nobody heard the end of is never sent twice: the card may be charged.

use super::{
    AMBIGUOUS, Confirming, HELD, Halt, IN_PROGRESS, NOT_READY, REJECTED, Run, asked::Asked,
    conflict, listed, step,
};
use crate::{
    Row,
    cart_state::event,
    receipts::Receipts,
    session_change::{INVALID, OVERTAKEN},
    session_state::{State, Stop, says},
    signals::Actor,
};
use chase_sets_api_mounts::{Answer, Failed, Question, Told};
use chase_sets_event_store::{NewEvent, now};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::{Instant, sleep};

/// How often Payments is asked for a payment of orders it does not know yet, and how long after each.
const MOST_TRIES: usize = 61;
const BETWEEN: Duration = Duration::from_millis(500);
/// How long a buyer waits for the orders to become payable. An answer takes time too, so this ends the wait and not
/// the number of tries: `paymentStartWaitLimitMs`.
const WAITS_FOR: Duration = Duration::from_secs(30);
/// How long orders count as just made: `DEFAULT_FRESH_WRITE_MAX_AGE_MS`.
const FRESH_MS: i64 = 30_000;
/// Names what Payments has to have read first.
const READ_AFTER_WRITE: &str = "chase-sets-read-after-write";
const ORDERING: &str = "ordering";

pub(crate) const NOT_STARTED: &str = "Your payment has not started.";
pub(crate) const UNKNOWN: &str = "Payment status is not yet known.";
pub(crate) const UNQUOTED: &str = "Review the payment quote before creating checkout payment.";
pub(crate) const CANCELLED: &str = "Cancelled checkout sessions cannot start payment.";
pub(crate) const NO_ORDERS: &str = "Orders must be created before payment starts.";
pub(crate) const OFFERED: &str = "Purchase intent does not start payment during checkout.";

impl Confirming<'_> {
    /// `readCheckoutPaymentStartThroughPayments` and `recordStartedPayment`: an earlier confirmation may have had
    /// the payment started without this checkout hearing of it. Payments knows it by the checkout, and then nothing
    /// is asked for again. The card or method of that confirmation is not known here, so none is kept with it.
    pub(super) async fn started_already(&self, run: &mut Run) -> Result<Option<Answer>, Halt> {
        let headers: Vec<_> = self
            .receipt
            .as_deref()
            .map(|receipt| (READ_AFTER_WRITE, receipt))
            .into_iter()
            .collect();
        let question = Question {
            path: &[self.who.session],
            headers: &headers,
            ..Question::default()
        };
        // Whatever else is said, Payments decides it again when it is asked to start the payment.
        let told = self.others.payment_start.ask(&self.asker, question).await;
        if let Err(Failed(why)) = &told {
            tracing::warn!(
                r#type = "checkout.payment-start-unread",
                sessionId = self.who.session,
                error = why,
                "checkout.payment-start-unread"
            );
        }
        let told = told.ok().filter(|told| told.status.is_success());
        let told = told.filter(|told| told.body["state"] == "recorded");
        let Some(id) = told.and_then(|told| told.body["paymentId"].as_str().map(str::to_owned))
        else {
            return Ok(None);
        };
        let decide = |state: &State| decided(state, &id, None, &now());
        let recorded = match self.who.change(decide).await {
            // Another confirmation noted it at the same moment, and it is kept once.
            Err(Stop::Refused { code, .. }) if code == OVERTAKEN => self.who.change(decide).await,
            recorded => recorded,
        };
        let (session, stored) = recorded?;
        run.receipts.add(&Receipts::of_stored(&stored));
        self.signals.paying(&session, self.actor, false);
        let told = json!({
            "payment_id": session.get("payment_id"),
            "order_ids": session.get("order_ids"),
            "status": "confirmed",
            "session": session,
        });
        Ok(Some(Answer::ok(run.receipts.onto(told))))
    }

    /// `written` is what Ordering stored, where the orders were made just now.
    pub(super) async fn paid(
        &self,
        asked: &Asked<'_>,
        session: Row,
        written: Option<Receipts>,
        run: &mut Run,
    ) -> Result<Answer, Halt> {
        let after = after(&session, written.as_ref());
        if written.is_none() {
            run.receipts.add(&after);
        }
        let is_new = written.is_some() || is_fresh(&session, &now());
        let header = after.header().filter(|_| is_new);
        let header = header.or_else(|| self.receipt.clone());
        let orders = listed(&session, "order_ids");
        let told = self.started(asked, orders, header.as_deref()).await?;
        let payment = &told.body;
        if payment["status"] == "provider-pending" {
            let code = match asked.token {
                Some(_) => AMBIGUOUS,
                None => IN_PROGRESS,
            };
            return Ok(conflict(code, NOT_STARTED));
        }
        if payment["failure_code"] == REJECTED {
            return Ok(conflict(REJECTED, NOT_STARTED));
        }
        run.is_paid = asked.token.is_some();
        run.receipts.add(&Receipts::heard(&told));
        let id = payment["payment_id"].as_str();
        let id = id.ok_or_else(|| Failed("a payment has no name".into()))?;
        let hash = asked.payment_hash();
        let decide = |state: &State| decided(state, id, Some(&hash), &now());
        let (session_now, stored) = step(self.who.change(decide)).await?;
        run.receipts.add(&Receipts::of_stored(&stored));
        self.signals.paying(&session_now, self.actor, true);
        let mut answer = json!({ "payment_id": id });
        if asked.token.is_some()
            && payment["processor_status"] == "requires_action"
            && let Some(url) = payment.get("processor_redirect_url")
        {
            answer["payment_authentication_url"] = url.clone();
        }
        answer["order_ids"] = orders.into();
        answer["status"] = "confirmed".into();
        answer["session"] = session_now.into();
        Ok(Answer::ok(run.receipts.onto(answer)))
    }

    /// The payment as Payments tells of it. `after` is what it has to have read first.
    async fn started(
        &self,
        asked: &Asked<'_>,
        orders: &[Value],
        after: Option<&str>,
    ) -> Result<Told, Halt> {
        let fingerprint = js::trim(asked.fingerprint.unwrap_or_default());
        if fingerprint.is_empty() {
            return Err(Halt::refused(INVALID, UNQUOTED));
        }
        let names: Vec<&str> = orders.iter().filter_map(Value::as_str).collect();
        let names = names.join(",");
        let mut query = vec![("orderIds", names.as_str()), ("currencyCode", "usd")];
        let credit = asked.credit.as_deref();
        query.extend(credit.map(|credit| ("requestedBalanceCreditAmount", credit)));
        query.push(("paymentMethodCategory", asked.method));
        let body = self.body(asked, orders, fingerprint);
        let headers: Vec<_> = after
            .map(|after| (READ_AFTER_WRITE, after))
            .into_iter()
            .collect();
        let status = Question {
            query: &query,
            headers: &headers,
            ..Question::default()
        };
        let start = Question {
            headers: &headers,
            body: Some(&body),
            ..Question::default()
        };
        let began = Instant::now();
        let mut tries = 0;
        loop {
            tries += 1;
            let told = self.tried(status, start, asked.token.is_some()).await?;
            if told.status.is_success() {
                return Ok(told);
            }
            if tries >= MOST_TRIES || !may_be_ready_soon(&told, began.elapsed()) {
                return Err(Halt::heard(told));
            }
            sleep(BETWEEN).await;
        }
    }

    /// One try, and its refusal if it was refused. Whether the orders are known is asked first where there is
    /// something to wait for.
    async fn tried(
        &self,
        status: Question<'_>,
        start: Question<'_>,
        has_card: bool,
    ) -> Result<Told, Halt> {
        if !status.headers.is_empty() {
            let told = self.others.payable.ask(&self.asker, status).await?;
            if !told.status.is_success() {
                return Ok(told);
            }
        }
        heard(self.others.payment.ask(&self.asker, start).await, has_card)
    }

    fn body(&self, asked: &Asked<'_>, orders: &[Value], fingerprint: &str) -> Value {
        let back = match self.actor {
            Actor::Guest => "/checkout/payments/:paymentId",
            Actor::SignedIn => "/account/payments/:paymentId",
        };
        let mut body = json!({
            "orderIds": orders,
            "sourceContext": crate::NAME,
            "sourceReferenceId": self.who.session,
            "requestedBalanceCreditAmount": asked.credit,
            "paymentMethodCategory": asked.method,
            "marketplaceCheckoutFeeQuoteFingerprint": fingerprint,
            "savedCheckoutInstrumentId": asked.instrument,
            "savePaymentMethodForFuture": asked.saves,
            "returnUrlPath": back,
            "agenticPayment": null,
        });
        if let Some(token) = asked.token {
            body["confirmationTokenId"] = token.clone();
        }
        body
    }
}

/// `paymentOrderInputFreshnessSource`: where Ordering stored the orders, as far as anybody said.
fn after(session: &Row, written: Option<&Receipts>) -> Receipts {
    let Some(written) = written else {
        let kept = listed(session, "order_write_commit_positions");
        return Receipts::of_kept(kept).from(ORDERING);
    };
    let own = written.from(ORDERING);
    if own.is_empty() { written.clone() } else { own }
}

/// `ordersWereJustCreated`: the orders are the last thing a session records before its payment. Once they are older,
/// what Payments has is taken, so that nobody waits for it while it starts anew.
fn is_fresh(session: &Row, at: &str) -> bool {
    let changed = session.get("updated_at").and_then(Value::as_str);
    match (time::parse(at), changed.map(time::parse)) {
        (Parsed::Ms(at), Some(Parsed::Ms(changed))) => at - changed <= FRESH_MS,
        _ => false,
    }
}

/// What a start was answered. One that was sent with a card, and of which nobody knows what became, ends here.
fn heard(told: Result<Told, Failed>, has_card: bool) -> Result<Told, Halt> {
    let is_unsure =
        |status: StatusCode| status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT;
    let why = match told {
        Err(failed) if has_card => failed.0,
        Ok(told) if has_card && is_unsure(told.status) => {
            format!("it was answered {}", told.status)
        }
        told => return Ok(told?),
    };
    tracing::error!(
        r#type = "checkout.payment-start-unknown",
        error = why,
        "checkout.payment-start-unknown"
    );
    Err(Halt::refused(AMBIGUOUS, UNKNOWN))
}

/// `paymentOrderReadinessIsPending`
fn may_be_ready_soon(told: &Told, waited: Duration) -> bool {
    let code = told.body["error"]["code"].as_str().unwrap_or_default();
    let is_behind = match told.status {
        StatusCode::SERVICE_UNAVAILABLE => code == HELD,
        StatusCode::BAD_REQUEST => NOT_READY.contains(&code),
        _ => false,
    };
    is_behind && waited < WAITS_FOR
}

/// `RecordPaymentStarted` of `decideCheckoutSession`
fn decided(
    state: &State,
    id: &str,
    hash: Option<&str>,
    at: &str,
) -> Result<Option<NewEvent>, Stop> {
    let from = state.get("sourceType");
    for (is_so, message) in [
        (state.get("cancelledAt") != Some(&Value::Null), CANCELLED),
        (state.list("orderIds")?.is_empty(), NO_ORDERS),
        (from.is_some_and(|from| from == "offer-intent"), OFFERED),
    ] {
        if is_so {
            return Err(Stop::refused(INVALID, message));
        }
    }
    if says(state.get("paymentId")) {
        return Ok(None);
    }
    let mut data = json!({ "sessionId": state.get("sessionId"), "paymentId": id });
    if let Some(hash) = hash {
        data["paymentHash"] = hash.into();
    }
    data["recordedAt"] = at.into();
    Ok(Some(event("checkout.session.payment-started", data)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_change::tests::session;
    use chase_sets_api_mounts::Commits;

    fn told(status: u16, code: &str) -> Told {
        Told {
            status: StatusCode::from_u16(status).unwrap(),
            body: json!({ "error": { "code": code } }),
            commits: Commits::default(),
        }
    }

    #[test]
    fn a_card_is_never_sent_again_when_nobody_knows() {
        let is_ambiguous =
            |halt: &Halt| matches!(halt, Halt::Refused { code, .. } if *code == AMBIGUOUS);
        for status in [408, 500, 502, 503] {
            assert!(is_ambiguous(
                &heard(Ok(told(status, HELD)), true).unwrap_err()
            ));
            let known = heard(Ok(told(status, HELD)), false).unwrap();
            assert_eq!(known.status.as_u16(), status);
        }
        let lost = || Err(Failed("lost".into()));
        assert!(is_ambiguous(&heard(lost(), true).unwrap_err()));
        assert!(matches!(heard(lost(), false).unwrap_err(), Halt::Failed(_)));
        // One that was refused was not started.
        for status in [201, 400, 409, 429] {
            let known = heard(Ok(told(status, "")), true).unwrap();
            assert_eq!(known.status.as_u16(), status);
        }
    }

    #[test]
    fn payments_is_asked_again_only_while_it_may_catch_up() {
        let [soon, late] = [29_999, 30_000].map(Duration::from_millis);
        for (status, code, waited, is_so) in [
            (503, HELD, soon, true),
            (503, HELD, late, false),
            (503, "unavailable", soon, false),
            (400, "order_input_not_ready", soon, true),
            (400, "order_input_not_ready", late, false),
            (400, "order_not_payment_ready", soon, true),
            (400, "order_not_payment_ready", late, false),
            (400, INVALID, soon, false),
            (409, "order_not_payment_ready", soon, false),
        ] {
            let may = may_be_ready_soon(&told(status, code), waited);
            assert_eq!(may, is_so, "{status} {code}");
        }
    }

    #[test]
    fn payments_reads_after_the_orders_were_stored() {
        let position = |name: &str| json!({ "sourceContextName": name, "maxGlobalPosition": "9", "eventIds": ["evt_1"] });
        let row = json!({
            "order_write_commit_positions": [position(ORDERING)],
            "updated_at": "2026-01-01T00:00:00.000Z",
        });
        let row = row.as_object().unwrap();
        assert_eq!(after(row, None).positions(), [position(ORDERING)]);
        let both = Receipts::of_kept(&[position(ORDERING), position("inventory")]);
        assert_eq!(after(row, Some(&both)).positions(), [position(ORDERING)]);
        // One that says nothing of Ordering is waited for as it is.
        let other = Receipts::of_kept(&[position("inventory")]);
        assert_eq!(after(row, Some(&other)), other);
        assert!(is_fresh(row, "2026-01-01T00:00:30.000Z"));
        assert!(!is_fresh(row, "2026-01-01T00:00:30.001Z"));
        assert!(!is_fresh(&Row::new(), "2026-01-01T00:00:00.000Z"));
    }

    #[test]
    fn a_payment_is_recorded_once() {
        let orders = json!({ "orderIds": ["ord_1"], "recordedAt": "T3" });
        let mut state = session("buy-now", &[("orders-created", orders)]);
        let found = decided(&state, "pay_1", None, "T9").unwrap().unwrap();
        assert_eq!(
            found.payload.to_string(),
            r#"{"sessionId":"chk_1","paymentId":"pay_1","recordedAt":"T9"}"#
        );
        let started = decided(&state, "pay_1", Some("h"), "T9").unwrap().unwrap();
        assert_eq!(started.kind, "checkout.session.payment-started");
        assert_eq!(
            started.payload.to_string(),
            r#"{"sessionId":"chk_1","paymentId":"pay_1","paymentHash":"h","recordedAt":"T9"}"#
        );
        let data = started.payload.as_object().unwrap();
        state
            .take("checkout.session.payment-started", data)
            .unwrap();
        for hash in [Some("h"), None] {
            assert!(decided(&state, "pay_2", hash, "T9").unwrap().is_none());
        }
        let cancelled = json!({ "cancelledAt": "T2", "releasedReservationIds": [] });
        for (state, message) in [
            (session("buy-now", &[]), NO_ORDERS),
            (session("buy-now", &[("cancelled", cancelled)]), CANCELLED),
        ] {
            let told = decided(&state, "pay_1", Some("h"), "T9").err();
            assert_eq!(told, Some(Stop::refused(INVALID, message)));
        }
    }
}
