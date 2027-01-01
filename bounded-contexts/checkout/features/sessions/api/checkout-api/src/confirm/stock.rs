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
use std::{collections::VecDeque, mem};

/// `checkoutHoldPlacementLimit`
const MOST_TRIES: usize = 5;
/// `CHECKOUT_RESERVATIONS_PER_REQUEST`
const AT_ONCE: usize = 50;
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

/// A line that is still to be held.
struct Pending<'a> {
    /// Which of the checkout's lines it is.
    at: usize,
    line: &'a Line,
    /// The hold that its next try is named after, and how many tries it has had.
    follows: Option<String>,
    tries: usize,
}

impl Pending<'_> {
    fn attempt(&self, session: &str) -> String {
        self.line.attempt(session, self.follows.as_deref())
    }

    /// `checkoutHoldRequest`
    fn asked(&self) -> Value {
        json!({
            "lineKey": self.line.key,
            "sellerAccountId": self.line.seller,
            "inventoryItemId": self.line.item,
            "quantity": self.line.quantity,
            // Inventory passes over the numbers this checkout has used before.
            "reservationAttempt": if self.follows.is_some() { 2 } else { 1 },
        })
    }

    /// Its time is up, so this was the hold's receipt. The next try follows it, if there is one left.
    fn goes_on(&mut self, ended: &Value) -> bool {
        let id = ended["holdId"].as_str().filter(|id| !id.is_empty());
        self.follows = id.map(str::to_owned);
        self.tries += 1;
        self.tries < MOST_TRIES
    }
}

/// What came of asking for a line.
enum Came {
    Held(Value),
    /// Somebody else has the stock.
    Taken,
}

/// How far a checkout got with the lines it has to hold.
struct Placing {
    /// What came of each line, by its place among the checkout's.
    came: Vec<Option<Came>>,
    /// The tries that may have stored a hold although nobody said so.
    unsure: Vec<(usize, String)>,
    /// A request whose answer was lost is sent once more.
    may_repeat: bool,
}

impl Placing {
    fn new(lines: usize) -> Self {
        let mut came = Vec::new();
        came.resize_with(lines, || None);
        Self {
            came,
            unsure: Vec::new(),
            may_repeat: true,
        }
    }

