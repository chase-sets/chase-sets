//! What a buyer chooses for a checkout session: how it is sent, whether its cards are checked, and whether
//! it should cost little or come in few parcels. The three routes of `route.ts` that ask nobody else, with
//! `applySessionCommandForBuyer` and `decideCheckoutSession`.

use crate::{
    Row,
    cart_state::{event, trimmed},
    session_state::{NOT_FOUND, State, Stop, says},
};
use chase_sets_api_mounts::{Answer, Commits, Failed, coerce};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, StoreError, Stored, append, now,
    read_stream,
};
use http::StatusCode;
use serde_json::{Value, json};

/// The code of what is refused without one of its own.
pub(crate) const INVALID: &str = "validation_failed";
pub(crate) const NO_SUCH_OPTION: &str = "shipping_option_unavailable";
const OVERTAKEN: &str = "concurrency_conflict";
pub(crate) const TOO_LARGE: &str = "cart_too_large";

pub(crate) const NOT_OFFERED: &str = "Choose an available shipping method before continuing.";
pub(crate) const STANDARD_ALONE: &str = "Accepted offers ship with standard shipping.";
pub(crate) const CANCELLED: &str = "Checkout session has been cancelled.";
pub(crate) const SHIPPED_AS_ORDERED: &str = "Shipping cannot change after orders are created.";
pub(crate) const SHIPPED_AS_OFFERED: &str =
    "Shipping cannot change after purchase intent is placed.";
pub(crate) const CHECKED_AS_ORDERED: &str =
    "Authenticity check opt-in cannot change after orders are created.";
pub(crate) const CHECKED_AS_OFFERED: &str =
    "Authenticity check opt-in cannot change after purchase intent is placed.";
pub(crate) const UNCHECKED: &str =
    "Purchase intent checkout does not offer the authenticity check.";
pub(crate) const UNQUOTED: &str = "Authenticity check opt-in requires a current fee quote.";
pub(crate) const OPTIMIZED_AS_ORDERED: &str =
    "Optimization cannot change after orders are created.";
pub(crate) const CHANGED: &str = "Expected stream version does not match current version.";
pub(crate) const TOO_MUCH: &str = "This cart is too large to check out at once. Remove some items, check out, and then buy the rest.";
/// What a text is made of, says JavaScript.
pub(crate) const NO_TEXT: &str = "Cannot convert object to primitive value";

/// The routes, each for one thing to choose.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Way {
    Shipping,
    Authenticity,
    Goal,
}

