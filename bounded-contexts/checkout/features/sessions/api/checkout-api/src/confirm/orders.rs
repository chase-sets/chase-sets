//! The orders of a checkout, which Ordering makes, and what is left of them to do in the carts they came from:
//! `createCheckoutOrdersThroughOrdering`, `RecordOrdersCreated` and `session-cleanup.ts`.
//!
//! What to take out of the carts is recorded with the orders. So whoever asks again goes on where the last one
//! stopped, and nothing is taken out twice.

use super::{Confirming, Halt, listed, step, stock};
use crate::{
    Row, attempts,
    cart_attempt::{self, Buyer, Known},
    cart_commands::{self, Command, Write},
    cart_state::event,
    delivered_quote::unserved,
    receipts::{Receipts, is_position},
    session_change::INVALID,
    session_preview,
    session_state::{State, Stop, Unswept},
    sessions,
};
use chase_sets_api_mounts::{Failed, Question, Told, coerce};
use chase_sets_event_store::{NewEvent, now};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

const SWEEP: &str = "cart.session-cleanup";
pub(crate) const UNSWEPT: &str = "Order cart cleanup could not be confirmed.";
pub(crate) const CANCELLED: &str = "Cancelled checkout sessions cannot create orders.";
pub(crate) const EXPIRED: &str = "This checkout handoff has expired. Start a new checkout.";
pub(crate) const NO_ADDRESS: &str =
    "Checkout requires a shipping address before orders are created.";
pub(crate) const OFFERED: &str = "Purchase intent does not create orders during checkout.";
pub(crate) const UNNAMED: &str = "Checkout must record created orders.";
pub(crate) const NO_ORDERS: &str = "Checkout must record at least one order.";
const IS_CANCELLED: &str = "checkout_cancelled";
const IS_EXPIRED: &str = "checkout_expired";

/// What Ordering made, as a session is told of it.
pub struct Made<'a> {
    pub orders: Vec<String>,
    /// Each line they hold, and how many copies of it. None where Ordering does not say, and then the carts stay
    /// as they are.
    pub lines: Option<Vec<Value>>,
    /// Where Ordering stored them.
    pub positions: Vec<Value>,
    pub hash: String,
    pub revision: Option<&'a str>,
    pub is_acknowledged: bool,
}

