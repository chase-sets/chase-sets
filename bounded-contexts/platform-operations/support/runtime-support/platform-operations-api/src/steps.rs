//! What may become of a support request, as its own events tell: `decideSupportRequest` of
//! `support-requests/domain/domain.ts`, for the steps that work out no amount. The others are in `decisions.rs`.

use crate::saying::{Stop, event};
use chase_sets_api_mounts::{Failed, instant};
use chase_sets_event_store::NewEvent;
use chase_sets_projection_runner::{js, time};
use chase_sets_support_request_page_runner::{
    deadlines::{Case, Halt},
    value::{self, NULL, is, truthy},
};
use serde_json::{Map, Value, json};

pub const OPENED: &str = "support.support-request.opened";
pub const EVIDENCE: &str = "support.support-request.evidence-submitted";
pub const RESPONSE: &str = "support.support-request.response-recorded";
pub const ACCEPTED: &str = "support.support-request.offer-accepted";
pub const DECLINED: &str = "support.support-request.offer-declined";
pub const ESCALATED: &str = "support.support-request.escalated";
pub const CANCELLED: &str = "support.support-request.cancelled";
pub const CLOSED: &str = "support.support-request.closed";
pub const DISPUTED: &str = "support.support-request.return-condition-disputed";
const DELIVERED: &str = "support.support-request.return-delivered";

pub const NOT_OPENED: &str = "Support request must be opened first.";
pub const NO_DECLINE: &str = "Closed support requests cannot decline offers.";
pub const NO_OFFER: &str = "No pending support offer is available.";
pub const NOT_THEIRS: &str = "This support offer is waiting on the other party.";
pub const NO_ESCALATION: &str = "Closed support requests cannot be escalated.";
pub const WHY_ESCALATE: &str = "Support escalation must include a reason.";
pub const NOT_RESOLVED: &str = "Only resolved support requests can be closed.";
pub const REMEDY_OPEN: &str =
    "A support request cannot close until every required remedy effect is complete.";
pub const NO_CANCEL: &str = "Resolved support requests cannot be cancelled.";
pub const WHY_CANCEL: &str = "Support cancellation must include a reason.";
pub const NO_DELIVERY: &str = "This case has no return-for-refund refund awaiting return delivery.";
pub const WHICH_TIME: &str = "Return delivery must record a timestamp.";
pub const NO_INSPECTION: &str = "This case has no return awaiting inspection to dispute.";
pub const WHY_DISPUTE: &str = "Return condition dispute must include a reason.";
pub const USUAL_DECLINE: &str = "Offer declined by the counterparty.";

pub const READY: &str = "ready-for-support";
/// `returnFlowPolicy.returnRefundInspectionWindowHours`, in milliseconds.
const INSPECTION: i64 = 120 * 60 * 60 * 1000;

/// What a decision leaves: an event, or none where the step was done already.
pub type Decided = Result<Option<NewEvent>, Stop>;

/// An account, and what it is to the case.
#[derive(Clone, Copy, Debug)]
pub struct By<'a> {
    pub account: &'a str,
    pub role: &'static str,
}

pub fn check(holds: bool, message: &'static str) -> Result<(), Stop> {
    if holds {
        Ok(())
    } else {
        Err(Stop::Refused(message))
    }
}

/// `normalizeRequiredText`
pub fn worded<'a>(text: &'a str, message: &'static str) -> Result<&'a str, Stop> {
    let text = js::trim(text);
    check(!text.is_empty(), message)?;
    Ok(text)
}

/// One more event of a case, as `evolveSupportRequest` takes it.
pub fn follow<'a>(case: &mut Case<'a>, kind: &str, payload: &'a Value) -> Result<(), Failed> {
    let followed = case.evolve(kind, payload);
    followed.map_err(|halt| match halt {
        Halt::Refused => Failed("a stored event is not one of a support request".into()),
        Halt::Stop(stop) => Failed(format!("a support request cannot be read: {stop:?}")),
    })
}

/// Whether the case was opened, which its first event does.
pub fn is_opened(case: &Case<'_>) -> bool {
    case.id != Some(NULL)
}

pub fn opened(case: &Case<'_>) -> Result<(), Stop> {
    check(is_opened(case), NOT_OPENED)
}