/// What was chosen.
#[derive(Debug, PartialEq)]
enum Choice {
    Shipping(&'static str),
    /// Whether the cards are checked, and the quote of what that costs.
    Authenticity(bool, Option<String>),
    Goal(&'static str),
}

/// Whose session it is, and who chooses.
#[derive(Clone, Copy)]
pub struct Chooser<'a> {
    pub db: &'a Pool,
    pub commits: &'a Commits,
    pub context: &'a Context,
    pub session: &'a str,
    pub buyer: &'a str,
}

/// `body` is None for one that is no JSON.
pub async fn choose(who: &Chooser<'_>, way: Way, body: Option<Value>) -> Result<Answer, Failed> {
    let body = body.ok_or_else(|| Failed("the body of a request is no JSON".into()))?;
    match who.chosen(way, &body).await {
        Ok(_) => Ok(Answer::ok(
            json!({ "session_id": who.session, "status": way.done() }),
        )),
        Err(Stop::Refused { code, message }) => {
            Ok(Answer::error(StatusCode::BAD_REQUEST, code, &message))
        }
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

fn invalid(message: &'static str) -> Stop {
    refused(INVALID, message)
}

fn refused(code: &'static str, message: &'static str) -> Stop {
    Stop::refused(code, message)
}

impl Chooser<'_> {
    /// What the session is afterwards, and what was stored.
    pub(crate) async fn chosen(&self, way: Way, body: &Value) -> Result<(Row, Vec<Stored>), Stop> {
        let choice = way.asked(body)?;
        let decide = |state: &State| choice.decided(state, &now()).map(Some);
        self.change(decide).await
    }

    /// `loadSessionStateForBuyer`, and where its stream ends.
    pub(crate) async fn state(&self, db: &mut Session) -> Result<(State, i64), Stop> {
        let (state, history) = self.history(db).await?;
        Ok((state, history.last().map_or(0, |event| event.version)))
    }

    /// The same with every event that made it what it is.
    pub(crate) async fn history(&self, db: &mut Session) -> Result<(State, Vec<Stored>), Stop> {
        let history = read_stream(db, &self.stream(), usize::MAX).await;
        let history = history.map_err(Failed::from)?;
        let state = State::of(&history)?;
        if !state.is_of(self.session, self.buyer) {
            return Err(invalid(NOT_FOUND));
        }
        state.retained()?;
        Ok((state, history))
    }

    /// `applySessionCommandForBuyer`: what the session is afterwards, and what was stored if anything
    /// was to be.
    pub(crate) async fn change(
        &self,
        decide: impl FnOnce(&State) -> Result<Option<NewEvent>, Stop>,
    ) -> Result<(Row, Vec<Stored>), Stop> {
        let mut db = self.db.session().await.map_err(Failed::from)?;
        let (mut state, version) = self.state(&mut db).await?;
        let Some(event) = decide(&state)? else {
            return Ok((state.row()?, Vec::new()));
        };
        let appending = Append {
            stream: &self.stream(),
            expected: Expected::Version(version),
            context: self.context,
            events: &[event],
        };
        let stored = append(&mut db, appending).await;
        // Another change came first. It is not tried again, as its buyer may not want both.
        let stored = stored.map_err(unstored)?;
        self.commits.record(crate::NAME, &stored);
        // What is told of a session is made after it was changed, and may be refused.
        for event in &stored {
            let data = event.payload.as_object().cloned().unwrap_or_default();
            state.take(&event.kind, &data)?;
        }
        Ok((state.row()?, stored))
    }

    pub(crate) fn stream(&self) -> String {
        format!("checkout.session-{}", self.session)
    }
}

/// Why nothing of a session was stored.
pub(crate) fn unstored(error: StoreError) -> Stop {
    match error {
        StoreError::Conflict => refused(OVERTAKEN, CHANGED),
        // `refusingTooLargeCart`: what a cart costs to send grows with the cart.
        StoreError::PayloadTooLarge => refused(TOO_LARGE, TOO_MUCH),
        error => Failed::from(error).into(),
    }
}

/// `commitMetadataFromStoredEvents`, which some answers carry besides their headers.
pub(crate) fn with_commits(told: Value, stored: &[Stored]) -> Value {
    let last = stored.iter().map(|event| event.position).max();
    let ids: Vec<&str> = stored.iter().map(|event| event.id.as_str()).collect();
    last.map_or(told.clone(), |last| with_receipt(told, last, &ids))
}

/// The same of events that are known by their ids and the last of their positions.
pub(crate) fn with_receipt(mut told: Value, last: i64, ids: &[&str]) -> Value {
    let last = last.to_string();
    told["commitPosition"] = json!(last);
    told["commitEventIds"] = json!(ids);
    told["commitPositions"] = json!([{
        "sourceContextName": crate::NAME,
        "maxGlobalPosition": last,
        "eventIds": ids,
    }]);
    told
}

impl Way {
    fn done(self) -> &'static str {
        match self {
            Self::Shipping => "shipping-option-selected",
            Self::Authenticity => "authenticity-check-opt-in-selected",
            Self::Goal => "optimization-goal-selected",
        }
    }

    fn asked(self, body: &Value) -> Result<Choice, Stop> {
        if body.is_null() {
            return Err(invalid(match self {
                Self::Shipping => "Cannot read properties of null (reading 'shippingOption')",
                Self::Authenticity => "Cannot read properties of null (reading 'selected')",
                Self::Goal => "Cannot read properties of null (reading 'optimizationGoal')",
            }));
        }
        Ok(match self {
            Self::Shipping => {
                let option = body
                    .get("shippingOption")
                    .filter(|option| !option.is_null());
                let option = option.map(coerce::string);
                let option = option.map(|option| option.ok_or_else(|| invalid(NO_TEXT)));
                let option = option.transpose()?;
                let option = option.as_deref().unwrap_or("standard");
                let known = ["standard", "expedited", "priority"];
                let known = known
                    .into_iter()
                    .find(|known| trimmed(Some(option)).is_some_and(|option| option == *known));
                Choice::Shipping(known.ok_or_else(|| refused(NO_SUCH_OPTION, NOT_OFFERED))?)
            }
            Self::Authenticity => {
                let quote = trimmed(body.get("quoteFingerprint").and_then(Value::as_str));
                let is_chosen = body.get("selected") == Some(&Value::Bool(true));
                Choice::Authenticity(is_chosen, quote.map(str::to_owned))
            }
            Self::Goal => Choice::Goal(match body.get("optimizationGoal") {
                Some(goal) if goal == "fewest-shipments" => "fewest-shipments",
                _ => "lowest-total",
            }),
        })
    }
}

impl Choice {
    /// `decideCheckoutSession`
    fn decided(self, state: &State, at: &str) -> Result<NewEvent, Stop> {
        let is_offer = state
            .get("sourceType")
            .is_some_and(|from| from == "offer-intent");
        let is_ordered = !state.list("orderIds")?.is_empty();
        let is_offered = says(state.get("submittedOfferId"));
        let refusals = match &self {
            Self::Shipping(option) => vec![
                (is_ordered, INVALID, SHIPPED_AS_ORDERED),
                (is_offered, INVALID, SHIPPED_AS_OFFERED),
                (
                    is_offer && *option != "standard",
                    NO_SUCH_OPTION,
                    STANDARD_ALONE,
                ),
            ],
            Self::Authenticity(is_chosen, quote) => vec![
                (is_ordered, INVALID, CHECKED_AS_ORDERED),
                (is_offered, INVALID, CHECKED_AS_OFFERED),
                (is_offer, INVALID, UNCHECKED),
                (*is_chosen && quote.is_none(), INVALID, UNQUOTED),
            ],
            Self::Goal(_) => vec![(is_ordered, INVALID, OPTIMIZED_AS_ORDERED)],
        };
        let is_cancelled = state.get("cancelledAt") != Some(&Value::Null);
        let mut refusals = [(is_cancelled, INVALID, CANCELLED)]
            .into_iter()
            .chain(refusals);
        if let Some((_, code, message)) = refusals.find(|(is_so, ..)| *is_so) {
            return Err(refused(code, message));
        }
        let session = state.get("sessionId");
        Ok(match self {
            Self::Shipping(option) => event(
                "checkout.session.shipping-option-selected",
                json!({ "sessionId": session, "shippingOption": option, "selectedAt": at }),
            ),
            Self::Authenticity(is_chosen, quote) => event(
                "checkout.session.authenticity-check-opt-in-selected",
                json!({
                    "sessionId": session,
                    "selected": is_chosen,
                    "quoteFingerprint": quote.filter(|_| is_chosen),
                    "selectedAt": at,
                }),
            ),
            Self::Goal(goal) => event(
                "checkout.session.optimization-goal-selected",
                json!({ "sessionId": session, "optimizationGoal": goal, "selectedAt": at }),
            ),
        })
    }
}

#[cfg(test)]
pub(crate) mod tests;