impl Confirming<'_> {
    /// `assertReadyForOrderCreation`: the session as its events have it, if it can still be ordered.
    pub(super) async fn ready(&self) -> Result<State, Halt> {
        let state = self.state().await?;
        self.is_ready(&state).await?;
        Ok(state)
    }

    async fn is_ready(&self, state: &State) -> Result<(), Halt> {
        is_open(state, &now())?;
        self.is_as_judged(state).await?;
        let address = state.get("shippingAddress").unwrap_or(&Value::Null);
        match unserved(address) {
            Some((code, message)) => Err(Halt::refused(code, message)),
            None => Ok(()),
        }
    }

    /// `assertCurrentCartReadinessForUncommittedSession` and `assertOrderableSessionFulfillmentAssigned`
    pub(super) async fn is_as_judged(&self, state: &State) -> Result<(), Halt> {
        let presented = state.presented().map(str::to_owned);
        let row = state.row()?;
        if !crate::session_state::says(row.get("cancelled_at")) {
            sessions::judged_again(self.who.db, self.who.buyer, &row, presented).await?;
        }
        if !session_preview::is_offer(&row) && !listed(&row, "lines").iter().all(is_assigned) {
            return Err(Halt::refused(sessions::UNRESOLVED, sessions::UNAVAILABLE));
        }
        Ok(())
    }

    /// `findCheckoutOrdersThroughOrdering`: the orders an earlier confirmation made and never heard of.
    pub(super) async fn earlier_orders(&self, session: &Row) -> Result<Told, Halt> {
        let asked = session_preview::request(session, None, None);
        let source = asked["sourceType"].as_str().unwrap_or_default();
        let question = Question {
            query: &[
                ("checkoutSessionId", self.who.session),
                ("sourceType", source),
            ],
            ..Question::default()
        };
        succeeded(self.others.orders.ask(&self.asker, question).await?)
    }

    /// `createCheckoutOrdersThroughOrdering`, for the preview the holds were placed for.
    pub(super) async fn order(
        &self,
        session: &Row,
        preview: &Value,
        revision: Option<&str>,
        is_acknowledged: bool,
        holds: &[Value],
    ) -> Result<Told, Halt> {
        let mut body = session_preview::request(session, None, None);
        let revision = revision.map_or_else(|| preview["revision"].clone(), Value::from);
        body["fulfillmentPreviewRevision"] = revision;
        body["acknowledgedMaterialChanges"] = is_acknowledged.into();
        let holds = holds.iter().map(|hold| {
            let parts = ["holdId", "sellerAccountId", "inventoryItemId", "quantity"];
            Value::from(Map::from_iter(
                parts.map(|name| (name.to_owned(), hold[name].clone())),
            ))
        });
        body["checkoutReservations"] = holds.collect::<Vec<_>>().into();
        let question = Question {
            body: Some(&body),
            ..Question::default()
        };
        succeeded(self.others.order.ask(&self.asker, question).await?)
    }

    /// `recordOrdersCreated`
    pub(super) async fn record_orders(&self, made: &Made<'_>) -> Result<(Row, Receipts), Halt> {
        let has_none = async {
            let state = self.state().await?;
            let has_none = state.list("orderIds")?.is_empty();
            if has_none {
                self.is_ready(&state).await?;
            }
            Ok::<_, Halt>(has_none)
        };
        if step(has_none).await? {
            let decide = |state: &State| decided(state, made, &now());
            let recorded = step(async { self.who.change(decide).await.map(drop) }).await;
            // It can have been stored and its answer lost, so what is told is what is there.
            if let Err(stop) = recorded {
                let known = step(self.known()).await.unwrap_or_default();
                return Err(self.unfinished(stop.into(), known));
            }
        }
        self.sweep().await
    }

    /// `resumeOrderCartCleanup`: takes what was ordered out of the carts it came from, if that is still to be
    /// done, and tells of all the session has stored.
    pub(super) async fn sweep(&self) -> Result<(Row, Receipts), Halt> {
        let mut known = Receipts::default();
        match self.swept(&mut known).await {
            Ok(session) => Ok((session, known)),
            Err(halt) => {
                // The last of it can have been stored and its answer lost.
                if let Ok(there) = step(self.known()).await {
                    known = there;
                }
                Err(self.unfinished(halt, known))
            }
        }
    }

    async fn swept(&self, known: &mut Receipts) -> Result<Row, Halt> {
        // Only what is left to do is kept while the carts are read, and not the session.
        let left = async {
            let (state, there) = self.stored().await?;
            let swept = match state.unswept() {
                Some(left) => Err(left),
                None => Ok(state.row()?),
            };
            Ok::<_, Halt>((swept, there))
        };
        let (swept, there) = step(left).await?;
        *known = there;
        let Unswept { carts, lines } = match swept {
            Ok(session) => return Ok(session),
            Err(left) => left,
        };
        // A line leaves the buyer's cart, those the buyer has claimed and the one it came from at once. One of
        // them that somebody else has claimed is refused, and that is told.
        // A cart can have 250 lines, so it is not read anew for each.
        let mut known_carts = Known::default();
        for (line, copies) in lines {
            step(self.take_out(&carts, &line, &copies, &mut known_carts)).await?;
        }
        let decide = |state: &State| completed(state, &now());
        let (session, _) = step(self.who.change(decide)).await?;
        *known = step(self.known()).await?;
        Ok(session)
    }

    /// Where the events of the session and of its orders are.
    async fn known(&self) -> Result<Receipts, Halt> {
        Ok(self.stored().await?.1)
    }

    /// `applyOrderCartCleanupAttempt`: the ordered copies of one line. The same change however often it is asked.
    async fn take_out(
        &self,
        carts: &[String],
        line: &str,
        copies: &Value,
        known: &mut Known,
    ) -> Result<(), Halt> {
        let who = &self.who;
        let command = Command::TakeOut {
            line: line.to_owned(),
            copies: copies.as_f64().unwrap_or(f64::NAN),
            carts: carts.to_vec(),
        };
        let write = Write {
            kind: SWEEP,
            target: line.to_owned(),
            commands: vec![command],
        };
        let buyer = Buyer {
            db: who.db,
            commits: who.commits,
            context: who.context,
            owner: who.buyer,
            is_guest: who.buyer.starts_with(attempts::ANONYMOUS),
        };
        let said = json!({ "type": "remove", "lineId": line, "quantity": copies, "sourceOwnerKeys": carts });
        let hash = cart_attempt::hash(&json!({ "commands": [said] }));
        // One that lost to other changes of the carts is recorded as such for good, and changed nothing. Whoever
        // asks again goes on to the next name, so the copies still leave the carts once.
        let mut retry = 0;
        let told = loop {
            let id = attempt(who.session, who.buyer, line, retry);
            let told = buyer.execute_on(&write, &id, &hash, known).await;
            let told = told.map_err(|stop| match stop {
                cart_commands::Stop::Failed(failed) => Halt::Failed(failed),
                cart_commands::Stop::Refused(code, message) => {
                    Halt::from(Stop::refused(code, message))
                }
            })?;
            if !(told.is_replayed && told.result["ownerStatus"] == "failed-safe") {
                break told.result;
            }
            retry += 1;
        };
        let is_committed = told["ownerStatus"] == "committed";
        let line = Some(&told["vector"][0]).filter(|line| is_committed && !line.is_null());
        if line.is_some_and(|line| line["outcome"] == "succeeded") {
            return Ok(());
        }
        let why = line
            .and_then(|line| line["message"].as_str())
            .unwrap_or(UNSWEPT);
        Err(Stop::refused(INVALID, why.to_owned()).into())
    }

    /// The session as its events have it, and where they are, with those of the orders made from it:
    /// `readCleanupCommitMetadata`.
    async fn stored(&self) -> Result<(State, Receipts), Halt> {
        let (state, history) = {
            let mut db = self.who.db.session().await.map_err(Failed::from)?;
            self.who.history(&mut db).await?
        };
        let mut there = Receipts::of_stored(&history);
        let orders = Receipts::of_kept(state.list("orderWriteCommitPositions")?);
        there.add_sources(&orders);
        Ok((state, there))
    }

    /// The orders stand, and what is left to do is done when the buyer asks again.
    fn unfinished(&self, halt: Halt, known: Receipts) -> Halt {
        let why = match &halt {
            Halt::Failed(failed) => failed.0.clone(),
            other => format!("{other:?}"),
        };
        tracing::warn!(
            r#type = "checkout.cart-cleanup-unfinished",
            sessionId = self.who.session,
            error = why,
            "checkout.cart-cleanup-unfinished"
        );
        Halt::Cleanup(known)
    }
}

