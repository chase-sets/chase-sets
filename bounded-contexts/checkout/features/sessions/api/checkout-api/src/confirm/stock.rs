//! What a checkout holds of sellers' stock until its orders take it over: `createCheckoutInventoryReservations`
//! and `findUnrecordedCheckoutHolds` of `checkout-confirmation.ts`, `checkoutHoldLines` and
//! `RecordCheckoutReservations`.
//!
//! Each try at a hold has a name of its own, made of what it is for and the hold it follows. So whoever asks
//! again, or does not know what became of the first try, finds the same hold.

use super::{Confirming, Halt};
use crate::{
    Row,
    cart_state::event,
    others::heard,
    receipts::Receipts,
    session_cancel::UNCERTAIN,
    session_change::INVALID,
    session_state::{State, Stop},
};
use chase_sets_api_mounts::{Failed, Question, Told, coerce};
use chase_sets_event_store::{NewEvent, now};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};
use std::mem;

/// `checkoutHoldPlacementLimit`
const MOST_TRIES: usize = 5;
const FAMILY: &str = "hold-create";
/// Names the try to Inventory.
const NAMED: &str = "inventory-mutation-attempt";
const TAKEN: &str = "checkout_reservation_unavailable";
/// `MAX_LINE_QUANTITY`
const MOST: i64 = 2_147_483_647;

pub(crate) const CANCELLED: &str = "Cancelled checkout sessions cannot reserve inventory.";
pub(crate) const ORDERED: &str = "Checkout reservations cannot change after orders are created.";
pub(crate) const OFFERED: &str = "Purchase intent does not reserve checkout inventory.";
pub(crate) const NOT_WHOLE: &str = "Checkout reservation quantity must be a positive whole number.";
const TOO_MANY: &str = "Checkout reservation quantity must be at most 2147483647.";
/// What a hold has to say to be kept, and what its buyer reads where it does not.
pub(crate) const PARTS: [(&str, &str); 5] = [
    ("holdId", "Checkout reservations must include a hold id."),
    ("lineKey", "Checkout reservations must include a line key."),
    (
        "sellerAccountId",
        "Checkout reservations must include a seller account.",
    ),
    (
        "inventoryItemId",
        "Checkout reservations must include an inventory item.",
    ),
    ("expiresAt", "Checkout reservations must include an expiry."),
];

/// What came of holding all a checkout needs.
#[derive(Debug, Default)]
pub struct Placed {
    /// What the orders are made from.
    pub holds: Vec<Value>,
    /// Those that hold nothing any more. They are kept, so that no later hold takes the name of one.
    pub ended: Vec<Value>,
    /// What somebody else was quicker with.
    pub taken: Vec<Value>,
    /// Why not every line was asked for. What was held until then still is.
    pub failure: Option<Halt>,
}

/// One item of a seller with all its units, under the key of its first line.
#[derive(Clone, Debug, PartialEq)]
struct Line {
    key: String,
    seller: String,
    item: String,
    quantity: i64,
    said: Value,
}

impl Line {
    /// `holdsLineStock`
    fn is_of(&self, hold: &Value) -> bool {
        hold["lineKey"] == *self.key
            && hold["sellerAccountId"] == *self.seller
            && hold["inventoryItemId"] == *self.item
    }

    /// `checkoutHoldAttemptId`
    fn attempt(&self, session: &str, follows: Option<&str>) -> String {
        let source = json!([session, self.key, self.item, self.quantity, follows]);
        let source = js::stringify(&source);
        let of = [
            "inventory-source-attempt/v1",
            &source,
            "checkout-reservation-create",
        ];
        format!("iat_{}", crate::attempts::digest(&of))
    }

    /// What its buyer is shown of a line that somebody else was quicker with.
    fn taken(&self) -> Value {
        let mut told = json!({
            "lineKey": self.key,
            "sellerAccountId": self.seller,
            "inventoryItemId": self.item,
        });
        for name in ["catalogItemId", "productId", "itemTitle", "productSummary"] {
            if let Some(said) = self.said.get(name) {
                told[name] = said.clone();
            }
        }
        told["quantity"] = self.quantity.into();
        told["reason"] = "reserved-by-another-buyer".into();
        told
    }
}

