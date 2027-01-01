//! A buyer ends a checkout: `cancelCheckout`. The holds on sellers' stock go first, and only then is the
//! session told of as cancelled, so none is left behind that nobody would let go.

use crate::{
    Row,
    cart_state::event,
    others::{Others, heard},
    session_change::{Chooser, INVALID, with_commits},
    session_state::{NOT_FOUND, State, Stop, says},
};
use chase_sets_api_mounts::{Answer, Caller, Failed, coerce};
use chase_sets_event_store::{NewEvent, Stored, Trace, now};
use chase_sets_inventory_api::for_checkout::Holds;
use http::StatusCode;
use serde_json::{Value, json};

const NOT_CANCELLABLE: &str = "checkout_session_not_cancellable";
pub(crate) const TOO_FAR: &str = "This checkout already created orders or started payment, so cancel it from your purchases instead.";
pub(crate) const PAID: &str = "Checkout sessions cannot be cancelled after payment starts.";
pub(crate) const ORDERED: &str = "Checkout sessions cannot be cancelled after orders are created.";
pub(crate) const OFFERED: &str =
    "Checkout sessions cannot be cancelled after purchase intent is placed.";
pub(crate) const UNCERTAIN: &str = "We couldn't hold the stock for this checkout just now. Nothing was ordered. Try again in a moment.";

/// A session that is cancelled now.
pub(crate) struct Ended {
    pub session: Row,
    is_new: bool,
    pub released: Vec<String>,
    pub stored: Vec<Stored>,
}

pub async fn cancel(who: &Chooser<'_>, caller: &Caller, others: &Others) -> Result<Answer, Failed> {
    let trace = who.context.trace.clone();
    match cancelled(who, caller, &others.holds, trace).await {
        Ok(ended) => Ok(Answer::ok(ended.told(who.session))),
        Err(Stop::Failed(failed)) => Err(failed),
        Err(Stop::Refused { code, message }) => Ok(if code == NOT_CANCELLABLE {
            Answer::error(StatusCode::CONFLICT, code, &message)
        } else if message == NOT_FOUND {
            Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND)
        } else {
            Answer::error(StatusCode::BAD_REQUEST, code, &message)
        }),
    }
}

/// `cancelCheckout`. `trace` is the request's, under which the holds are let go.
pub(crate) async fn cancelled(
    who: &Chooser<'_>,
    caller: &Caller,
    holds: &Holds,
    trace: Option<Trace>,
) -> Result<Ended, Stop> {
    let state = {
        let mut db = who.db.session().await.map_err(Failed::from)?;
        who.state(&mut db).await?.0
    };
    let session = state.row()?;
    if says(state.get("cancelledAt")) {
        return Ok(Ended {
            session,
            is_new: false,
            released: Vec::new(),
            stored: Vec::new(),
        });
    }
    if says(state.get("paymentId")) || is_ordered(&state)? || says(state.get("submittedOfferId")) {
        return Err(Stop::refused(NOT_CANCELLABLE, TOO_FAR));
    }
    let mut released = Vec::new();
    for hold in active(&state)? {
        let hold = hold.as_str().ok_or_else(unread)?;
        let answer = holds.release(caller, trace.clone(), who.session, hold);
        let answer = answer.await;
        let answer = answer.map_err(|failed| {
            // The buyer asks again, and finds what became of it.
            tracing::warn!(
                r#type = "checkout.reservation-release-uncertain",
                sessionId = who.session,
                holdId = hold,
                error = %failed.0,
                "checkout.reservation-release-uncertain"
            );
            Stop::refused(INVALID, UNCERTAIN)
        })?;
        let told = heard(answer)?;
        let told = told.get("holdId").filter(|id| !id.is_null());
        let told = told.map(|id| coerce::string(id).ok_or_else(unread));
        released.push(told.transpose()?.unwrap_or_else(|| hold.to_owned()));
    }
    let (session, stored) = who.change(|state| decided(state, &now())).await?;
    Ok(Ended {
        session,
        is_new: true,
        released,
        stored,
    })
}

impl Ended {
    pub(crate) fn status(&self) -> &'static str {
        if self.is_new {
            "cancelled"
        } else {
            "already-cancelled"
        }
    }

    fn told(self, session: &str) -> Value {
        let told = json!({
            "session_id": session,
            "status": self.status(),
            "cancelled_at": self.session.get("cancelled_at"),
            "released_reservation_ids": self.released,
        });
        with_commits(told, &self.stored)
    }
}

/// `CancelCheckoutSession` of `decideCheckoutSession`. One that was cancelled meanwhile stays as it is.
fn decided(state: &State, at: &str) -> Result<Option<NewEvent>, Stop> {
    if says(state.get("cancelledAt")) {
        return Ok(None);
    }
    for (is_so, message) in [
        (says(state.get("paymentId")), PAID),
        (is_ordered(state)?, ORDERED),
        (says(state.get("submittedOfferId")), OFFERED),
    ] {
        if is_so {
            return Err(Stop::refused(INVALID, message));
        }
    }
    let data = json!({
        "sessionId": state.get("sessionId"),
        "cancelledAt": at,
        "releasedReservationIds": active(state)?,
    });
    Ok(Some(event("checkout.session.cancelled", data)))
}

fn is_ordered(state: &State) -> Result<bool, Stop> {
    Ok(!state.list("orderIds")?.is_empty())
}

/// The holds a session still counts on.
fn active(state: &State) -> Result<Vec<Value>, Stop> {
    let holds = state.list("checkoutReservations")?.iter();
    let active = holds.filter(|hold| hold["status"] == "active");
    Ok(active.map(|hold| hold["holdId"].clone()).collect())
}

fn unread() -> Stop {
    Failed("a hold of a checkout session cannot be read".into()).into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_change::tests::session;

    fn held() -> (&'static str, Value) {
        let hold = |id: &str, status: &str| json!({ "holdId": id, "status": status });
        let holds = [
            hold("hld_1", "active"),
            hold("hld_2", "expired"),
            hold("hld_3", "active"),
        ];
        let data = json!({ "reservations": holds, "recordedAt": "T2" });
        ("reservations-recorded", data)
    }

    #[test]
    fn a_session_is_cancelled_with_the_holds_it_still_had() {
        let event = decided(&session("cart", &[held()]), "T9");
        let event = event.unwrap().unwrap();
        assert_eq!(event.kind, "checkout.session.cancelled");
        assert_eq!(
            event.payload.to_string(),
            r#"{"sessionId":"chk_1","cancelledAt":"T9","releasedReservationIds":["hld_1","hld_3"]}"#
        );
        let cancelled =
            json!({ "cancelledAt": "T3", "releasedReservationIds": ["hld_1", "hld_3"] });
        let state = session("cart", &[held(), ("cancelled", cancelled)]);
        assert!(decided(&state, "T9").unwrap().is_none());
        assert_eq!(active(&state).unwrap(), Vec::<Value>::new());
    }

    #[test]
    fn a_session_that_went_on_is_not_cancelled() {
        for (kind, data, message) in [
            ("payment-started", json!({ "paymentId": "pay_1" }), PAID),
            ("orders-created", json!({ "orderIds": ["ord_1"] }), ORDERED),
            ("offer-submitted", json!({ "offerId": "off_1" }), OFFERED),
        ] {
            let told = decided(&session("buy-now", &[(kind, data)]), "T9");
            let told = told.err();
            assert_eq!(told, Some(Stop::refused(INVALID, message)), "{kind}");
        }
    }
}