/// An event that names the case, and its order where it always does.
fn told(kind: &'static str, case: &Case<'_>, with_order: bool, own: Value) -> NewEvent {
    let mut members = vec![("supportRequestId", case.id)];
    if with_order {
        members.push(("orderId", case.order));
    }
    let own = own.as_object().into_iter().flatten();
    members.extend(own.map(|(name, value)| (name.as_str(), Some(value))));
    event(kind, value::object(&members))
}

/// `EscalateSupportRequest`. Nobody in particular does it where a deadline passed.
pub fn escalate(case: &Case<'_>, reason: &str, by: Option<By<'_>>, now: &str) -> Decided {
    opened(case)?;
    check(!is_over(case), NO_ESCALATION)?;
    if case.status == READY {
        return Ok(None);
    }
    let own = json!({
        "escalatedAt": now,
        "reason": worded(reason, WHY_ESCALATE)?,
        "escalatedByAccountId": by.map(|by| by.account),
        "escalatedByRole": by.map(|by| by.role),
    });
    Ok(Some(told(ESCALATED, case, false, own)))
}

/// `CancelSupportRequest`
pub fn cancel(case: &Case<'_>, reason: &str, now: &str) -> Decided {
    opened(case)?;
    if case.status == "cancelled" {
        return Ok(None);
    }
    check(!["resolved", "closed"].contains(&case.status), NO_CANCEL)?;
    let own = json!({ "cancelledAt": now, "reason": worded(reason, WHY_CANCEL)? });
    Ok(Some(told(CANCELLED, case, true, own)))
}

/// `CloseSupportRequest`
pub fn close(case: &Case<'_>, now: &str) -> Decided {
    opened(case)?;
    if case.status == "closed" {
        return Ok(None);
    }
    check(case.status == "resolved", NOT_RESOLVED)?;
    let is_done = case.remedy.is_none_or(|(_, completed)| completed);
    check(is_done, REMEDY_OPEN)?;
    let own = json!({ "closedAt": now });
    Ok(Some(told(CLOSED, case, true, own)))
}

/// Whether nothing more can be said or offered.
pub fn is_over(case: &Case<'_>) -> bool {
    ["resolved", "closed", "cancelled"].contains(&case.status)
}

/// The offer that waits for this party, as it is once they said yes or no to it.
pub fn decided(
    case: &Case<'_>,
    offer: &str,
    status: &str,
    summary: &str,
    by: By<'_>,
    now: &str,
) -> Result<Map<String, Value>, Stop> {
    let waiting = case.offer.and_then(Value::as_object);
    let waiting = waiting.ok_or(Stop::Refused(NO_OFFER))?;
    let is_it = is(waiting.get("offerId"), js::trim(offer)) && is(waiting.get("status"), "pending");
    check(is_it, NO_OFFER)?;
    check(is(waiting.get("pendingWithRole"), by.role), NOT_THEIRS)?;
    let mut decided = waiting.clone();
    for (name, value) in [
        ("status", json!(status)),
        ("decidedByAccountId", json!(by.account)),
        ("decidedByRole", json!(by.role)),
        ("decidedAt", json!(now)),
        ("decisionSummary", json!(summary)),
    ] {
        decided.insert(name.into(), value);
    }
    Ok(decided)
}

/// `DeclineSupportOffer`
pub fn decline(
    case: &Case<'_>,
    offer: &str,
    summary: Option<&str>,
    by: By<'_>,
    now: &str,
) -> Decided {
    opened(case)?;
    check(!is_over(case), NO_DECLINE)?;
    let summary = summary.map(js::trim).filter(|text| !text.is_empty());
    let summary = summary.unwrap_or(USUAL_DECLINE);
    let declined = decided(case, offer, "declined", summary, by, now)?;
    let own = json!({ "offer": declined, "status": READY });
    Ok(Some(told(DECLINED, case, false, own)))
}

/// `DisputeReturnCondition`
pub fn dispute(case: &Case<'_>, reason: &str, by: By<'_>, now: &str) -> Decided {
    opened(case)?;
    check(case.gate == "awaiting-return-inspection", NO_INSPECTION)?;
    let own = json!({
        "disputedAt": now,
        "reason": worded(reason, WHY_DISPUTE)?,
        "disputedByAccountId": by.account,
    });
    Ok(Some(told(DISPUTED, case, true, own)))
}