/// `checkoutHoldLines`: an order can only use a hold for all its units of an item.
fn lines(preview: &Value) -> Result<Vec<Line>, Failed> {
    let unread = || Failed("a line of a fulfillment preview cannot be read".into());
    let list = |value: &Value| value.as_array().cloned().ok_or_else(unread);
    let mut held: Vec<Line> = Vec::new();
    for group in list(&preview["sellerGroups"])? {
        for said in list(&group["lines"])? {
            let text = |name: &str| said[name].as_str().map(str::to_owned).ok_or_else(unread);
            let line = Line {
                key: text("lineKey")?,
                seller: text("sellerAccountId")?,
                item: text("inventoryItemId")?,
                quantity: whole(&said["quantity"]).ok_or_else(unread)?,
                said: said.clone(),
            };
            let same = |known: &&mut Line| known.seller == line.seller && known.item == line.item;
            match held.iter_mut().find(same) {
                Some(known) => known.quantity = known.quantity.saturating_add(line.quantity),
                None => held.push(line),
            }
        }
    }
    Ok(held)
}

/// A whole number, however it was written.
fn whole(value: &Value) -> Option<i64> {
    let number = value.as_f64().filter(|number| number.fract() == 0.0);
    number.map(|number| number as i64)
}

/// `reservationIsUsable`
fn is_usable(hold: &Value, at: i64) -> bool {
    let until = hold["expiresAt"].as_str().map(time::parse);
    hold["status"] == "active" && matches!(until, Some(Parsed::Ms(until)) if until > at)
}

fn at() -> i64 {
    match time::parse(&now()) {
        Parsed::Ms(at) => at,
        _ => i64::MAX,
    }
}