/// `assertSessionNotCancelled` and `assertCheckoutHandoffNotExpired`
fn is_open(state: &State, at: &str) -> Result<(), Halt> {
    if crate::session_state::says(state.get("cancelledAt")) {
        return Err(Halt::refused(IS_CANCELLED, CANCELLED));
    }
    let until = state.get("handoffExpiresAt").and_then(Value::as_str);
    let until = until.filter(|until| !until.is_empty());
    let is_over = until.is_some_and(|until| match (time::parse(at), time::parse(until)) {
        (Parsed::Ms(at), Parsed::Ms(until)) => at >= until,
        _ => false,
    });
    if is_over && state.list("orderIds")?.is_empty() {
        return Err(Halt::refused(IS_EXPIRED, EXPIRED));
    }
    Ok(())
}

/// `checkoutLineHasAssignedFulfillment`
fn is_assigned(line: &Value) -> bool {
    let named = |name: &str| line.get(name).filter(|id| !id.is_null());
    let listing = named("lockedListingId").or_else(|| named("listingId"));
    let listing = listing.and_then(Value::as_str).unwrap_or_default();
    line["availabilityState"] == "available"
        && line["fulfillmentMode"] == "locked-listing"
        && !js::trim(listing).is_empty()
}

/// `checkoutOrderCartCleanupAttemptId`
fn attempt(session: &str, owner: &str, line: &str, retry: usize) -> String {
    let of = format!("checkout-order-cart-cleanup/v2\n{session}\n{owner}\n{line}\n{retry}");
    base64url(&Sha256::digest(of))
}

/// Without the padding.
fn base64url(bytes: &[u8]) -> String {
    const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut text = String::new();
    for part in bytes.chunks(3) {
        let at = |index: usize| u32::from(part.get(index).copied().unwrap_or_default());
        let bits = at(0) << 16 | at(1) << 8 | at(2);
        for letter in 0..=part.len() {
            let index = bits >> (18 - 6 * letter) & 63;
            text.push(char::from(LETTERS[index as usize]));
        }
    }
    text
}

