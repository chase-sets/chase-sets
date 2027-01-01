//! A buyer confirms a checkout: `confirm` of `route.ts`. What is chosen last is kept, the stock is held, Ordering
//! makes the orders and Payments starts their payment, or Marketplace takes the Offer.
//!
//! Each step is recorded before the next one, so whoever confirms again goes on where the last one stopped. What an
//! owner may have done without an answer reaching us is looked up by its name, and never done under another.

mod asked;
pub(crate) mod offer;
pub(crate) mod orders;
pub(crate) mod payment;
pub(crate) mod stock;

use crate::{
    Row,
    others::{AskedRoutes, Others, refusal},
    receipts::Receipts,
    session_address::{self, Sent},
    session_change::{Chooser, INVALID, Way},
    session_preview,
    session_state::{NOT_FOUND, State, Stop, says},
    sessions,
    signals::{Actor, NOT_SAVED, Signals, UNSUPPORTED},
};
use asked::Asked;
use chase_sets_api_mounts::{Acting, Answer, Asker, Caller, Failed, Told};
use chase_sets_easypost::EasyPost;
use chase_sets_event_store::room;
use http::StatusCode;
use orders::Made;
use serde_json::{Value, json};

/// What starting a payment takes, of an account and of a guest.
const ORDERS: &str = "orders.manage";
const GUEST: &str = "guest-checkout.manage";
const FORBIDDEN: &str = "authorization_forbidden";
const QUOTE_REQUIRED: &str = "payment_quote_required";
const PENDING: &str = "payment_start_pending";
const AMBIGUOUS: &str = "payment_start_ambiguous";
const IN_PROGRESS: &str = "payment_creation_in_progress";
const REJECTED: &str = "payment_creation_rejected";
/// What Payments says of orders it does not know as they are yet.
const NOT_READY: [&str; 2] = ["order_input_not_ready", "order_not_payment_ready"];
/// What a wait for a projection ends with.
const HELD: &str = "projection_freshness_timeout";
/// How often a confirmation has its session from one step to the next: as it is, and with what it comes to.
const KEPT: usize = 2;
/// How often its largest step has it besides, which reads the session's events and its carts.
const IN_A_STEP: usize = 4;
/// How an Offer a checkout ended in is told of.
const OFFER_TAKEN: &str = "purchase-intent-submitted";

pub(crate) const DISCOUNTED: &str =
    "Promo codes, gift cards, and store credit are not available in checkout yet.";
pub(crate) const NO_INSTRUMENTS: &str =
    "Saved payment methods are available after sign-in. Continue with card payment.";
pub(crate) const REVIEW_QUOTE: &str = "Review the latest payable total before payment starts.";
pub(crate) const REVIEW_AGAIN: &str =
    "Payment setup is still catching up. Review checkout again before payment starts.";
pub(crate) const NO_DETAILS: &str = "Enter your payment details before selecting Pay now.";
pub(crate) const ANOTHER: &str =
    "This checkout already started with different order or payment details. Nothing new was sent.";
pub(crate) const UNVERIFIED: &str =
    "Verify your email before you pay. Nothing was reserved or ordered.";
pub(crate) const MAY_NOT_PAY: &str =
    "This account cannot pay for purchases. Nothing was reserved or ordered.";
pub(crate) const PREVIEW_STALE: &str =
    "Fulfillment changed. Review the latest checkout preview before continuing.";
pub(crate) const RESERVED: &str = "One or more checkout items were just reserved by another buyer.";
pub(crate) const NOT_KNOWN: &str = "We could not confirm whether your order went through. Placing the order is paused until you refresh this checkout and see its current status.";
pub(crate) const UNSWEPT: &str = "Cart cleanup could not finish. Retry checkout.";
pub(crate) const NO_CONTACT: &str =
    "Add your name and email for this checkout before you pay. Nothing was reserved or ordered.";

/// What a guest is told who has not said how to reach them.
pub fn unknown_guest() -> Answer {
    conflict("guest_contact_required", NO_CONTACT)
}

/// Why a confirmation goes no further.
#[derive(Debug)]
pub enum Halt {
    /// This is what its buyer is told.
    Told(Answer),
    /// Refused by a rule of Checkout's.
    Refused {
        code: &'static str,
        message: String,
    },
    /// Refused by another context.
    Heard {
        status: StatusCode,
        body: Value,
    },
    /// The orders stand, and their lines are not all out of the carts yet. This much is stored.
    Cleanup(Receipts),
    Failed(Failed),
}

impl Halt {
    fn refused(code: &'static str, message: impl Into<String>) -> Self {
        let message = message.into();
        Self::Refused { code, message }
    }