impl Confirming<'_> {
    /// Holds what the preview would order. A hold that still has the right stock is kept. Every other one goes
    /// first, so that it does not stand in the way of the one after it.
    pub(super) async fn held(&self, session: &Row, preview: &Value) -> Result<Placed, Halt> {
        let lines = lines(preview)?;
        let known = holds(session);
        let start = at();
        let is_kept = |hold: &&Value| {
            is_usable(hold, start)
                && lines
                    .iter()
                    .any(|line| line.is_of(hold) && whole(&hold["quantity"]) == Some(line.quantity))
        };
        let (kept, others): (Vec<&Value>, Vec<&Value>) = known.iter().partition(is_kept);
        let mut ended = Vec::new();
        for hold in others {
            let mut hold = hold.clone();
            if hold["status"] == "active" {
                let is_released = is_usable(&hold, start) && self.is_released(&hold).await?;
                hold["status"] = if is_released { "released" } else { "expired" }.into();
            }
            ended.push(hold);
        }
        let mut placed = Placed {
            ended,
            ..Placed::default()
        };
        let kept_for = |line: &Line| kept.iter().find(|hold| line.is_of(hold));
        // The TypeScript asks for several lines in one request, and sends it once more where no answer came.
        let mut may_repeat = lines.iter().filter(|line| kept_for(line).is_none()).count() > 1;
        for line in &lines {
            if let Some(hold) = kept_for(line) {
                placed.holds.push((*hold).clone());
                continue;
            }
            let follows = follows(known, line);
            match self.place(line, follows, &mut may_repeat).await {
                Ok(Some(hold)) => placed.holds.push(hold),
                Ok(None) => placed.taken.push(line.taken()),
                Err(halt) => {
                    // Those that were kept for a line further on are still this checkout's.
                    let mut all: Vec<Value> = kept.into_iter().cloned().collect();
                    let new = placed.holds.iter().filter(|hold| !all.contains(hold));
                    let new: Vec<Value> = new.cloned().collect();
                    all.extend(new);
                    placed.holds = all;
                    placed.failure = Some(halt);
                    break;
                }
            }
        }
        Ok(placed)
    }

    /// Whether Inventory let go of this very hold.
    async fn is_released(&self, hold: &Value) -> Result<bool, Halt> {
        let id = hold["holdId"].as_str().unwrap_or_default();
        let (caller, session) = (self.caller, self.who.session);
        let trace = self.who.context.trace.clone();
        let answer = self.others.holds.release(caller, trace, session, id).await;
        let answer = answer.map_err(|failed| self.uncertain("release", id, &failed.0))?;
        let told = heard(answer)?;
        let released = told.get("holdId").filter(|told| !told.is_null());
        Ok(released.is_none_or(|told| coerce::string(told).as_deref() == Some(id)))
    }

    /// `placeCheckoutHolds`, for one line. None where somebody else has the stock. An answer about a hold whose time
    /// is up is that hold's receipt, and the next try follows it.
    async fn place(
        &self,
        line: &Line,
        mut follows: Option<String>,
        may_repeat: &mut bool,
    ) -> Result<Option<Value>, Halt> {
        let session = self.who.session;
        let mut tries = 0;
        while tries < MOST_TRIES {
            let attempt = line.attempt(session, follows.as_deref());
            let body = json!({
                "checkoutSessionId": session,
                "lineKey": line.key,
                "sellerAccountId": line.seller,
                "inventoryItemId": line.item,
                "quantity": line.quantity,
                // Inventory passes over the numbers this checkout has used before.
                "reservationAttempt": if follows.is_some() { 2 } else { 1 },
            });
            let question = Question {
                headers: &[(NAMED, &attempt)],
                body: Some(&body),
                ..Question::default()
            };
            let why = match self.others.hold.ask(&self.asker, question).await {
                Ok(told) if told.status.is_success() => Ok(told.body),
                Ok(told) if !is_unsure(told.status) => {
                    let is_taken =
                        told.status == StatusCode::CONFLICT && told.body["error"]["code"] == TAKEN;
                    return if is_taken {
                        Ok(None)
                    } else {
                        Err(Halt::heard(told))
                    };
                }
                Ok(told) => Err(format!("a hold was answered {}", told.status)),
                Err(failed) => Err(failed.0),
            };
            let hold = match why {
                Ok(hold) => hold,
                Err(why) => {
                    let known = self.known_hold(&attempt).await;
                    match known.ok().flatten() {
                        Some(known) => known,
                        // Under the same name it is held once, whatever came of the first try.
                        None if mem::take(may_repeat) => continue,
                        None => return Err(self.uncertain("placement", &attempt, &why)),
                    }
                }
            };
            if is_usable(&hold, at()) {
                return Ok(Some(hold));
            }
            follows = hold["holdId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned);
            tries += 1;
        }
        Err(Halt::refused(INVALID, UNCERTAIN))
    }

    /// The hold a try is known to have made: `getMutationAttempt`.
    async fn known_hold(&self, attempt: &str) -> Result<Option<Value>, Halt> {
        let question = Question {
            path: &[attempt],
            ..Question::default()
        };
        let Told {
            status, mut body, ..
        } = self.others.hold_attempt.ask(&self.asker, question).await?;
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(Halt::Heard { status, body });
        }
        Ok((body["family"] == FAMILY).then(|| body["result"].take()))
    }

    /// The holds an earlier confirmation placed for this quote and never heard of. Until they are recorded a
    /// new preview takes them for somebody else's.
    pub(super) async fn unheard(&self, session: &Row, quote: &Value) -> Result<Vec<Value>, Halt> {
        let known = holds(session);
        let mut found = Vec::new();
        for line in lines(quote)? {
            let mut earlier = known.iter().filter(|hold| line.is_of(hold));
            if earlier.any(|hold| is_usable(hold, at())) {
                continue;
            }
            let attempt = line.attempt(self.who.session, follows(known, &line).as_deref());
            let hold = self.known_hold(&attempt).await?;
            found.extend(hold.filter(|hold| is_usable(hold, at())));
        }
        Ok(found)
    }

    /// `recordCheckoutReservations`
    pub(super) async fn record_holds(&self, holds: &[Value]) -> Result<(Row, Receipts), Halt> {
        let state = self.state().await?;
        self.is_as_judged(&state).await?;
        let decide = |state: &State| decided(state, holds, &now()).map(Some);
        let (session, stored) = self.who.change(decide).await?;
        Ok((session, Receipts::of_stored(&stored)))
    }

    /// Nobody knows what became of a hold. The buyer asks again, and finds it by the name of the try.
    fn uncertain(&self, what: &str, named: &str, why: &str) -> Halt {
        tracing::warn!(
            r#type = "checkout.reservation-uncertain",
            sessionId = self.who.session,
            step = what,
            named,
            error = why,
            "checkout.reservation-uncertain"
        );
        Halt::refused(INVALID, UNCERTAIN)
    }
}