fn succeeded(told: Told) -> Result<Told, Halt> {
    match told.status.is_success() {
        true => Ok(told),
        false => Err(Halt::heard(told)),
    }
}

/// `parseOrderIds`
pub(super) fn named(told: &Value) -> Result<Vec<String>, Halt> {
    let orders = told["orderIds"].as_array().into_iter().flatten();
    let orders = orders.map(|order| {
        coerce::string(order).ok_or_else(|| Failed("an order cannot be named".into()))
    });
    let mut orders = orders.collect::<Result<Vec<_>, _>>()?;
    orders.retain(|order| !order.is_empty());
    Ok(orders)
}

/// `parseOrderedLines`: the lines the orders hold. None where Ordering does not say, and then nothing counts as
/// ordered.
pub(super) fn ordered(told: &Value) -> Option<Vec<Value>> {
    let lines = told["orderedLines"].as_array()?;
    let is_whole = |copies: f64| copies > 0.0 && copies.fract() == 0.0;
    let is_read = |line: &Value| {
        line["lineKey"].is_string() && line["quantity"].as_f64().is_some_and(is_whole)
    };
    lines.iter().all(is_read).then(|| lines.clone())
}

/// `RecordOrdersCreated` of `decideCheckoutSession`
fn decided(state: &State, made: &Made<'_>, at: &str) -> Result<Option<NewEvent>, Stop> {
    let is_from = |from: &str| state.get("sourceType").is_some_and(|said| said == from);
    let is_unset = |name: &str| state.get(name).is_none_or(Value::is_null);
    for (is_so, message) in [
        (state.get("cancelledAt") != Some(&Value::Null), CANCELLED),
        (is_unset("shippingAddress"), NO_ADDRESS),
        (is_from("offer-intent"), OFFERED),
    ] {
        if is_so {
            return Err(Stop::refused(INVALID, message));
        }
    }
    if !state.list("orderIds")?.is_empty() {
        return Ok(None);
    }
    let orders = made.orders.iter().map(|order| match js::trim(order) {
        "" => Err(Stop::refused(INVALID, UNNAMED)),
        order => Ok(order),
    });
    let orders = orders.collect::<Result<Vec<_>, _>>()?;
    if orders.is_empty() {
        return Err(Stop::refused(INVALID, NO_ORDERS));
    }
    let mut data = json!({ "sessionId": state.get("sessionId"), "orderIds": orders });
    if let Some(ordered) = made.lines.as_ref().filter(|_| is_from(sessions::CART)) {
        data["orderCartCleanupPlan"] = plan(state, ordered)?;
    }
    data["orderWriteCommitPositions"] = made.positions.iter().filter_map(position).collect();
    for (name, text) in [
        ("orderHash", Some(made.hash.as_str())),
        ("fulfillmentPreviewRevision", made.revision),
    ] {
        let text = text.map(js::trim).filter(|text| !text.is_empty());
        if let Some(text) = text {
            data[name] = text.into();
        }
    }
    data["acknowledgedMaterialChanges"] = made.is_acknowledged.into();
    data["recordedAt"] = at.into();
    Ok(Some(event("checkout.session.orders-created", data)))
}

/// `orderCartCleanupPlan`: what leaves which carts. A line the orders hold in full is named, and of one they hold
/// in part it is said how many copies.
fn plan(state: &State, ordered: &[Value]) -> Result<Value, Stop> {
    let mut whole: Vec<&Value> = Vec::new();
    let mut partly: Vec<Value> = Vec::new();
    for line in state.list("lines")? {
        let id = line.get("cartLineId");
        let Some(id) = id.filter(|id| crate::session_state::says(Some(id))) else {
            continue;
        };
        let held = ordered.iter().rev().find(|held| held["lineKey"] == *id);
        let Some(held) = held.map(|held| &held["quantity"]) else {
            continue;
        };
        if held.as_f64() >= line["quantity"].as_f64() {
            if !whole.contains(&id) {
                whole.push(id);
            }
        } else if !partly.iter().any(|one| one["lineId"] == *id) {
            partly.push(json!({ "lineId": id, "quantity": held }));
        }
    }
    let buyer = state.get("buyerAccountId").and_then(Value::as_str);
    let mut carts: Vec<&str> = buyer.into_iter().collect();
    carts.extend(state.presented().filter(|cart| Some(*cart) != buyer));
    let mut plan = json!({ "buyerAccountId": buyer, "sourceOwnerKeys": carts, "lineIds": whole });
    if !partly.is_empty() {
        plan["partlyOrderedLines"] = partly.into();
    }
    Ok(plan)
}