    fn heard(Told { status, body, .. }: Told) -> Self {
        Self::Heard { status, body }
    }
}

impl From<Failed> for Halt {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<Stop> for Halt {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Refused { code, message } => Self::refused(code, message),
            Stop::Failed(failed) => Self::Failed(failed),
        }
    }
}

/// Who confirms which checkout, and whoever has a part in it.
pub struct Confirming<'a> {
    pub who: Chooser<'a>,
    pub caller: &'a Caller,
    pub acting: Option<&'a Acting>,
    pub actor: Actor,
    pub asker: Asker,
    pub others: &'a Others,
    pub asked: &'a AskedRoutes,
    pub easypost: &'a EasyPost,
    pub signals: &'a Signals,
    /// What the buyer wants to be read after, as the request says.
    pub receipt: Option<String>,
}

/// How far a confirmation got.
#[derive(Default)]
struct Run {
    /// What it stored, and where.
    receipts: Receipts,
    /// A card was given with the confirmation, and Payments has taken it.
    is_paid: bool,
}

impl Confirming<'_> {
    pub async fn confirm(&self, body: &Value) -> Result<Answer, Failed> {
        if body.is_null() {
            return Err(Failed("a confirmation says nothing".into()));
        }
        let asked = match Asked::of(body, self.actor == Actor::Guest) {
            Ok(asked) => asked,
            Err(Stop::Failed(failed)) => return Err(failed),
            Err(Stop::Refused { code, message }) => {
                return Ok(Answer::error(StatusCode::BAD_REQUEST, code, &message));
            }
        };
        let mut run = Run::default();
        match Box::pin(self.confirmed(body, &asked, &mut run)).await {
            Ok(told) => Ok(told),
            Err(halt) => self.halted(halt, &run),
        }
    }

    async fn confirmed(
        &self,
        body: &Value,
        asked: &Asked<'_>,
        run: &mut Run,
    ) -> Result<Answer, Halt> {
        self.may_ask(body, asked)?;
        let who = &self.who;
        let reading = step(sessions::read(who.db, who.buyer, who.session));
        let Some(mut session) = reading.await? else {
            return Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND));
        };
        // Once something is stored nobody else can confirm it, so there has to be room for all of it now. What a
        // step needs is taken and counted for no longer, so each finds it again.
        let cost = room::cost_of_fields(&session);
        let all = step(room::makes((KEPT + IN_A_STEP) * cost)).await;
        all.map_err(Failed::from)?;
        room::makes(KEPT * cost).await.map_err(Failed::from)?;
        self.may_confirm(asked, &session)?;
        let is_ordered = has_orders(&session);
        let may_differ = is_ordered || says(session.get("payment_id"));
        let differs = async || Ok::<_, Halt>(asked.is_another(&session, &self.state().await?));
        if may_differ && step(differs()).await? {
            let mut told = conflict("checkout_confirmation_changed", ANOTHER);
            told.body["session"] = session.into();
            return Ok(told);
        }
        self.may_pay(&session)?;
        if is_ordered {
            drop(session);
            let (swept, there) = step(self.sweep()).await?;
            run.receipts.add(&there);
            session = swept;
        }
        if let Some(told) = self.told_again(&session, run) {
            return Ok(told);
        }
        if is_ordered && let Some(told) = step(self.started_already(run)).await? {
            return Ok(told);
        }
        if !is_ordered {
            session = match step(self.chosen(body, asked, session, run)).await? {
                Ok(session) => session,
                Err(told) => return Ok(told),
            };
        }
        if session_preview::is_offer(&session) {
            return Box::pin(self.offered(&session)).await;
        }
        if asked.fingerprint.is_none_or(str::is_empty) {
            return Ok(conflict(QUOTE_REQUIRED, REVIEW_QUOTE));
        }
        let mut written = None;
        if !is_ordered {
            drop(session);
            (session, written) = Box::pin(self.ordered(asked, run)).await?;
        }
        Box::pin(self.paid(asked, session, written, run)).await
    }

    /// What can be refused before the session is looked at.
    fn may_ask(&self, body: &Value, asked: &Asked<'_>) -> Result<(), Halt> {
        if asked::names_a_discount(body) {
            return Err(Halt::refused(UNSUPPORTED, DISCOUNTED));
        }
        let is_saved = asked.instrument.is_some() || asked.wants_saving;
        if self.actor == Actor::Guest && is_saved {
            return Err(Halt::refused(NOT_SAVED, NO_INSTRUMENTS));
        }
        if !asked.is_quoted() {
            return Err(Halt::Told(conflict(QUOTE_REQUIRED, REVIEW_QUOTE)));
        }
        Ok(())
    }

    fn may_confirm(&self, asked: &Asked<'_>, session: &Row) -> Result<(), Halt> {
        let is_offer = session_preview::is_offer(session);
        let is_agent = self.acting.is_some_and(|acting| acting.grant_id.is_some());
        if is_offer && is_agent && !self.caller.may(crate::routes::OFFERS) {
            return Err(forbidden(FORBIDDEN, crate::routes::FORBIDDEN));
        }
        let is_payable = asked.instrument.is_none() && asked.method == "card" && !is_offer;
        if asked
            .token
            .is_some_and(|token| !is_payable || !asked::is_token(token))
        {
            let code = "invalid_payment_confirmation";
            let told = Answer::error(StatusCode::BAD_REQUEST, code, NO_DETAILS);
            return Err(Halt::Told(told));
        }
        Ok(())
    }

    /// `checkoutPaymentStartRefusal`, of a session that would still start a payment.
    fn may_pay(&self, session: &Row) -> Result<(), Halt> {
        let over = ["payment_id", "submitted_offer_id", "cancelled_at"];
        let is_over = over.iter().any(|name| says(session.get(*name)));
        if is_over || session_preview::is_offer(session) {
            return Ok(());
        }
        if self.caller.may(ORDERS) || self.caller.may(GUEST) {
            return Ok(());
        }
        let is_withheld = |acting: &Acting| acting.withheld.contains(&ORDERS);
        Err(match self.acting.is_some_and(is_withheld) {
            true => forbidden("email_verification_required", UNVERIFIED),
            false => forbidden(FORBIDDEN, MAY_NOT_PAY),
        })
    }

    /// What is told of a session that is over already.
    fn told_again(&self, session: &Row, run: &Run) -> Option<Answer> {
        let said = |name: &str| session.get(name).filter(|said| says(Some(said)));
        if let Some(payment) = said("payment_id") {
            self.signals.paying(session, self.actor, false);
            let told = json!({
                "payment_id": payment,
                "order_ids": session.get("order_ids"),
                "status": "confirmed",
            });
            return Some(Answer::ok(run.receipts.onto(told)));
        }
        if said("cancelled_at").is_some() {
            return Some(Answer::ok(
                json!({ "status": "cancelled", "session": session }),
            ));
        }
        said("submitted_offer_id").map(|offer| {
            Answer::ok(json!({
                "offer_id": offer,
                "status": OFFER_TAKEN,
                "session": session,
            }))
        })
    }

    /// Keeps what was chosen with the confirmation. The buyer may have to look again first, and is told so.
    async fn chosen(
        &self,
        body: &Value,
        asked: &Asked<'_>,
        mut session: Row,
        run: &mut Run,
    ) -> Result<Result<Row, Answer>, Halt> {
        let who = &self.who;
        let shipping = asked
            .shipping
            .map(|option| json!({ "shippingOption": option }));
        let check = asked.check.filter(|_| !session_preview::is_offer(&session));
        for (way, chosen) in [
            (Way::Shipping, shipping.as_ref()),
            (Way::Authenticity, check),
        ] {
            let Some(chosen) = chosen else { continue };
            let (changed, stored) = who.chosen(way, chosen).await?;
            run.receipts.add(&Receipts::of_stored(&stored));
            session = changed;
        }
        let shown = session.get("fulfillment_preview_revision");
        let shown = shown.filter(|shown| says(Some(shown)));
        let is_stale = shown.is_some_and(|shown| shown.as_str() != asked.revision);
        if is_stale && !asked.is_acknowledged {
            return Ok(Err(self.stale(&session)));
        }
        Ok(
            match session_address::sent(who, self.easypost, body).await? {
                Sent::Asked(choice) => Err(Answer::new(StatusCode::CONFLICT, choice)),
                Sent::Kept(session, stored) => {
                    run.receipts.add(&Receipts::of_stored(&stored));
                    Ok(session)
                }
            },
        )
    }

    /// Holds the stock and has the orders made. The session with them, and what Ordering stored if it was asked for
    /// them now.
    async fn ordered(
        &self,
        asked: &Asked<'_>,
        run: &mut Run,
    ) -> Result<(Row, Option<Receipts>), Halt> {
        let who = &self.who;
        let (mut ready, quote) = {
            let state = step(self.ready()).await?;
            (state.row()?, state.quote())
        };
        if has_orders(&ready) {
            let (session, there) = step(self.sweep()).await?;
            run.receipts.add(&there);
            return Ok((session, None));
        }
        let hash = asked.order_hash(&ready);
        let made = |told: &Value, positions| {
            Ok::<_, Halt>(Made {
                orders: orders::named(told)?,
                lines: orders::ordered(told),
                positions,
                hash: hash.clone(),
                revision: asked.revision,
                is_acknowledged: asked.is_acknowledged,
            })
        };
        if orders::has_holds(&ready) {
            // An earlier confirmation got this far. If its orders were made and nobody heard of it, they have
            // taken the stock, and a new preview would call it gone.
            let earlier = self.earlier_orders(&ready).await?;
            let made = made(&earlier.body, Vec::new())?;
            drop(earlier);
            if !made.orders.is_empty() {
                let (session, there) = step(self.record_orders(&made)).await?;
                run.receipts.add(&there);
                return Ok((session, None));
            }
        }
        let mut next = self.previewed(&ready).await?;
        if says(Some(&quote)) && next.get("revision") != quote.get("revision") {
            // Only the quote they were placed for leads to holds nobody heard of, so it is asked for them before
            // the new one takes its place.
            let unheard = self.unheard(&ready, &quote).await?;
            if !unheard.is_empty() {
                let all = [stock::holds(&ready), &unheard].concat();
                let (mut known, there) = step(self.record_holds(&all)).await?;
                run.receipts.add(&there);
                let known = known.remove("checkout_reservations");
                ready.insert("checkout_reservations".into(), known.unwrap_or_default());
                next = self.previewed(&ready).await?;
            }
        }
        drop(quote);
        // Inventory holds only what the session's own events name, and the orders are made from the same.
        let (session, stored) = step(session_preview::kept_as(who, "", &next)).await?;
        run.receipts.add(&Receipts::of_stored(&stored));
        drop(stored);
        let seen = asked.revision.filter(|seen| !seen.is_empty());
        if seen.is_some_and(|seen| next["revision"] != *seen) && !asked.is_acknowledged {
            return Err(Halt::Told(self.stale(&session)));
        }
        drop(session);
        let placed = self.held(&ready, &next).await?;
        let holds = [placed.ended, placed.holds.clone()].concat();
        if !holds.is_empty() {
            let (_, there) = step(self.record_holds(&holds)).await?;
            run.receipts.add(&there);
        }
        // Only now, so that the next confirmation knows the holds this one did place.
        if let Some(halt) = placed.failure {
            return Err(halt);
        }
        if !placed.taken.is_empty() {
            let mut told = conflict("checkout_reservation_unavailable", RESERVED);
            told.body["unavailableLines"] = placed.taken.into();
            told.body = run.receipts.onto(told.body);
            return Err(Halt::Told(told));
        }
        let is_acknowledged = asked.is_acknowledged;
        let ordering = self.order(
            &ready,
            &next,
            asked.revision,
            is_acknowledged,
            &placed.holds,
        );
        let told = ordering.await?;
        let written = Receipts::heard(&told);
        run.receipts.add(&written);
        let positions = written.from("ordering").positions();
        let made = made(&told.body, positions)?;
        drop((ready, next, told));
        let (session, there) = step(self.record_orders(&made)).await?;
        run.receipts.add(&there);
        Ok((session, Some(written)))
    }

    async fn previewed(&self, session: &Row) -> Result<Value, Halt> {
        let preview = session_preview::snapshot(&self.who, self.others, session, None, None);
        Ok(step(preview).await?)
    }

    /// The session as its events have it. It counts for as long as the step does that reads it.
    async fn state(&self) -> Result<State, Halt> {
        let mut db = self.who.db.session().await.map_err(Failed::from)?;
        Ok(self.who.state(&mut db).await?.0)
    }

    fn stale(&self, session: &Row) -> Answer {
        self.signals.changed(session, self.actor);
        conflict("fulfillment_preview_stale", PREVIEW_STALE)
    }

    /// What the buyer is told of a confirmation that went no further.
    fn halted(&self, halt: Halt, run: &Run) -> Result<Answer, Failed> {
        if run.is_paid {
            // Whatever it was, the card may be charged, and nobody may be told to pay again.
            tracing::error!(
                r#type = "checkout.payment-start-unrecorded",
                sessionId = self.who.session,
                error = ?halt,
                "checkout.payment-start-unrecorded"
            );
            return Ok(conflict(AMBIGUOUS, NOT_KNOWN));
        }
        let with = |mut told: Answer, receipts: &Receipts| {
            told.body = receipts.onto(told.body);
            Ok(told)
        };
        let (code, message) = match halt {
            Halt::Failed(failed) => return Err(failed),
            Halt::Told(told) => return Ok(told),
            Halt::Cleanup(there) => {
                let mut all = run.receipts.clone();
                all.add(&there);
                return with(
                    Answer::error(StatusCode::BAD_REQUEST, INVALID, UNSWEPT),
                    &all,
                );
            }
            Halt::Refused { code, message } => (code, message),
            Halt::Heard { status, body } => {
                if status == StatusCode::CONFLICT && body["error"]["code"] == "fee_quote_stale" {
                    let mut told = conflict(QUOTE_REQUIRED, REVIEW_QUOTE);
                    let fee = body.get("marketplace_checkout_fee");
                    if let Some(fee) = fee.filter(|fee| says(Some(fee))) {
                        told.body["marketplace_checkout_fee"] = fee.clone();
                    }
                    return with(told, &run.receipts);
                }
                if is_pending(status, &body) {
                    return with(conflict(PENDING, REVIEW_AGAIN), &run.receipts);
                }
                match refusal(status, &body) {
                    Stop::Refused { code, message } => (code, message.into_owned()),
                    Stop::Failed(failed) => return Err(failed),
                }
            }
        };
        self.signals.refused(code, self.actor);
        let conflicts = [UNSUPPORTED, NOT_SAVED, AMBIGUOUS, IN_PROGRESS, REJECTED];
        let status = match conflicts.contains(&code) {
            true => StatusCode::CONFLICT,
            false => StatusCode::BAD_REQUEST,
        };
        Ok(Answer::error(status, code, &message))
    }
}

