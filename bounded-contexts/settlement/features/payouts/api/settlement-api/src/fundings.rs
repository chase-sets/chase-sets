//! What an operator does about a refund of money that was added by card and that waits for a person: the three routes
//! of `wallets/api/route.ts` that hand it to Payments, whose crate does it (`reviewing`).

use crate::{Stop, conflict, page, refused};
use chase_sets_api_mounts::Answer;
use chase_sets_payments_api::reviewing::{Halt, Outcome, Reviewer, Waiting};
use chase_sets_projection_runner::js;
use chase_sets_stripe::Stripe;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

const MOST_IDS: usize = 50;
const LONGEST_ID: usize = 200;

/// What a request to settle refunds that were made outside names.
#[derive(Debug, PartialEq)]
pub struct Named {
    refunds: Vec<String>,
    unrelated: Vec<String>,
}

/// `operatorIds`: distinct ids. None for what is no list of them; a list that is not there has none.
fn ids(body: &Value, name: &str) -> Option<Vec<String>> {
    let Some(given) = body.get(name) else {
        return Some(Vec::new());
    };
    let given = given.as_array().filter(|given| given.len() <= MOST_IDS)?;
    let ids = given.iter().map(|id| {
        let id = js::trim(id.as_str()?);
        (!id.is_empty() && js::length(id) <= LONGEST_ID).then(|| id.to_owned())
    });
    let ids: Vec<String> = ids.collect::<Option<_>>()?;
    let distinct: HashSet<&String> = ids.iter().collect();
    (distinct.len() == ids.len()).then_some(ids)
}

impl Named {
    pub fn read(body: &Value) -> Option<Self> {
        Some(Self {
            refunds: ids(body, "processor_refund_references").filter(|ids| !ids.is_empty())?,
            unrelated: ids(body, "unrelated_adjustment_ids")?,
        })
    }
}

/// The number of a matter: up to six digits.
pub fn index(given: &str) -> Option<usize> {
    let is_one = (1..=6).contains(&given.len()) && given.bytes().all(|byte| byte.is_ascii_digit());
    given.parse().ok().filter(|_| is_one)
}

fn coded(status: StatusCode, code: &str) -> Stop {
    Answer::refused(status, code, None).into()
}

/// `fundingRefundRefusal`
fn halted(halt: Halt) -> Stop {
    let code = match halt {
        Halt::Rule(code) => code,
        Halt::Overtaken => {
            return conflict("Expected stream version does not match current version.");
        }
        Halt::Failed(why) => return chase_sets_api_mounts::Failed(why).into(),
    };
    let status = match code {
        "refund_not_found" | "refund_attention_not_found" => StatusCode::NOT_FOUND,
        "refund_recheck_reason_required" | "refund_attention_acknowledgement_invalid" => {
            StatusCode::BAD_REQUEST
        }
        // Nobody could say what the payment or the balance holds. The same request can be sent again.
        "refund_outside_settlement_list_unavailable" | "refund_outside_settlement_unconfirmed" => {
            StatusCode::SERVICE_UNAVAILABLE
        }
        _ if code.starts_with("refund_") => StatusCode::CONFLICT,
        // Any other rule of Payments' is told as one of Settlement's own.
        _ => return refused(code),
    };
    coded(status, code)
}

fn field(of: &Map<String, Value>, name: &str) -> Value {
    of.get(name).cloned().unwrap_or_default()
}

/// The refund as it stands, with Stripe's other refunds that keep its money held.
fn rechecked(refund: &Map<String, Value>) -> Value {
    let others = refund.get("otherRefunds").and_then(Value::as_object);
    let foreign = others.and_then(|others| others.get("foreignRefunds")?.as_array());
    let foreign = foreign.into_iter().flatten().map(|other| {
        json!({
            "processor_refund_reference": other["processorRefundReference"],
            "amount": other["amount"],
            "currency_code": other["currencyCode"],
            "status": other["status"],
        })
    });
    json!({
        "refund_id": field(refund, "refundId"),
        "status": field(refund, "status"),
        "exception": field(refund, "exception"),
        "processor_refund_reference": field(refund, "processorRefundReference"),
        "foreign_refunds": foreign.collect::<Vec<_>>(),
        "live_refund_total": others.map(|others| field(others, "liveRefundTotal")),
        "recheck": field(refund, "recheck"),
    })
}