/// `normalizeCommitPositions`
fn position(said: &Value) -> Option<Value> {
    let text = |name: &str| said[name].as_str().map(js::trim);
    let source = text("sourceContextName").filter(|source| !source.is_empty())?;
    let position = text("maxGlobalPosition").filter(|position| is_position(position))?;
    let mut events: Vec<&str> = Vec::new();
    for id in said["eventIds"]
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .map(js::trim)
    {
        if !id.is_empty() && !events.contains(&id) {
            events.push(id);
        }
    }
    let told =
        json!({ "sourceContextName": source, "maxGlobalPosition": position, "eventIds": events });
    (!events.is_empty()).then_some(told)
}

/// `CompleteOrderCartCleanup`
fn completed(state: &State, at: &str) -> Result<Option<NewEvent>, Stop> {
    if state.unswept().is_none() {
        return Ok(None);
    }
    let data = json!({ "sessionId": state.get("sessionId"), "completedAt": at });
    Ok(Some(event("checkout.session.cart-cleanup-completed", data)))
}

/// Whether a session has holds on record, so that an earlier confirmation got that far.
pub(super) fn has_holds(session: &Row) -> bool {
    !stock::holds(session).is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_change::tests::{session, session_with};

    fn made(lines: Value) -> Made<'static> {
        let position = |name: &str, position: &str, events: Value| json!({ "sourceContextName": name, "maxGlobalPosition": position, "eventIds": events });
        Made {
            orders: vec![" ord_1 ".into()],
            lines: lines.as_array().cloned(),
            positions: vec![
                position("ordering", "9", json!(["evt_1", "evt_1", " "])),
                position("ordering", "09", json!(["evt_1"])),
                position("ordering", "9", json!([])),
            ],
            hash: "h".into(),
            revision: Some(" "),
            is_acknowledged: true,
        }
    }

    fn sent() -> (&'static str, Value) {
        let address = json!({ "name": "Ada" });
        (
            "shipping-address-set",
            json!({ "shippingAddress": address, "selectedAt": "T2" }),
        )
    }

    #[test]
    fn orders_are_recorded_with_what_leaves_the_carts() {
        let id = json!("cli_1");
        let lines = json!([
            { "cartLineId": id, "quantity": 2 }, { "cartLineId": "cli_2", "quantity": 3 },
            { "cartLineId": "cli_3", "quantity": 1 }, { "cartLineId": null, "quantity": 1 },
        ]);
        let state = session_with("cart", lines, &[sent()]);
        let ordered =
            json!([{ "lineKey": "cli_2", "quantity": 2 }, { "lineKey": id, "quantity": 2 }]);
        let event = decided(&state, &made(ordered), "T9").unwrap().unwrap();
        assert_eq!(event.kind, "checkout.session.orders-created");
        let data = event.payload;
        assert_eq!(data["orderIds"], json!(["ord_1"]));
        assert_eq!(data["orderCartCleanupPlan"]["lineIds"], json!([id]));
        assert_eq!(
            data["orderCartCleanupPlan"]["partlyOrderedLines"],
            json!([{ "lineId": "cli_2", "quantity": 2 }])
        );
        assert_eq!(
            data["orderCartCleanupPlan"]["buyerAccountId"],
            data["orderCartCleanupPlan"]["sourceOwnerKeys"][0]
        );
        assert_eq!(
            data["orderWriteCommitPositions"],
            json!([{ "sourceContextName": "ordering", "maxGlobalPosition": "9", "eventIds": ["evt_1"] }])
        );
        assert_eq!(
            (&data["orderHash"], &data["acknowledgedMaterialChanges"]),
            (&json!("h"), &json!(true))
        );
        assert!(data.get("fulfillmentPreviewRevision").is_none());
        // Nothing leaves a cart that is in no order, and where nobody says what is, nothing is planned.
        for lines in [json!([]), json!([{ "lineKey": "other", "quantity": 1 }])] {
            let event = decided(&state, &made(lines), "T9").unwrap().unwrap();
            let plan = &event.payload["orderCartCleanupPlan"];
            assert_eq!(plan["lineIds"], json!([]));
            assert!(plan.get("partlyOrderedLines").is_none());
        }
        let event = decided(&state, &made(Value::Null), "T9").unwrap().unwrap();
        assert!(event.payload.get("orderCartCleanupPlan").is_none());

        let mut after = state;
        after
            .take("checkout.session.orders-created", data.as_object().unwrap())
            .unwrap();
        let unswept = after.unswept().unwrap();
        let left = ["cli_1", "cli_2"].map(|line| (line.to_owned(), json!(2)));
        assert_eq!(unswept.lines, left);
        assert!(decided(&after, &made(json!([])), "T9").unwrap().is_none());
        let event = completed(&after, "T10").unwrap().unwrap();
        assert_eq!(
            event.payload.to_string(),
            r#"{"sessionId":"chk_1","completedAt":"T10"}"#
        );
        after
            .take(event.kind, event.payload.as_object().unwrap())
            .unwrap();
        assert!(after.unswept().is_none() && completed(&after, "T11").unwrap().is_none());
    }

    #[test]
    fn what_was_bought_at_once_leaves_no_cart() {
        let event = decided(
            &session("buy-now", &[sent()]),
            &made(json!([{ "lineKey": "l_1", "quantity": 1 }])),
            "T9",
        );
        assert!(
            event
                .unwrap()
                .unwrap()
                .payload
                .get("orderCartCleanupPlan")
                .is_none()
        );
    }

    #[test]
    fn a_session_that_cannot_order_records_none() {
        let cancelled = json!({ "cancelledAt": "T2", "releasedReservationIds": [] });
        for (state, message) in [
            (
                session("cart", &[sent(), ("cancelled", cancelled)]),
                CANCELLED,
            ),
            (session("cart", &[]), NO_ADDRESS),
            (session("offer-intent", &[sent()]), OFFERED),
        ] {
            let told = decided(&state, &made(json!([])), "T9").err();
            assert_eq!(told, Some(Stop::refused(INVALID, message)));
        }
        let state = session("buy-now", &[sent()]);
        for (orders, message) in [(vec![], NO_ORDERS), (vec![" ".to_owned()], UNNAMED)] {
            let made = Made {
                orders,
                ..made(json!([]))
            };
            let told = decided(&state, &made, "T9").err();
            assert_eq!(told, Some(Stop::refused(INVALID, message)));
        }
    }

    #[test]
    fn a_line_has_somebody_who_sends_it() {
        let line = json!({ "availabilityState": "available", "fulfillmentMode": "locked-listing", "listingId": "lst_1" });
        assert!(is_assigned(&line));
        for (name, said) in [
            ("availabilityState", json!("changed")),
            ("fulfillmentMode", json!("optimize")),
            ("listingId", json!(null)),
            ("lockedListingId", json!(" ")),
        ] {
            let mut odd = line.clone();
            odd[name] = said;
            assert!(!is_assigned(&odd), "{name}");
        }
    }

    /// The expected text is Node's `digest("base64url")` of the same bytes.
    #[test]
    fn a_line_is_taken_out_under_one_name() {
        for (bytes, text) in [
            (&[][..], ""),
            (&[0xff], "_w"),
            (&[0xff, 0xee], "_-4"),
            (&[0xff, 0xee, 0xdd], "_-7d"),
        ] {
            assert_eq!(base64url(bytes), text);
        }
        let id = attempt("chk_1", "acc_1", "cli_1", 0);
        assert!(id.len() == 43 && attempts::is_attempt(&id));
        assert_ne!(id, attempt("chk_1", "acc_1", "cli_1", 1));
    }

    #[test]
    fn what_is_ordered_is_known_only_where_all_of_it_can_be_read() {
        let line = |key: Value, copies: Value| json!({ "lineKey": key, "quantity": copies });
        let told = |lines: Value| ordered(&json!({ "orderedLines": lines }));
        let good = line(json!("cli_1"), json!(2));
        assert_eq!(told(json!([good])), Some(vec![good.clone()]));
        assert_eq!(told(json!([])), Some(Vec::new()));
        assert_eq!(ordered(&json!({ "orderIds": [] })), None);
        for odd in [
            Value::Null,
            line(json!(1), json!(1)),
            line(json!("cli_2"), json!(0)),
            line(json!("cli_2"), json!(1.5)),
            line(json!("cli_2"), json!("1")),
        ] {
            assert_eq!(told(json!([good, odd])), None);
        }
    }
}