fn is_unsure(status: StatusCode) -> bool {
    status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT
}

pub(super) fn holds(session: &Row) -> &[Value] {
    let holds = session
        .get("checkout_reservations")
        .and_then(Value::as_array);
    holds.map_or(&[], Vec::as_slice)
}

/// The last hold there was of a line's stock.
fn follows(known: &[Value], line: &Line) -> Option<String> {
    let last = known.iter().rev().find(|hold| line.is_of(hold))?;
    last["holdId"].as_str().map(str::to_owned)
}

/// `RecordCheckoutReservations` of `decideCheckoutSession`
fn decided(state: &State, holds: &[Value], at: &str) -> Result<NewEvent, Stop> {
    let is_offer = state
        .get("sourceType")
        .is_some_and(|from| from == "offer-intent");
    for (is_so, message) in [
        (state.get("cancelledAt") != Some(&Value::Null), CANCELLED),
        (!state.list("orderIds")?.is_empty(), ORDERED),
        (is_offer, OFFERED),
    ] {
        if is_so {
            return Err(Stop::refused(INVALID, message));
        }
    }
    let holds = holds.iter().map(kept).collect::<Result<Vec<_>, _>>()?;
    let data = json!({
        "sessionId": state.get("sessionId"),
        "reservations": holds,
        "recordedAt": at,
    });
    Ok(event("checkout.session.reservations-recorded", data))
}