/// One step of a confirmation. What it reads is gone when it is done, and there is room for what it gives since the
/// confirmation began.
fn step<T>(work: impl Future<Output = T>) -> impl Future<Output = T> {
    room::aside(work, |_| 0)
}

fn conflict(code: &str, message: &str) -> Answer {
    Answer::error(StatusCode::CONFLICT, code, message)
}

fn forbidden(code: &str, message: &str) -> Halt {
    Halt::Told(Answer::error(StatusCode::FORBIDDEN, code, message))
}

fn listed<'a>(row: &'a Row, column: &str) -> &'a [Value] {
    let list = row.get(column).and_then(Value::as_array);
    list.map(Vec::as_slice).unwrap_or_default()
}

fn has_orders(session: &Row) -> bool {
    !listed(session, "order_ids").is_empty()
}

/// `paymentStartPendingFromMissingOrder`: Payments does not know the orders as they are yet.
fn is_pending(status: StatusCode, body: &Value) -> bool {
    let code = body["error"]["code"].as_str().unwrap_or_default();
    if status == StatusCode::SERVICE_UNAVAILABLE {
        return code == HELD;
    }
    if status != StatusCode::BAD_REQUEST {
        return false;
    }
    let message = body["error"]["message"].as_str().unwrap_or_default();
    NOT_READY.contains(&code) || ([INVALID, "not_found"].contains(&code) && is_unready(message))
}