/// `RecordReturnDelivery`, by somebody who knows of it.
pub fn deliver(case: &Case<'_>, at: &str, by: By<'_>) -> Decided {
    opened(case)?;
    check(case.gate == "awaiting-return-delivery", NO_DELIVERY)?;
    check(instant::is_iso(at), WHICH_TIME)?;
    let due = millis(at).and_then(|at| time::iso(at + INSPECTION));
    let due = due.ok_or_else(|| Failed("a delivery is too late to be written down".into()))?;
    let own = json!({
        "deliveredAt": at,
        "returnRefundReleaseDueAt": due,
        "recordedByAccountId": by.account,
        "recordedByRole": by.role,
    });
    Ok(Some(told(DELIVERED, case, true, own)))
}

/// `Date.parse` of what `instant::is_iso` lets through, on a host whose own time is UTC. `time::parse` asks
/// for the seconds, which a request may leave out.
fn millis(text: &str) -> Option<i64> {
    let number = |from: usize, to: usize| text.get(from..to)?.parse::<i64>().ok();
    let days = time::days_from_civil(number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let day = days * 24 * 60 * 60 * 1000;
    let Some(rest) = text.get(16..) else {
        return Some(day);
    };
    let mut at = day + (number(11, 13)? * 60 + number(14, 16)?) * 60 * 1000;
    let zone = rest.find(['+', '-', 'Z', 'z']).unwrap_or(rest.len());
    let (seconds, zone) = rest.split_at(zone);
    if let Some(seconds) = seconds.strip_prefix(':') {
        let (whole, part) = seconds.split_once('.').unwrap_or((seconds, ""));
        let part: String = part.chars().chain("000".chars()).take(3).collect();
        at += whole.parse::<i64>().ok()? * 1000 + part.parse::<i64>().ok()?;
    }
    if let Some(ahead) = zone.strip_prefix(['+', '-']) {
        let ahead = ahead.replace(':', "");
        let minutes =
            ahead.get(..2)?.parse::<i64>().ok()? * 60 + ahead.get(2..)?.parse::<i64>().ok()?;
        let minutes = minutes * 60 * 1000;
        at += if zone.starts_with('+') {
            -minutes
        } else {
            minutes
        };
    }
    Some(at)
}

/// Whether an event says which attempt of a party it belongs to.
pub fn attempt(metadata: &Value) -> Option<&Value> {
    let attempt = metadata.get("participantAttempt");
    attempt.filter(|attempt| truthy(Some(attempt)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-30T10:00:00.000Z";
    const BUYER: By<'_> = By {
        account: "acc_buyer",
        role: "buyer",
    };
    const SELLER: By<'_> = By {
        account: "acc_seller",
        role: "seller",
    };

    fn first() -> (&'static str, Value) {
        let payload = json!({
            "supportRequestId": "sup_1",
            "orderId": "ord_1",
            "orderTotalAmount": "10.00",
            "buyerAccountId": "acc_buyer",
            "sellerAccountId": "acc_seller",
            "openedByAccountId": "acc_buyer",
            "flowType": "product-damaged",
            "status": "waiting-on-seller",
            "checklist": [],
        });
        (OPENED, payload)
    }

    fn offered() -> (&'static str, Value) {
        let offer = json!({
            "offerId": "sof_1",
            "status": "pending",
            "pendingWithRole": "buyer",
            "refundAmount": "5.00",
            "decidedAt": null,
        });
        let payload = json!({ "status": "waiting-on-buyer", "offer": offer, "response": {} });
        (RESPONSE, payload)
    }

    fn resolved(kind: &str) -> (&'static str, Value) {
        let resolution = json!({ "resolutionType": kind, "resolvedAt": NOW });
        let payload = json!({ "flowType": "product-damaged", "resolution": resolution });
        ("support.support-request.resolved", payload)
    }

    fn after<R>(history: &[(&str, Value)], look: impl FnOnce(&Case<'_>) -> R) -> R {
        let mut case = Case::new();
        for (kind, payload) in history {
            follow(&mut case, kind, payload).unwrap();
        }
        look(&case)
    }

    fn made(decided: Decided) -> (&'static str, Value) {
        let event = decided.unwrap().unwrap();
        (event.kind, event.payload)
    }

    #[test]
    fn nothing_becomes_of_a_case_nobody_opened() {
        after(&[], |case| {
            for decided in [
                escalate(case, "", None, NOW),
                cancel(case, "", NOW),
                close(case, NOW),
                decline(case, "", None, BUYER, NOW),
                dispute(case, "", SELLER, NOW),
                deliver(case, "", SELLER),
            ] {
                assert_eq!(decided, Err(Stop::Refused(NOT_OPENED)));
            }
        });
    }

    #[test]
    fn a_case_is_taken_to_support_once() {
        let history = [first()];
        let (kind, payload) = made(after(&history, |case| {
            escalate(case, " Why \u{feff}", Some(BUYER), NOW)
        }));
        let wanted = json!({
            "supportRequestId": "sup_1",
            "escalatedAt": NOW,
            "reason": "Why",
            "escalatedByAccountId": "acc_buyer",
            "escalatedByRole": "buyer",
        });
        assert_eq!((kind, &payload), (ESCALATED, &wanted));
        let (_, nobody) = made(after(&history, |case| escalate(case, "Late.", None, NOW)));
        assert_eq!(nobody["escalatedByAccountId"], Value::Null);
        assert_eq!(nobody["escalatedByRole"], Value::Null);
        let blank = after(&history, |case| escalate(case, " \n", None, NOW));
        assert_eq!(blank, Err(Stop::Refused(WHY_ESCALATE)));
        // Where support has it already no reason is asked for.
        let history = [first(), (kind, payload)];
        assert_eq!(
            after(&history, |case| escalate(case, "", None, NOW)),
            Ok(None)
        );
    }

    #[test]
    fn a_case_that_is_over_stays_so() {
        let cancelled = (CANCELLED, json!({ "reason": "a", "cancelledAt": NOW }));
        let closed = (CLOSED, json!({ "closedAt": NOW }));
        for (last, cancels, closes) in [
            (resolved("no-action"), Err(Stop::Refused(NO_CANCEL)), true),
            (closed, Err(Stop::Refused(NO_CANCEL)), false),
            (cancelled, Ok(None), false),
        ] {
            let kind = last.0;
            let history = [first(), offered(), last];
            after(&history, |case| {
                let refused = |message| Err(Stop::Refused(message));
                assert_eq!(escalate(case, "a", None, NOW), refused(NO_ESCALATION));
                let declined = decline(case, "sof_1", None, BUYER, NOW);
                assert_eq!(declined, refused(NO_DECLINE));
                assert_eq!(cancel(case, "a", NOW), cancels);
                match kind {
                    CLOSED => assert_eq!(close(case, NOW), Ok(None)),
                    CANCELLED => assert_eq!(close(case, NOW), refused(NOT_RESOLVED)),
                    _ => assert_eq!(made(close(case, NOW)).0, CLOSED),
                }
                assert_eq!(closes, kind != CLOSED && kind != CANCELLED);
            });
        }
        let (kind, payload) = made(after(&[first()], |case| cancel(case, " a ", NOW)));
        let wanted = json!({
            "supportRequestId": "sup_1",
            "orderId": "ord_1",
            "cancelledAt": NOW,
            "reason": "a",
        });
        assert_eq!((kind, payload), (CANCELLED, wanted));
        let blank = after(&[first()], |case| cancel(case, "", NOW));
        assert_eq!(blank, Err(Stop::Refused(WHY_CANCEL)));
    }

    #[test]
    fn a_case_waits_for_its_remedy() {
        let history = [first(), resolved("full-refund")];
        after(&history, |case| {
            let mut case = case.clone();
            case.remedy = Some((None, false));
            assert_eq!(close(&case, NOW), Err(Stop::Refused(REMEDY_OPEN)));
            case.remedy = Some((None, true));
            assert_eq!(made(close(&case, NOW)).0, CLOSED);
        });
    }

    #[test]
    fn an_offer_is_declined_by_whom_it_was_made_to() {
        let history = [first(), offered()];
        let (kind, payload) = made(after(&history, |case| {
            decline(case, "sof_1", None, BUYER, NOW)
        }));
        let offer = json!({
            "offerId": "sof_1",
            "status": "declined",
            "pendingWithRole": "buyer",
            "refundAmount": "5.00",
            "decidedAt": NOW,
            "decidedByAccountId": "acc_buyer",
            "decidedByRole": "buyer",
            "decisionSummary": USUAL_DECLINE,
        });
        let wanted = json!({ "supportRequestId": "sup_1", "offer": offer, "status": READY });
        assert_eq!((kind, &payload), (DECLINED, &wanted));
        after(&history, |case| {
            let (_, told) = made(decline(case, "sof_1", Some(" No. "), BUYER, NOW));
            assert_eq!(told["offer"]["decisionSummary"], "No.");
            for (offer, by, message) in [
                ("sof_2", BUYER, NO_OFFER),
                ("sof_1", SELLER, NOT_THEIRS),
                ("sof_2", SELLER, NO_OFFER),
            ] {
                let refused = decline(case, offer, None, by, NOW);
                assert_eq!(refused, Err(Stop::Refused(message)));
            }
        });
        for last in [(DECLINED, payload.clone()), (ACCEPTED, payload)] {
            let history = [first(), offered(), last];
            let again = after(&history, |case| decline(case, "sof_1", None, BUYER, NOW));
            assert_eq!(again, Err(Stop::Refused(NO_OFFER)));
        }
    }

    #[test]
    fn a_return_arrives_and_is_disputed() {
        let back = [first(), resolved("return-for-refund")];
        let (kind, payload) = made(after(&back, |case| {
            assert_eq!(
                dispute(case, "a", SELLER, NOW),
                Err(Stop::Refused(NO_INSPECTION))
            );
            for text in ["", "yesterday", "2026-02-30", "2026-12-30T25:00"] {
                assert_eq!(deliver(case, text, SELLER), Err(Stop::Refused(WHICH_TIME)));
            }
            deliver(case, "2026-12-30 10:00", SELLER)
        }));
        let wanted = json!({
            "supportRequestId": "sup_1",
            "orderId": "ord_1",
            "deliveredAt": "2026-12-30 10:00",
            "returnRefundReleaseDueAt": "2027-01-04T10:00:00.000Z",
            "recordedByAccountId": "acc_seller",
            "recordedByRole": "seller",
        });
        assert_eq!((kind, &payload), (DELIVERED, &wanted));
        let [opened, over] = back;
        let history = [opened, over, (kind, payload)];
        after(&history, |case| {
            let again = deliver(case, NOW, SELLER);
            assert_eq!(again, Err(Stop::Refused(NO_DELIVERY)));
            let blank = dispute(case, " ", SELLER, NOW);
            assert_eq!(blank, Err(Stop::Refused(WHY_DISPUTE)));
            let wanted = json!({
                "supportRequestId": "sup_1",
                "orderId": "ord_1",
                "disputedAt": NOW,
                "reason": "Bent.",
                "disputedByAccountId": "acc_seller",
            });
            let told = made(dispute(case, "Bent.", SELLER, NOW));
            assert_eq!(told, (DISPUTED, wanted));
        });
    }

    /// The expected values are `toISOString` of Node 24, in UTC.
    #[test]
    fn a_time_is_read_as_node_reads_it() {
        for (text, wanted) in [
            ("2024-02-29", "2024-02-29T00:00:00.000Z"),
            ("2026-12-01T24:00", "2026-12-02T00:00:00.000Z"),
            ("2026-12-01 10:00", "2026-12-01T10:00:00.000Z"),
            ("2026-12-01t10:00z", "2026-12-01T10:00:00.000Z"),
            ("2026-12-01T10:00:07.5", "2026-12-01T10:00:07.500Z"),
            ("2026-12-01T10:00:00.123456789Z", "2026-12-01T10:00:00.123Z"),
            ("2026-12-01T10:00:00+05:30", "2026-12-01T04:30:00.000Z"),
            ("2026-12-01 10:00-0530", "2026-12-01T15:30:00.000Z"),
        ] {
            assert!(instant::is_iso(text), "{text}");
            let told = millis(text).and_then(time::iso);
            assert_eq!(told.as_deref(), Some(wanted), "{text}");
        }
    }
}
