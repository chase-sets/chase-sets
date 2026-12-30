//! How the disputes of a payment stand: `withReportedDispute` and `paymentDisputeAnswer`.

use crate::fold::Malformed;
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::Value;

const DISPUTED: &str = "payments.payment-disputed";

/// How a dispute ended. One in any other state is still open.
#[derive(Clone, Copy, PartialEq)]
enum Verdict {
    Won,
    Lost,
}

/// A dispute as it was last reported.
struct Dispute<'a> {
    id: String,
    verdict: Option<Verdict>,
    reported_at: &'a Value,
    /// In milliseconds, when it can be read as a time.
    at: Option<i64>,
}

impl<'a> Dispute<'a> {
    fn reported(data: &'a Value) -> Result<Self, Malformed> {
        let id = match &data["providerDisputeId"] {
            Value::Null => {
                let payment = data["paymentId"].as_str().ok_or(Malformed)?;
                format!("{payment}-dispute")
            }
            id => id.as_str().ok_or(Malformed)?.to_owned(),
        };
        let verdict = match &data["disputeLifecycleState"] {
            // An older event has only what the provider calls it.
            Value::Null => match data["disputeMessage"].as_str() {
                Some("won" | "warning_closed") => Some(Verdict::Won),
                Some("lost") => Some(Verdict::Lost),
                _ => None,
            },
            state => match state.as_str() {
                Some("won") => Some(Verdict::Won),
                Some("lost") => Some(Verdict::Lost),
                _ => None,
            },
        };
        let reported_at = &data["disputedAt"];
        let at = match reported_at.as_str().map(time::parse) {
            Some(Parsed::Ms(at)) => Some(at),
            Some(Parsed::Unknown) => return Err(Malformed),
            None | Some(Parsed::NaN) => None,
        };
        Ok(Self {
            id,
            verdict,
            reported_at,
            at,
        })
    }

    /// Reports can arrive out of order. One from before the outcome never opens a dispute again.
    fn is_over_for(&self, reported: &Self) -> bool {
        match (reported.at, self.at) {
            (Some(at), Some(known)) if at == known => {
                self.verdict.is_some() && reported.verdict.is_none()
            }
            (Some(at), Some(known)) => at < known,
            _ => false,
        }
    }
}

/// The last two members of a payment's answer: how it stands, and when the last dispute ended.
/// One that is open goes before one that is lost.
pub fn told<'a>(
    events: impl IntoIterator<Item = (&'a str, &'a Value)>,
) -> Result<[Value; 2], Malformed> {
    let mut disputes: Vec<Dispute> = Vec::new();
    for (_, data) in events.into_iter().filter(|(kind, _)| *kind == DISPUTED) {
        let reported = Dispute::reported(data)?;
        match disputes.iter().position(|known| known.id == reported.id) {
            Some(known) if disputes[known].is_over_for(&reported) => continue,
            Some(known) => _ = disputes.remove(known),
            None => {}
        }
        disputes.push(reported);
    }
    let last = disputes
        .iter()
        .reduce(|last, next| match (next.at, last.at) {
            (Some(at), Some(before)) if at > before => next,
            _ => last,
        });
    let Some(last) = last else {
        return Ok([Value::Null, Value::Null]);
    };
    let has = |verdict| disputes.iter().any(|dispute| dispute.verdict == verdict);
    Ok(match (has(None), has(Some(Verdict::Lost))) {
        (true, _) => ["open".into(), Value::Null],
        (_, true) => ["lost".into(), last.reported_at.clone()],
        _ => ["won".into(), last.reported_at.clone()],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(minute: u32) -> String {
        format!("2026-12-01T10:{minute:02}:00.000Z")
    }

    fn standing(reports: &[(&str, &str, u32)]) -> [Value; 2] {
        let reports = reports.iter().map(|(id, state, minute)| {
            json!({
                "paymentId": "pay_1", "providerDisputeId": id, "disputeLifecycleState": state,
                "disputedAt": at(*minute),
            })
        });
        let reports: Vec<_> = reports.collect();
        told(reports.iter().map(|data| (DISPUTED, data))).unwrap()
    }

    #[test]
    fn an_open_dispute_goes_before_a_lost_one() {
        let ended = |state: &str, minute| [state.into(), at(minute).into()];
        let open = ["open".into(), Value::Null];
        assert_eq!(standing(&[]), [Value::Null, Value::Null]);
        for (reports, right) in [
            (vec![("dp_1", "created", 1)], open.clone()),
            (
                vec![("dp_1", "created", 1), ("dp_1", "won", 2)],
                ended("won", 2),
            ),
            (
                vec![("dp_1", "lost", 1), ("dp_2", "updated", 2)],
                open.clone(),
            ),
            (
                vec![("dp_1", "lost", 1), ("dp_2", "won", 2)],
                ended("lost", 2),
            ),
            // Told out of order, and at the same time.
            (
                vec![("dp_1", "won", 2), ("dp_1", "created", 1)],
                ended("won", 2),
            ),
            (
                vec![("dp_1", "won", 2), ("dp_1", "updated", 2)],
                ended("won", 2),
            ),
            (
                vec![("dp_1", "won", 2), ("dp_1", "lost", 2)],
                ended("lost", 2),
            ),
            // A later report opens it again.
            (vec![("dp_1", "won", 2), ("dp_1", "updated", 3)], open),
        ] {
            assert_eq!(standing(&reports), right, "{reports:?}");
        }
    }

    #[test]
    fn an_older_report_is_judged_by_what_the_provider_calls_it() {
        for (message, right) in [
            (json!("won"), "won"),
            (json!("warning_closed"), "won"),
            (json!("lost"), "lost"),
            (json!("warning_needs_response"), "open"),
            (Value::Null, "open"),
        ] {
            let first = json!({ "paymentId": "pay_1", "disputedAt": at(1) });
            let mut next = json!({ "paymentId": "pay_1", "disputedAt": at(2) });
            next["disputeMessage"] = message;
            let [state, _] = told([(DISPUTED, &first), (DISPUTED, &next)]).unwrap();
            assert_eq!(state, right);
        }
        let nobodys = json!({ "disputedAt": at(1) });
        assert_eq!(told([(DISPUTED, &nobodys)]), Err(Malformed));
    }
}