/// `paymentOrderNotFoundPattern` and `paymentOrderPendingReservationPattern`
fn is_unready(message: &str) -> bool {
    let ends = [
        " was not found.",
        " is not eligible for payment in status pending-reservation.",
    ];
    let order = message.strip_prefix("Order ord_");
    let order = order.and_then(|rest| ends.iter().find_map(|end| rest.strip_suffix(end)));
    order.is_some_and(|order| {
        let is_part = |byte: u8| byte.is_ascii_alphanumeric() || b"_:-".contains(&byte);
        !order.is_empty() && order.bytes().all(is_part)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_payments_does_not_know_yet_are_waited_for() {
        const WAITING: &str =
            "Order ord_1:a-B_ is not eligible for payment in status pending-reservation.";
        for (status, code, message, is_so) in [
            (503, HELD, "", true),
            (503, "unavailable", "", false),
            (400, "order_input_not_ready", "", true),
            (400, "order_not_payment_ready", "", true),
            (409, "order_not_payment_ready", "", false),
            (400, INVALID, "Order ord_1 was not found.", true),
            (400, "not_found", WAITING, true),
            (400, "other", WAITING, false),
            (400, INVALID, "Order ord_ was not found.", false),
            (400, INVALID, "Order ord_1 2 was not found.", false),
            (400, INVALID, "Order ord_1 was not found. ", false),
            (404, "not_found", "Order ord_1 was not found.", false),
        ] {
            let status = StatusCode::from_u16(status).unwrap();
            let body = json!({ "error": { "code": code, "message": message } });
            assert_eq!(
                is_pending(status, &body),
                is_so,
                "{status} {code} {message}"
            );
        }
        assert!(!is_pending(StatusCode::BAD_REQUEST, &Value::Null));
    }
}