    /// Takes in what was answered for several lines. Those to be asked for once more come back.
    fn hear<'a>(
        &mut self,
        asked: Vec<(Pending<'a>, String)>,
        answers: Vec<Value>,
        uncertain: impl Fn(&str, &str) -> Halt,
    ) -> Result<Vec<Pending<'a>>, Halt> {
        // The first line is always tried. Without an answer for it, asking again would never end.
        let is_odd = answers.len() != asked.len() || answers[0]["outcome"] == "not-tried";
        let mut failure = is_odd.then(|| uncertain(&asked[0].1, "not every line was answered"));
        let mut again = Vec::new();
        let mut answers = answers.into_iter();
        for (mut one, attempt) in asked {
            let mut answer = answers.next().unwrap_or_default();
            let failed = match answer["outcome"].as_str() {
                Some("held") => {
                    let hold = answer["reservation"].take();
                    if is_usable(&hold, at()) {
                        self.came[one.at] = Some(Came::Held(hold));
                        continue;
                    }
                    if one.goes_on(&hold) {
                        again.push(one);
                        continue;
                    }
                    Halt::refused(INVALID, UNCERTAIN)
                }
                Some("refused") => {
                    let status = answer["status"].as_u64();
                    let status = status.and_then(|status| u16::try_from(status).ok());
                    let status = status.and_then(|status| StatusCode::from_u16(status).ok());
                    let status = status.unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                    let body = answer["body"].take();
                    if is_taken(status, &body) {
                        self.came[one.at] = Some(Came::Taken);
                        continue;
                    }
                    Halt::Heard { status, body }
                }
                Some("not-tried") => {
                    again.push(one);
                    continue;
                }
                _ => {
                    self.unsure.push((one.at, attempt.clone()));
                    again.push(one);
                    if mem::take(&mut self.may_repeat) {
                        continue;
                    }
                    uncertain(&attempt, "nobody knows whether a line is held")
                }
            };
            failure.get_or_insert(failed);
        }
        failure.map_or(Ok(again), Err)
    }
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
        let pending = lines.iter().enumerate().map(|(at, line)| Pending {
            at,
            line,
            follows: follows(known, line),
            tries: 0,
        });
        let pending = pending.filter(|pending| kept_for(pending.line).is_none());
        let (came, failure) = self.place_all(lines.len(), pending.collect()).await;
        for (line, came) in lines.iter().zip(came) {
            match (kept_for(line), came) {
                (Some(hold), _) => placed.holds.push((*hold).clone()),
                (None, Some(Came::Held(hold))) => placed.holds.push(hold),
                (None, Some(Came::Taken)) => placed.taken.push(line.taken()),
                (None, None) => {}
            }
        }
        if failure.is_some() {
            // Every hold that still keeps stock stays on record, also a second one of the same line.
            let mut all: Vec<Value> = kept.into_iter().cloned().collect();
            for hold in mem::take(&mut placed.holds) {
                if !all.contains(&hold) {
                    all.push(hold);
                }
            }
            placed.holds = all;
            placed.failure = failure;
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

    /// `placeCheckoutHolds`: what came of each line, and why not all of them were asked for. Every line keeps the
    /// attempt it would have by itself, so a request that is sent once more finds what the first one stored.
    async fn place_all(
        &self,
        lines: usize,
        mut pending: VecDeque<Pending<'_>>,
    ) -> (Vec<Option<Came>>, Option<Halt>) {
        let mut placing = Placing::new(lines);
        let failure = loop {
            if pending.len() > 1 {
                let asked = pending.drain(..pending.len().min(AT_ONCE)).collect();
                match self.place_some(asked, &mut placing).await {
                    Ok(again) => again
                        .into_iter()
                        .rev()
                        .for_each(|one| pending.push_front(one)),
                    Err(halt) => break halt,
                }
                continue;
            }
            let Some(last) = pending.pop_front() else {
                return (placing.came, None);
            };
            let at = last.at;
            match self.place(last).await {
                Ok(one) => placing.came[at] = Some(one),
                Err(halt) => break halt,
            }
        };
        let Placing {
            mut came, unsure, ..
        } = placing;
        // What Inventory stored for these is this checkout's too, so that cancelling it lets go of them.
        for (line, attempt) in unsure {
            if came[line].is_some() {
                continue;
            }
            match self.known_hold(&attempt).await {
                Ok(Some(hold)) if is_usable(&hold, at()) => came[line] = Some(Came::Held(hold)),
                Ok(_) => {}
                // Inventory still does not answer. What it holds ends by itself.
                Err(_) => break,
            }
        }
        (came, Some(failure))
    }

    /// Asks for several lines in one request.
    async fn place_some<'a>(
        &self,
        asked: Vec<Pending<'a>>,
        placing: &mut Placing,
    ) -> Result<Vec<Pending<'a>>, Halt> {
        let session = self.who.session;
        let named = |one: Pending<'a>| {
            let attempt = one.attempt(session);
            (one, attempt)
        };
        let asked: Vec<_> = asked.into_iter().map(named).collect();
        let lines = asked.iter().map(|(one, attempt)| {
            let mut line = one.asked();
            line["mutationAttemptId"] = attempt.as_str().into();
            line
        });
        let body = json!({ "checkoutSessionId": session, "lines": lines.collect::<Vec<_>>() });
        let question = Question {
            body: Some(&body),
            ..Question::default()
        };
        let uncertain = |attempt: &str, why: &str| self.uncertain("placement", attempt, why);
        let why = match self.others.hold_all.ask(&self.asker, question).await {
            Ok(mut told) if told.status.is_success() => {
                let answers = match told.body["results"].take() {
                    Value::Array(answers) => answers,
                    _ => Vec::new(),
                };
                return placing.hear(asked, answers, uncertain);
            }
            Ok(told) if !is_unsure(told.status) => return Err(Halt::heard(told)),
            Ok(told) => format!("holds were answered {}", told.status),
            Err(failed) => failed.0,
        };
        let tries = asked.iter().map(|(one, attempt)| (one.at, attempt.clone()));
        placing.unsure.extend(tries);
        if mem::take(&mut placing.may_repeat) {
            return Ok(asked.into_iter().map(|(one, _)| one).collect());
        }
        Err(uncertain(&asked[0].1, &why))
    }

    /// `placeCheckoutHold`, for one line. An answer about a hold whose time is up is that hold's receipt, and
    /// the next try follows it.
    async fn place(&self, mut one: Pending<'_>) -> Result<Came, Halt> {
        let session = self.who.session;
        loop {
            let attempt = one.attempt(session);
            let mut body = one.asked();
            body["checkoutSessionId"] = session.into();
            let question = Question {
                headers: &[(NAMED, &attempt)],
                body: Some(&body),
                ..Question::default()
            };
            let why = match self.others.hold.ask(&self.asker, question).await {
                Ok(told) if told.status.is_success() => Ok(told.body),
                Ok(told) if is_taken(told.status, &told.body) => return Ok(Came::Taken),
                Ok(told) if !is_unsure(told.status) => return Err(Halt::heard(told)),
                Ok(told) => Err(format!("a hold was answered {}", told.status)),
                Err(failed) => Err(failed.0),
            };
            let hold = match why {
                Ok(hold) => hold,
                Err(why) => {
                    let known = self.known_hold(&attempt).await;
                    match known.ok().flatten() {
                        Some(known) => known,
                        None => return Err(self.uncertain("placement", &attempt, &why)),
                    }
                }
            };
            if is_usable(&hold, at()) {
                return Ok(Came::Held(hold));
            }
            if !one.goes_on(&hold) {
                return Err(Halt::refused(INVALID, UNCERTAIN));
            }
        }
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

/// `checkoutReservationIsUnavailable`
fn is_taken(status: StatusCode, body: &Value) -> bool {
    status == StatusCode::CONFLICT && body["error"]["code"] == TAKEN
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

    /// What each line came to, which are asked for again after which hold, and the failure. Each is asked for by
    /// its place.
    fn came_of(placing: &mut Placing, lines: &[Line], tries: usize, answers: Value) -> Value {
        let asked = lines.iter().enumerate().map(|(at, line)| {
            let one = Pending {
                at,
                line,
                follows: None,
                tries,
            };
            (one, format!("try_{at}"))
        });
        let answers = answers.as_array().unwrap().clone();
        let uncertain = |attempt: &str, _: &str| Halt::refused(INVALID, attempt);
        let heard = placing.hear(asked.collect(), answers, uncertain);
        let came = placing.came.iter().map(|came| match came {
            None => json!(null),
            Some(Came::Taken) => json!("taken"),
            Some(Came::Held(hold)) => hold["holdId"].clone(),
        });
        let came: Vec<Value> = came.collect();
        let unsure: Vec<usize> = placing.unsure.iter().map(|(at, _)| *at).collect();
        let next = match heard {
            Ok(again) => again
                .iter()
                .map(|one| json!([one.at, one.follows]))
                .collect(),
            Err(Halt::Refused { message, .. }) => json!(message),
            Err(Halt::Heard { status, .. }) => json!(status.as_u16()),
            Err(_) => unreachable!(),
        };
        json!([came, next, unsure])
    }

    #[test]
    fn what_is_told_of_several_lines_decides_which_are_asked_for_again() {
        let group: Vec<Value> = ["a", "b", "c"]
            .iter()
            .map(|key| line(key, &format!("inv_{key}"), json!(1)))
            .collect();
        let lines = lines(&preview(&[&group])).unwrap();
        let held = |id: &str| {
            let hold = hold(id, "active", "2999-01-01T00:00:00.000Z");
            json!({ "outcome": "held", "reservation": hold })
        };
        let over = json!({
            "outcome": "held",
            "reservation": hold("hld_over", "active", "2001-01-01T00:00:00.000Z"),
        });
        let refused = |status: u16, code: &str| {
            let body = json!({ "error": { "code": code, "message": "No." } });
            json!({ "outcome": "refused", "status": status, "body": body })
        };
        let unsure = json!({ "outcome": "unconfirmed" });
        let later = json!({ "outcome": "not-tried" });
        let heard = |tries, answers| came_of(&mut Placing::new(3), &lines, tries, answers);

        let all = heard(
            0,
            json!([held("hld_a"), refused(409, TAKEN), held("hld_c")]),
        );
        assert_eq!(all, json!([["hld_a", "taken", "hld_c"], [], []]));
        // Those that come later are asked for again, and so is one whose hold is over, after that hold.
        let some = heard(0, json!([held("hld_a"), over, later]));
        let again = json!([[1, "hld_over"], [2, null]]);
        assert_eq!(some, json!([["hld_a", null, null], again, []]));
        let spent = heard(MOST_TRIES - 1, json!([held("hld_a"), over, later]));
        assert_eq!(spent, json!([["hld_a", null, null], UNCERTAIN, []]));
        // Any other refusal ends it, with what is held.
        let ended = heard(0, json!([held("hld_a"), refused(409, "other"), later]));
        assert_eq!(ended, json!([["hld_a", null, null], 409, []]));
        // No line, or fewer than were asked for, was answered.
        let none = json!([[null, null, null], "try_0", []]);
        assert_eq!(heard(0, json!([later, later, later])), none);
        let few = heard(0, json!([held("hld_a"), held("hld_b")]));
        assert_eq!(few, json!([["hld_a", "hld_b", null], "try_0", [2]]));

        // One that nobody knows of is asked for once more, and only once.
        let mut placing = Placing::new(3);
        let first = came_of(
            &mut placing,
            &lines,
            0,
            json!([held("hld_a"), unsure, later]),
        );
        let again = json!([[1, null], [2, null]]);
        assert_eq!(first, json!([["hld_a", null, null], again, [1]]));
        let then = came_of(
            &mut placing,
            &lines,
            0,
            json!([held("hld_a"), held("hld_b"), unsure]),
        );
        assert_eq!(then, json!([["hld_a", "hld_b", null], "try_2", [1, 2]]));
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