fn settled(refund: &Map<String, Value>, is_as_named: bool) -> Answer {
    let settlement = refund.get("outsideSettlement").and_then(Value::as_object);
    let of = |name| settlement.map(|settlement| field(settlement, name));
    let refunds = settlement.and_then(|settlement| settlement.get("refunds")?.as_array());
    let refunds = refunds.into_iter().flatten().map(|taken| {
        json!({
            "processor_refund_reference": taken["processorRefundReference"],
            "amount": taken["amount"],
        })
    });
    let told = json!({
        "refund_id": field(refund, "refundId"),
        "status": field(refund, "status"),
        "outside_refunds": refunds.collect::<Vec<_>>(),
        "by": of("by"),
        "reason": of("reason"),
        "requested_at": of("requestedAt"),
        "settled_at": of("settledAt"),
    });
    if is_as_named {
        return Answer::ok(told);
    }
    let code = "refund_outside_settlement_already_settled";
    let mut answer = Answer::refused(StatusCode::CONFLICT, code, None);
    if let (Value::Object(body), Value::Object(told)) = (&mut answer.body, told) {
        body.extend(told);
    }
    answer
}

fn unsettled(reason: &str, waiting: &[Waiting]) -> Answer {
    let adjustments = waiting.iter().map(|waiting| {
        json!({
            "adjustment_id": waiting.adjustment,
            "ledger_entry_id": waiting.debit.entry,
            "amount": waiting.debit.amount,
            "posted_at": waiting.debit.at,
        })
    });
    let body = json!({
        "error": { "code": format!("outside_refund_{}", reason.replace('-', "_")) },
        "adjustments": adjustments.collect::<Vec<_>>(),
    });
    Answer::new(StatusCode::CONFLICT, body)
}

/// An operator's request about one funding, by its id as it was given.
pub struct Request<'a> {
    pub reviewer: Reviewer<'a>,
    pub funding: &'a str,
    /// Why they ask.
    pub reason: &'a str,
}