/// `normalizeCheckoutReservations`
fn kept(hold: &Value) -> Result<Value, Stop> {
    let text = |name: &str| {
        let text = js::trim(hold[name].as_str().unwrap_or_default());
        let (_, message) = PARTS
            .iter()
            .find(|(part, _)| *part == name)
            .expect("a part");
        match text {
            "" => Err(Stop::refused(INVALID, *message)),
            text => Ok(text.to_owned()),
        }
    };
    let quantity = whole(&hold["quantity"]).filter(|quantity| *quantity > 0);
    let quantity = quantity.ok_or_else(|| Stop::refused(INVALID, NOT_WHOLE));
    let [id, key, seller, item] =
        ["holdId", "lineKey", "sellerAccountId", "inventoryItemId"].map(text);
    let (id, key, seller, item, quantity) = (id?, key?, seller?, item?, quantity?);
    if quantity > MOST {
        return Err(Stop::refused(INVALID, TOO_MANY));
    }
    let extended = hold["extensionCount"].as_f64().unwrap_or_default();
    let status = ["expired", "converted", "released"];
    let status = status.into_iter().find(|known| hold["status"] == *known);
    Ok(json!({
        "holdId": id,
        "lineKey": key,
        "sellerAccountId": seller,
        "inventoryItemId": item,
        "quantity": quantity,
        "expiresAt": text("expiresAt")?,
        "extensionCount": extended.trunc().max(0.0) as i64,
        "status": status.unwrap_or("active"),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_change::tests::session;

    fn line(key: &str, item: &str, quantity: Value) -> Value {
        json!({
            "lineKey": key, "sellerAccountId": "acc_s", "inventoryItemId": item, "catalogItemId": "cat_1",
            "productId": "prd_1", "itemTitle": "Card", "productSummary": null, "quantity": quantity,
        })
    }

    fn preview(groups: &[&[Value]]) -> Value {
        let groups = groups.iter().map(|lines| json!({ "lines": lines }));
        json!({ "sellerGroups": groups.collect::<Vec<_>>() })
    }

    fn hold(id: &str, status: &str, until: &str) -> Value {
        json!({
            "holdId": id, "lineKey": "l_1", "sellerAccountId": "acc_s", "inventoryItemId": "inv_1", "quantity": 3,
            "expiresAt": until, "extensionCount": 0, "status": status,
        })
    }

    #[test]
    fn an_item_is_held_once_with_all_its_units() {
        let told = preview(&[
            &[
                line("l_1", "inv_1", 1.into()),
                line("l_2", "inv_2", 1.into()),
            ],
            &[line("l_3", "inv_1", json!(2.0))],
        ]);
        let told = lines(&told).unwrap();
        let shown: Vec<_> = told
            .iter()
            .map(|line| (line.key.as_str(), line.quantity))
            .collect();
        assert_eq!(shown, [("l_1", 3), ("l_2", 1)]);
        assert_eq!(
            told[0].taken().to_string(),
            concat!(
                r#"{"lineKey":"l_1","sellerAccountId":"acc_s","inventoryItemId":"inv_1","catalogItemId":"cat_1","#,
                r#""productId":"prd_1","itemTitle":"Card","productSummary":null,"quantity":3,"#,
                r#""reason":"reserved-by-another-buyer"}"#
            )
        );
        assert!(lines(&json!({})).is_err());
        assert!(lines(&preview(&[&[line("l_1", "inv_1", json!(1.5))]])).is_err());
    }

    /// The text is the one `inventoryMutationAttemptFromSource` hashes.
    #[test]
    fn a_try_is_named_by_what_it_is_for_and_what_it_follows() {
        let told = preview(&[&[line("l_1", "inv_1", 3.into())]]);
        let line = &lines(&told).unwrap()[0];
        for (follows, source) in [
            (None, r#"["chk_1","l_1","inv_1",3,null]"#),
            (Some("hld_1"), r#"["chk_1","l_1","inv_1",3,"hld_1"]"#),
        ] {
            let of = [
                "inventory-source-attempt/v1",
                source,
                "checkout-reservation-create",
            ];
            let id = format!("iat_{}", crate::attempts::digest(&of));
            assert_eq!(line.attempt("chk_1", follows), id);
        }
        let known = [
            hold("hld_1", "released", "x"),
            hold("hld_2", "expired", "x"),
            json!({ "holdId": "hld_3" }),
        ];
        assert_eq!(follows(&known, line).as_deref(), Some("hld_2"));
        assert_eq!(follows(&known[2..], line), None);
    }

    #[test]
    fn a_hold_counts_while_it_is_active_and_not_over() {
        let at = match time::parse("2026-01-02T00:00:00.000Z") {
            Parsed::Ms(at) => at,
            _ => unreachable!("a time"),
        };
        for (status, until, is_one) in [
            ("active", "2026-01-02T00:00:00.001Z", true),
            ("active", "2026-01-02T00:00:00.000Z", false),
            ("expired", "2027-01-02T00:00:00.000Z", false),
            ("active", "soon", false),
        ] {
            assert_eq!(
                is_usable(&hold("hld_1", status, until), at),
                is_one,
                "{status} {until}"
            );
        }
    }

    #[test]
    fn holds_are_recorded_while_a_checkout_can_still_order() {
        let holds = [json!({
            "holdId": " hld_1 ", "lineKey": "l_1", "sellerAccountId": "acc_s", "inventoryItemId": "inv_1",
            "quantity": 1.0, "expiresAt": "T5", "extensionCount": -1, "status": "gone", "more": 1,
        })];
        let event = decided(&session("cart", &[]), &holds, "T9").unwrap();
        assert_eq!(event.kind, "checkout.session.reservations-recorded");
        assert_eq!(
            event.payload.to_string(),
            concat!(
                r#"{"sessionId":"chk_1","reservations":[{"holdId":"hld_1","lineKey":"l_1","sellerAccountId":"acc_s","#,
                r#""inventoryItemId":"inv_1","quantity":1,"expiresAt":"T5","extensionCount":0,"status":"active"}],"#,
                r#""recordedAt":"T9"}"#
            )
        );
        let cancelled = json!({ "cancelledAt": "T2", "releasedReservationIds": [] });
        let ordered = json!({ "orderIds": ["ord_1"] });
        for (state, message) in [
            (session("cart", &[("cancelled", cancelled)]), CANCELLED),
            (session("buy-now", &[("orders-created", ordered)]), ORDERED),
            (session("offer-intent", &[]), OFFERED),
        ] {
            let told = decided(&state, &holds, "T9").err();
            assert_eq!(told, Some(Stop::refused(INVALID, message)));
        }
        for (name, message) in PARTS {
            let mut odd = holds[0].clone();
            odd[name] = " ".into();
            assert_eq!(kept(&odd), Err(Stop::refused(INVALID, message)));
        }
        for (quantity, message) in [(0, NOT_WHOLE), (MOST + 1, TOO_MANY)] {
            let mut odd = holds[0].clone();
            odd["quantity"] = quantity.into();
            assert_eq!(kept(&odd), Err(Stop::refused(INVALID, message)));
        }
    }
}
