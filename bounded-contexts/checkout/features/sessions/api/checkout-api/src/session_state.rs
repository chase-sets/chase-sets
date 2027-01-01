//! What a checkout session is after its events: `evolveCheckoutSession` of the sessions' `domain.ts`.

use crate::Row;
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Session, Stored, fold_stream, room};
use serde_json::{Map, Value, json};
use std::{borrow::Cow, collections::HashSet};

pub const NOT_FOUND: &str = "Checkout session not found.";
const INVALID_PLAN: &str = "Invalid retained cart cleanup plan.";
const INVALID_COMPLETION: &str = "Invalid cart cleanup completion.";
/// The code of a `CheckoutDomainError` that names none.
const INVALID: &str = "validation_failed";

const CLEANUP: &str = "orderCartCleanup";
/// What a confirmation said when its orders were made, and when its payment began: hashes of it.
pub const ORDER_HASH: &str = "orderHash";
pub const PAYMENT_HASH: &str = "paymentHash";

/// Why there is no session to tell of.
#[derive(Debug, PartialEq)]
pub enum Stop {
    /// `CheckoutDomainError`
    Refused {
        code: &'static str,
        message: Cow<'static, str>,
    },
    Failed(Failed),
}

impl Stop {
    pub fn refused(code: &'static str, message: impl Into<Cow<'static, str>>) -> Self {
        let message = message.into();
        Self::Refused { code, message }
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

fn invalid(message: &'static str) -> Stop {
    Stop::refused(INVALID, message)
}

fn unread() -> Stop {
    Stop::Failed(Failed("a checkout session cannot be read".into()))
}

/// `Boolean(value)`
pub fn says(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

/// `CheckoutSessionState`, under its names. What an event leaves out is not there.
#[derive(Clone, Debug, PartialEq)]
pub struct State(Row);

/// `initialCheckoutSessionState`, as far as a session is asked that has not begun.
impl Default for State {
    fn default() -> Self {
        let mut state = Self(Map::new());
        state.set("lines", json!([]));
        state.set("orderIds", json!([]));
        state.set("checkoutReservations", json!([]));
        state
    }
}

impl State {
    pub fn of(history: &[Stored]) -> Result<Self, Stop> {
        let mut state = Self::default();
        for event in history {
            let data = event.payload.as_object().ok_or_else(unread)?;
            state.take(&event.kind, data)?;
        }
        Ok(state)
    }

    /// The session of a stream, and where that ends. Each event goes once it is taken: a large cart is in several of
    /// them.
    pub async fn read(db: &mut Session, stream: &str) -> Result<(Self, i64), Stop> {
        let mut state = Self::default();
        let take =
            |kind: &str, payload: &Value| state.take(kind, payload.as_object().ok_or_else(unread)?);
        let version = fold_stream(db, stream, take)
            .await
            .map_err(Failed::from)??;
        room::makes(room::cost_of_fields(&state.0))
            .await
            .map_err(Failed::from)?;
        Ok((state, version))
    }

    pub fn take(&mut self, kind: &str, data: &Row) -> Result<(), Stop> {
        match kind.strip_prefix("checkout.session.").unwrap_or_default() {
            "started" => self.begin(data),
            "optimization-goal-selected" => {
                self.hear("optimizationGoal", data, "optimizationGoal");
                self.changed(data);
            }
            "fulfillment-preview-recorded" => {
                for name in ["fulfillmentPreviewRevision", "fulfillmentPreviewSnapshot"] {
                    self.hear(name, data, name);
                }
                if let Some(quote) = known(data, "fulfillmentPreviewSnapshot") {
                    self.set("lastRecordedQuote", quote);
                }
                self.hear("updatedAt", data, "recordedAt");
            }
            "shipping-option-selected" => {
                self.hear("shippingOption", data, "shippingOption");
                self.changed(data);
            }
            "shipping-address-set" => {
                self.hear("shippingAddress", data, "shippingAddress");
                self.changed(data);
            }
            "authenticity-check-opt-in-selected" => {
                let mut chosen = Map::new();
                for name in ["selected", "quoteFingerprint", "selectedAt"] {
                    if let Some(said) = data.get(name) {
                        chosen.insert(name.into(), said.clone());
                    }
                }
                self.set("authenticityCheckOptIn", chosen.into());
                self.changed(data);
            }
            "orders-created" => {
                self.hear("orderIds", data, "orderIds");
                if let Some(plan) = data.get("orderCartCleanupPlan") {
                    self.set(CLEANUP, json!({ "status": "pending", "plan": plan }));
                }
                self.each_reservation(|_| Some("converted"))?;
                let positions = known(data, "orderWriteCommitPositions");
                self.set(
                    "orderWriteCommitPositions",
                    positions.unwrap_or_else(|| json!([])),
                );
                let acknowledged = known(data, "acknowledgedMaterialChanges");
                self.set(
                    "orderAcknowledgedMaterialChanges",
                    acknowledged.unwrap_or_default(),
                );
                self.set(ORDER_HASH, known(data, ORDER_HASH).unwrap_or_default());
                if let Some(revision) = known(data, "fulfillmentPreviewRevision") {
                    self.set("fulfillmentPreviewRevision", revision);
                }
                self.hear("updatedAt", data, "recordedAt");
                self.retained()?;
            }
            "cart-cleanup-completed" => {
                if !self.retained()? || data.get("sessionId") != self.0.get("sessionId") {
                    return Err(invalid(INVALID_COMPLETION));
                }
                self.0[CLEANUP]["status"] = "complete".into();
            }
            "reservations-recorded" => {
                self.hear("checkoutReservations", data, "reservations");
                self.hear("updatedAt", data, "recordedAt");
            }
            "payment-started" => {
                self.hear("paymentId", data, "paymentId");
                self.set(PAYMENT_HASH, known(data, PAYMENT_HASH).unwrap_or_default());
                self.hear("updatedAt", data, "recordedAt");
            }
            "offer-submitted" => {
                self.hear("submittedOfferId", data, "offerId");
                self.hear("updatedAt", data, "recordedAt");
            }
            "cancelled" => {
                let released = data.get("releasedReservationIds").and_then(Value::as_array);
                if released.is_none() && !self.list("checkoutReservations")?.is_empty() {
                    return Err(unread());
                }
                let is_released = |hold: &Value| released.is_some_and(|ids| ids.contains(hold));
                self.each_reservation(|hold| is_released(hold?).then_some("released"))?;
                self.hear("cancelledAt", data, "cancelledAt");
                self.hear("updatedAt", data, "cancelledAt");
            }
            _ => return Err(unread()),
        }
        Ok(())
    }

    fn begin(&mut self, data: &Row) {
        *self = Self::default();
        for name in [
            "sessionId",
            "buyerAccountId",
            "sourceType",
            "shippingOption",
            "lines",
            "createdAt",
        ] {
            self.hear(name, data, name);
        }
        self.hear("updatedAt", data, "createdAt");
        for name in [
            "fulfillmentPreviewRevision",
            "fulfillmentPreviewSnapshot",
            "cartReadinessSnapshot",
            "presentedAnonymousCartId",
            "splitGroupHandoff",
            "handoffExpiresAt",
        ] {
            self.set(name, known(data, name).unwrap_or_default());
        }
        let goal = known(data, "optimizationGoal");
        self.set(
            "optimizationGoal",
            goal.unwrap_or_else(|| "lowest-total".into()),
        );
        let quote = known(data, "fulfillmentPreviewSnapshot");
        self.set("lastRecordedQuote", quote.unwrap_or_default());
        for name in [
            "shippingAddress",
            "authenticityCheckOptIn",
            "paymentId",
            "submittedOfferId",
            "cancelledAt",
        ] {
            self.set(name, Value::Null);
        }
        self.set("orderWriteCommitPositions", json!([]));
    }

    fn set(&mut self, name: &str, value: Value) {
        self.0.insert(name.to_owned(), value);
    }

    fn hear(&mut self, name: &str, data: &Row, said: &str) {
        match data.get(said) {
            Some(value) => self.set(name, value.clone()),
            None => _ = self.0.remove(name),
        }
    }

    /// Whatever a buyer chooses, what it comes to has to be asked anew.
    fn changed(&mut self, data: &Row) {
        self.set("fulfillmentPreviewRevision", Value::Null);
        self.set("fulfillmentPreviewSnapshot", Value::Null);
        self.hear("updatedAt", data, "selectedAt");
    }

    /// Gives a reservation the status there is for its hold, if any.
    fn each_reservation(
        &mut self,
        status: impl Fn(Option<&Value>) -> Option<&'static str>,
    ) -> Result<(), Stop> {
        let held = self.0.get_mut("checkoutReservations");
        for one in held.and_then(Value::as_array_mut).ok_or_else(unread)? {
            let one = one.as_object_mut().ok_or_else(unread)?;
            if let Some(status) = status(one.get("holdId")) {
                one.insert("status".into(), status.into());
            }
        }
        Ok(())
    }

    pub fn get(&self, name: &str) -> Option<&Value> {
        self.0.get(name)
    }

    pub fn list(&self, name: &str) -> Result<&Vec<Value>, Stop> {
        let list = self.0.get(name).and_then(Value::as_array);
        list.ok_or_else(unread)
    }

    pub fn is_of(&self, session: &str, buyer: &str) -> bool {
        let is = |name: &str, id: &str| self.0.get(name).is_some_and(|said| said == id);
        is("sessionId", session) && is("buyerAccountId", buyer)
    }

    /// The key of the cart its buyer had before signing in.
    pub fn presented(&self) -> Option<&str> {
        let presented = self.0.get("presentedAnonymousCartId")?.as_str()?;
        (!presented.is_empty()).then_some(presented)
    }

    pub fn quote(&self) -> Value {
        known(&self.0, "lastRecordedQuote").unwrap_or_default()
    }

    pub fn acknowledged(&self) -> Value {
        known(&self.0, "orderAcknowledgedMaterialChanges").unwrap_or_default()
    }

    /// `retainedOrderCartCleanup`: whether it is known what to take out of the carts. A session from
    /// before that was kept says nothing of it, and a plan that does not fit its session is refused.
    pub fn retained(&self) -> Result<bool, Stop> {
        let Some(cleanup) = self.0.get(CLEANUP) else {
            return Ok(false);
        };
        let plan = &cleanup["plan"];
        let buyer = self.0.get("buyerAccountId");
        let mut sources: Vec<&str> = buyer.and_then(Value::as_str).into_iter().collect();
        if let Some(presented) = self.presented().filter(|cart| !sources.contains(cart)) {
            sources.push(presented);
        }
        let texts = |name: &str| {
            let list = plan.get(name)?.as_array()?;
            list.iter().map(Value::as_str).collect::<Option<Vec<_>>>()
        };
        let session = self.list("lines")?;
        let is_whole = |lines: Vec<&str>| {
            let known = |id: &str| session.iter().any(|line| line["cartLineId"] == id);
            let once: HashSet<&str> = lines.iter().copied().collect();
            once.len() == lines.len() && lines.iter().all(|id| !id.is_empty() && known(id))
        };
        // Of these lines only some copies were ordered.
        let whole = texts("lineIds");
        let partly = match plan.get("partlyOrderedLines") {
            None => Some(&[][..]),
            Some(lines) => lines.as_array().map(Vec::as_slice),
        };
        let is_partly = |lines: &[Value]| {
            lines.iter().all(|one| {
                let id = one.get("lineId");
                let copies = one.get("quantity").and_then(Value::as_f64);
                let copies = copies.filter(|copies| *copies > 0.0 && copies.fract() == 0.0);
                let is_of = |line: &Value| {
                    line.get("cartLineId") == id && copies < line["quantity"].as_f64()
                };
                let is_whole = |whole: &Vec<&str>| whole.iter().any(|it| id == Some(&json!(it)));
                copies.is_some()
                    && session.iter().any(is_of)
                    && lines.iter().filter(|it| it.get("lineId") == id).count() == 1
                    && !whole.as_ref().is_some_and(is_whole)
            })
        };
        let fits = !self.list("orderIds")?.is_empty()
            && self.0.get("sourceType").is_some_and(|from| from == "cart")
            && plan.get("buyerAccountId") == buyer
            && texts("sourceOwnerKeys") == Some(sources)
            && partly.is_some_and(is_partly)
            && whole.is_some_and(is_whole);
        fits.then_some(true).ok_or_else(|| invalid(INVALID_PLAN))
    }

    /// What is still to be taken out of the carts, if that was not done yet: the carts, and each line with the
    /// copies of it that were ordered. Only of a session whose plan was found to fit ([`State::retained`]).
    pub fn unswept(&self) -> Option<Unswept> {
        let cleanup = self.0.get(CLEANUP)?;
        if cleanup["status"] == "complete" {
            return None;
        }
        let plan = &cleanup["plan"];
        let all = |name: &str| plan[name].as_array().into_iter().flatten();
        let session = self.0.get("lines").and_then(Value::as_array);
        // A line that was ordered whole was ordered as often as the session has it.
        let whole = all("lineIds").filter_map(|id| {
            let line = session?
                .iter()
                .rev()
                .find(|line| line["cartLineId"] == *id)?;
            Some((id.as_str()?, &line["quantity"]))
        });
        let partly = all("partlyOrderedLines");
        let partly = partly.filter_map(|one| Some((one["lineId"].as_str()?, &one["quantity"])));
        Some(Unswept {
            carts: all("sourceOwnerKeys")
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
            lines: whole
                .chain(partly)
                .map(|(line, copies): (&str, &Value)| (line.to_owned(), copies.clone()))
                .collect(),
        })
    }

    /// `leftOutCartLines`: writes the cart lines that the orders do not hold in full, where there are any.
    /// They, or their other copies, stayed in the cart.
    pub fn tell_left_out(&self, row: &mut Row) -> Result<(), Stop> {
        let cleanup = self.0.get(CLEANUP);
        let ordered = cleanup.and_then(|cleanup| cleanup["plan"]["lineIds"].as_array());
        let Some(ordered) = ordered else {
            return Ok(());
        };
        let lines = self.list("lines")?.iter();
        let lines = lines.filter_map(|line| line.get("cartLineId"));
        let left = lines.filter(|id| says(Some(id)) && !ordered.contains(id));
        let left: Vec<Value> = left.cloned().collect();
        if !left.is_empty() {
            row.insert("cart_line_ids_left_out".into(), left.into());
        }
        Ok(())
    }

    /// `stateToCheckoutSessionRow`
    pub fn row(&self) -> Result<Row, Stop> {
        let needed = [
            "sessionId",
            "buyerAccountId",
            "sourceType",
            "createdAt",
            "updatedAt",
        ];
        if !needed.iter().all(|name| says(self.0.get(*name))) {
            return Err(invalid(NOT_FOUND));
        }
        let mut row = Map::new();
        for (column, name) in ROW {
            let value = match column {
                "shipping_address_id" => {
                    let address = self.0.get("shippingAddress");
                    let id = address.and_then(|address| address.get("shippingAddressId"));
                    Some(id.cloned().unwrap_or_default())
                }
                "lines"
                | "order_ids"
                | "order_write_commit_positions"
                | "checkout_reservations" => Some(self.list(name)?.clone().into()),
                _ => self.0.get(name).cloned(),
            };
            if let Some(value) = value {
                row.insert(column.into(), value);
            }
        }
        self.tell_left_out(&mut row)?;
        Ok(row)
    }
}

/// What an ordered cart still has to lose.
#[derive(Debug)]
pub struct Unswept {
    pub carts: Vec<String>,
    /// Each line, and how many copies of it were ordered.
    pub lines: Vec<(String, Value)>,
}

/// Each column of a session's page, and what a session calls it.
const ROW: [(&str, &str); 22] = [
    ("session_id", "sessionId"),
    ("buyer_account_id", "buyerAccountId"),
    ("source_type", "sourceType"),
    ("optimization_goal", "optimizationGoal"),
    ("fulfillment_preview_revision", "fulfillmentPreviewRevision"),
    ("fulfillment_preview_snapshot", "fulfillmentPreviewSnapshot"),
    ("cart_readiness_snapshot", "cartReadinessSnapshot"),
    ("split_group_handoff", "splitGroupHandoff"),
    ("shipping_option", "shippingOption"),
    ("shipping_address_id", "shippingAddress"),
    ("shipping_address", "shippingAddress"),
    ("authenticity_check_opt_in", "authenticityCheckOptIn"),
    ("lines", "lines"),
    ("order_ids", "orderIds"),
    ("order_write_commit_positions", "orderWriteCommitPositions"),
    ("checkout_reservations", "checkoutReservations"),
    ("payment_id", "paymentId"),
    ("submitted_offer_id", "submittedOfferId"),
    ("cancelled_at", "cancelledAt"),
    ("created_at", "createdAt"),
    ("updated_at", "updatedAt"),
    ("handoff_expires_at", "handoffExpiresAt"),
];

/// What is said and is not null.
fn known(data: &Row, name: &str) -> Option<Value> {
    data.get(name).filter(|said| !said.is_null()).cloned()
}

#[cfg(test)]
mod tests;