impl Request<'_> {
    fn funding(&self) -> Result<&str, Answer> {
        page::id(self.funding, "wfp", "fundingId")
    }

    pub async fn acknowledge(&self, index: usize) -> Result<Answer, Stop> {
        let funding = self.funding()?;
        let matter = self.reviewer.acknowledge(funding, index, self.reason);
        let matter = matter.await.map_err(halted)?;
        Ok(Answer::ok(json!({
            "funding_id": funding,
            "attention_index": index,
            "reason": field(&matter, "reason"),
            "acknowledgement": field(&matter, "acknowledgement"),
        })))
    }

    pub async fn recheck(&self, stripe: &Stripe, refund: &str) -> Result<Answer, Stop> {
        let funding = self.funding()?;
        let refund = page::id(refund, "wfr", "refundId")?;
        let known = self.reviewer.recheck(stripe, funding, refund, self.reason);
        Ok(Answer::ok(rechecked(&known.await.map_err(halted)?)))
    }

    pub async fn settle_outside(
        &self,
        stripe: &Stripe,
        refund: &str,
        named: &Named,
    ) -> Result<Answer, Stop> {
        let of = (self.funding()?, page::id(refund, "wfr", "refundId")?);
        let named = (&*named.refunds, &*named.unrelated);
        let outcome = self.reviewer.settle_outside(stripe, of, named, self.reason);
        Ok(match outcome.await.map_err(halted)? {
            Outcome::Settled {
                refund,
                is_as_named,
            } => settled(&refund, is_as_named),
            Outcome::Refused { reason, waiting } => unsettled(reason, &waiting),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_of_ids_has_each_once_and_none_that_is_empty() {
        let read = |list: Value| ids(&json!({ "ids": list }), "ids");
        assert_eq!(ids(&json!({}), "ids"), Some(Vec::new()));
        assert_eq!(read(json!([" re_1 ", "re_2"])).unwrap(), ["re_1", "re_2"]);
        assert!(read(json!(["x".repeat(LONGEST_ID)])).is_some());
        let many = |count: usize| (0..count).map(|id| id.to_string()).collect::<Vec<_>>();
        assert!(read(json!(many(MOST_IDS))).is_some());
        for list in [
            Value::Null,
            json!("re_1"),
            json!({}),
            json!([1]),
            json!([" "]),
            json!(["re_1", " re_1"]),
            json!(["x".repeat(LONGEST_ID + 1)]),
            json!(many(MOST_IDS + 1)),
        ] {
            assert_eq!(read(list.clone()), None, "{list}");
        }
    }

    #[test]
    fn a_settlement_names_refunds_and_may_name_adjustments() {
        let named = |body: Value| Named::read(&body);
        let refunds = "processor_refund_references";
        let told = named(json!({ refunds: ["re_1"], "unrelated_adjustment_ids": ["wad_1"] }));
        let expected = Named {
            refunds: vec!["re_1".into()],
            unrelated: vec!["wad_1".into()],
        };
        assert_eq!(told, Some(expected));
        assert!(named(json!({ refunds: ["re_1"] })).is_some());
        for body in [
            Value::Null,
            json!([]),
            json!("re_1"),
            json!({}),
            json!({ refunds: [] }),
            json!({ refunds: ["re_1"], "unrelated_adjustment_ids": null }),
        ] {
            assert_eq!(named(body.clone()), None, "{body}");
        }
    }

    #[test]
    fn a_matter_has_up_to_six_digits() {
        assert_eq!(index("0"), Some(0));
        assert_eq!(index("000012"), Some(12));
        for given in ["", "-1", "+1", "1.0", " 1", "1000000", "a", "\u{663}"] {
            assert_eq!(index(given), None, "{given}");
        }
    }

    #[test]
    fn a_rule_of_payments_is_told_by_its_code() {
        let told = |halt| match halted(halt) {
            Stop::Refused(answer) => (answer.status.as_u16(), answer.body),
            Stop::Failed(failed) => (500, json!(failed.0)),
        };
        for (code, status) in [
            ("refund_not_found", 404),
            ("refund_attention_not_found", 404),
            ("refund_recheck_reason_required", 400),
            ("refund_attention_acknowledgement_invalid", 400),
            ("refund_outside_settlement_list_unavailable", 503),
            ("refund_outside_settlement_unconfirmed", 503),
            ("refund_recheck_not_applicable", 409),
            ("refund_outside_settlement_list_differs", 409),
        ] {
            let body = json!({ "error": { "code": code } });
            assert_eq!(told(Halt::Rule(code)), (status, body));
        }
        let body =
            json!({ "error": { "code": "validation_failed", "message": "funding_not_found" } });
        assert_eq!(told(Halt::Rule("funding_not_found")), (400, body));
        assert_eq!(told(Halt::Overtaken).0, 409);
        assert_eq!(told(Halt::Failed("why".into())), (500, json!("why")));
    }

    #[test]
    fn what_came_off_the_balance_is_told_either_way() {
        let refund = json!({
            "refundId": "wfr_1",
            "status": "released",
            "outsideSettlement": {
                "refunds": [{ "processorRefundReference": "re_1", "amount": "5.00" }],
                "by": "usr_1",
                "reason": "Made by hand.",
                "evidenceId": "list_1",
                "requestedAt": "2026-01-01T00:00:00.000Z",
                "settledAt": "2026-01-01T00:00:01.000Z",
            },
        });
        let refund = refund.as_object().unwrap();
        let mut body = json!({
            "refund_id": "wfr_1",
            "status": "released",
            "outside_refunds": [{ "processor_refund_reference": "re_1", "amount": "5.00" }],
            "by": "usr_1",
            "reason": "Made by hand.",
            "requested_at": "2026-01-01T00:00:00.000Z",
            "settled_at": "2026-01-01T00:00:01.000Z",
        });
        assert_eq!(settled(refund, true), Answer::ok(body.clone()));
        let other = settled(refund, false);
        assert_eq!(other.status, StatusCode::CONFLICT);
        body["error"] = json!({ "code": "refund_outside_settlement_already_settled" });
        assert_eq!(other.body, body);
    }

    #[test]
    fn a_refund_without_a_settlement_or_others_is_told_as_it_stands() {
        let refund = json!({ "refundId": "wfr_1", "status": "released" });
        let refund = refund.as_object().unwrap();
        assert_eq!(
            rechecked(refund),
            json!({
                "refund_id": "wfr_1",
                "status": "released",
                "exception": null,
                "processor_refund_reference": null,
                "foreign_refunds": [],
                "live_refund_total": null,
                "recheck": null,
            })
        );
        let told = settled(refund, true).body;
        assert_eq!(told["outside_refunds"], json!([]));
        assert!(told["by"].is_null() && told["settled_at"].is_null());
    }
}
