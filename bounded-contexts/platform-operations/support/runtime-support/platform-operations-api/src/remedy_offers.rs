//! What the policy in force lets this member of support do about the remedy of a case now:
//! `support-requests/domain/remedy-offer.ts`.

use crate::{
    cases,
    list::Row,
    remedy_policy::{
        APPROVE, APPROVE_ELEVATED, Authority, CORRECT, OVERRIDE_RETURN, PROPOSE, Policy, RETRY,
        WAIVE,
    },
    remedy_rules::{FINANCIAL, Operator, decided_by, refund_made},
};
use chase_sets_api_mounts::{Caller, coerce};
use chase_sets_support_request_page_runner::{
    Stop,
    value::{Js, is, list, member, text, truthy},
};
use serde_json::{Value, json};

/// `RemedyActionOffer`: something the case takes now, the key it expects of it, and whether this caller may.
fn action(key: &str, is_allowed: bool) -> Value {
    json!({ "idempotencyKey": key, "allowed": is_allowed })
}

/// `describeSupportRemedyOffer`, of a row with its approval as it is by `now`.
pub fn of_case(row: &Row, policy: &Policy, caller: &Caller, now: i64) -> Result<Value, Stop> {
    let there = |column: &str| row.get(column).filter(|it| truthy(Some(it)));
    let (proposal, remedy) = (there("remedy_approval"), there("remedy"));
    let decided = |name: &str| there("resolution").and_then(|it| it.get(name));
    let gate = row.get("return_refund_gate_status");
    let is_made = refund_made(decided("resolutionType"), gate).is_some();
    let amount = decided("refundAmount").filter(|it| !it.is_null());
    let mut propose = Value::Null;
    if proposal.is_none() && is(row.get("status"), "resolved") && truthy(amount) && !is_made {
        let amount = amount.and_then(Value::as_str).ok_or(Stop::Data)?;
        let authority = Authority::strongest(|permission| caller.may(permission));
        let id = text(row.get("support_request_id"))?;
        propose = action(
            &format!("{id}:platform-remedy-proposal"),
            caller.may(PROPOSE) && policy.allows(authority, amount, amount).is_ok(),
        );
    }
    let (mut approve, mut correct) = (Value::Null, Value::Null);
    if let Some(proposal) = proposal {
        let id = text(member(proposal.get("terms"), "remedyId")?)?;
        if !is_made && is(proposal.get("status"), "approval-pending") {
            let is_allowed = may_approve(proposal, amount, policy, caller, now)?;
            approve = action(&format!("{id}:approval"), is_allowed);
        }
        correct = action(&format!("{id}:correction"), caller.may(CORRECT));
    }
    let effects = remedy.map(|remedy| effects(remedy, caller)).transpose()?;
    Ok(json!({
        "policyVersion": policy.version,
        "choices": {
            "refundTriggers": policy.triggers,
            "eligibleReasonCodes": policy.reasons,
            "returnExceptionReasonCodes": policy.exceptions,
            "escalationReasonCodes": policy.escalations,
            "splitFundingAllowed": policy.may_split,
        },
        "currencyCode": currency(row)?,
        "propose": propose,
        "approve": approve,
        "correct": correct,
        "effects": effects.unwrap_or_default(),
    }))
}

/// `remedyCurrency`
fn currency(row: &Row) -> Result<String, Stop> {
    let lines = row.get("affected_line_items").and_then(Value::as_array);
    let mut lines = lines.into_iter().flatten();
    let first = lines.find(|line| line.is_object() || line.is_array());
    let code = first.and_then(|line| line.get("currencyCode"));
    match code.filter(|code| !code.is_null()) {
        Some(code) => Ok(coerce::string(code).ok_or(Stop::Coercion)?.to_lowercase()),
        None => Ok("usd".into()),
    }
}

/// `approvalOffer`: coverage is reserved still, nobody approves twice or what they proposed themselves where
/// it takes two, whichever account they use, and the amount is within what they may allow.
fn may_approve(
    proposal: &Value,
    decided: Js<'_>,
    policy: &Policy,
    caller: &Caller,
    now: i64,
) -> Result<bool, Stop> {
    let of = |name: &str| proposal.get(name);
    let is_elevated = caller.may(APPROVE_ELEVATED);
    let is_gone = ["pending", "rejected", "expired"]
        .iter()
        .any(|status| is(of("reservationStatus"), status));
    let until = of("reservationExpiresAt").filter(|it| truthy(Some(it)));
    let is_in_time = until.is_none_or(|until| {
        let until = until.as_str().and_then(|until| cases::millis(until).ok());
        until.is_some_and(|until| now < until)
    });
    let operator = Operator {
        account: &caller.account_id,
        user: &caller.user_id,
    };
    let mut approvals = list(of("approvals"))?.iter();
    let has_approved = approvals.any(|one| {
        let (account, user) = (one.get("approvedByAccountId"), one.get("approvedByUserId"));
        decided_by(account, user, operator)
    });
    let is_own = decided_by(of("proposedByAccountId"), of("proposedByUserId"), operator);
    let count = of("requiredApprovalCount").and_then(Value::as_f64);
    let takes_two = count.is_some_and(|count| count > 1.0);
    let amount = member(member(of("terms"), "remedy")?, "amount")?;
    let amount = amount.and_then(Value::as_str).ok_or(Stop::Data)?;
    let eligible = match decided {
        Some(decided) => decided.as_str().ok_or(Stop::Data)?,
        None => amount,
    };
    let authority = match is_elevated {
        true => Authority::ApproveElevated,
        false => Authority::Approve,
    };
    Ok((is_elevated || caller.may(APPROVE))
        && !is_gone
        && is_in_time
        && !has_approved
        && !(takes_two && is_own)
        && policy.allows(authority, amount, eligible).is_ok())
}

/// `effectOffers`: what failed can be tried again or, unless it is about money, be done without.
fn effects(remedy: &Value, caller: &Caller) -> Result<Vec<Value>, Stop> {
    let id = text(remedy.get("remedyId"))?;
    let told = list(remedy.get("effects"))?.iter().map(|effect| {
        let name = text(effect.get("effect"))?;
        let last = list(effect.get("facts"))?.last();
        let last = last.and_then(|fact| fact.get("idempotencyKey"));
        let last = match last.filter(|key| !key.is_null()) {
            Some(key) => text(Some(key))?,
            None => "pending".into(),
        };
        let attempt = format!("{id}:{name}:{last}");
        let is_now = |status: &str| is(effect.get("status"), status);
        let offer = |holds: bool, key: String, permission: &str| match holds {
            true => action(&key, caller.may(permission)),
            false => Value::Null,
        };
        let is_waivable = !FINANCIAL.contains(&&*name);
        Ok(json!({
            "effect": effect.get("effect"),
            "retry": offer(is_now("failed-retryable"), format!("{attempt}:retry"), RETRY),
            "waive": offer(
                is_now("failed-terminal") && is_waivable,
                format!("{attempt}:waive"),
                WAIVE,
            ),
            "release": offer(
                name == "operator-release" && is_now("pending"),
                format!("{id}:operator-release"),
                OVERRIDE_RETURN,
            ),
        }))
    });
    told.collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{cases::millis, remedy_policy::*};

    const NOW: &str = "2026-12-01T10:00:00.000Z";

    fn policy() -> Policy {
        decode(&launch(), "v1".into()).unwrap()
    }

    fn caller(account: &str, permissions: &[&'static str]) -> Caller {
        Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: account.into(),
            permissions: permissions.to_vec(),
        }
    }

    fn told(row: &Value, caller: &Caller) -> Value {
        let row = row.as_object().unwrap();
        of_case(row, &policy(), caller, millis(NOW).unwrap()).unwrap()
    }

    fn decided(kind: &str, amount: &str) -> Value {
        json!({
            "support_request_id": "sup_1",
            "status": "resolved",
            "affected_line_items": [null, { "currencyCode": "EUR" }],
            "resolution": { "resolutionType": kind, "refundAmount": amount },
            "return_refund_gate_status": null,
            "remedy": null,
            "remedy_approval": null,
        })
    }

    #[test]
    fn a_decision_whose_refund_waits_can_be_made_a_remedy() {
        let row = decided("return-for-refund", "100.00");
        let offer = told(&row, &caller("acc_1", &[PROPOSE]));
        assert_eq!(
            offer["propose"],
            json!({ "idempotencyKey": "sup_1:platform-remedy-proposal", "allowed": true })
        );
        assert_eq!(offer["currencyCode"], "eur");
        assert_eq!(offer["policyVersion"], "v1");
        assert_eq!(
            offer["choices"]["escalationReasonCodes"][0],
            "coverage-rejected"
        );
        for empty in ["approve", "correct"] {
            assert_eq!(offer[empty], json!(null));
        }
        assert_eq!(offer["effects"], json!([]));
        // Who may approve but not propose, and an amount above the limit, are told no.
        let offer = told(&row, &caller("acc_1", &[APPROVE]));
        assert_eq!(offer["propose"]["allowed"], false);
        let row = decided("return-for-refund", "1000.01");
        let offer = told(&row, &caller("acc_1", &[PROPOSE]));
        assert_eq!(offer["propose"]["allowed"], false);
        // The money went back with these.
        let row = decided("full-refund", "100.00");
        assert_eq!(
            told(&row, &caller("acc_1", &[PROPOSE]))["propose"],
            json!(null)
        );
        let mut row = decided("return-for-refund", "100.00");
        row["return_refund_gate_status"] = json!("return-refund-released");
        assert_eq!(
            told(&row, &caller("acc_1", &[PROPOSE]))["propose"],
            json!(null)
        );
    }

    #[test]
    fn a_proposal_is_approved_by_somebody_else_while_coverage_is_reserved() {
        let row = |change: Value| {
            let mut row = decided("return-for-refund", "100.00");
            let mut proposal = json!({
                "terms": { "remedyId": "rmd_1", "remedy": { "amount": "100.00" } },
                "status": "approval-pending",
                "reservationStatus": "reserved",
                "reservationExpiresAt": "2026-12-01T10:00:00.001Z",
                "requiredApprovalCount": 2,
                "proposedByAccountId": "acc_1",
                "approvals": [{ "approvedByAccountId": "acc_2" }],
            });
            let fields = proposal.as_object_mut().unwrap();
            fields.extend(change.as_object().unwrap().clone());
            row["remedy_approval"] = proposal;
            row
        };
        let may = |row: &Value, account: &str| {
            let offer = told(row, &caller(account, &[APPROVE]));
            assert_eq!(offer["propose"], json!(null));
            assert_eq!(offer["correct"]["idempotencyKey"], "rmd_1:correction");
            assert_eq!(offer["correct"]["allowed"], false);
            assert_eq!(offer["approve"]["idempotencyKey"], "rmd_1:approval");
            offer["approve"]["allowed"].as_bool().unwrap()
        };
        let whole = row(json!({}));
        assert!(may(&whole, "acc_3"));
        assert!(!may(&whole, "acc_1"));
        assert!(!may(&whole, "acc_2"));
        assert!(may(&row(json!({ "requiredApprovalCount": 1 })), "acc_1"));
        // The caller is `usr_1`: where the person is known, their account says nothing.
        for account in ["acc_3", "acc_9"] {
            let change = json!({ "proposedByUserId": "usr_1", "proposedByAccountId": account });
            assert!(!may(&row(change), "acc_3"), "{account}");
        }
        assert!(may(&row(json!({ "proposedByUserId": "usr_2" })), "acc_1"));
        for (user, account, is_allowed) in [("usr_1", "acc_9", false), ("usr_2", "acc_3", true)] {
            let approval = json!([{ "approvedByAccountId": account, "approvedByUserId": user }]);
            assert_eq!(
                may(&row(json!({ "approvals": approval })), "acc_3"),
                is_allowed
            );
        }
        for change in [
            json!({ "reservationExpiresAt": NOW }),
            json!({ "reservationExpiresAt": "soon" }),
            json!({ "reservationStatus": "pending" }),
        ] {
            assert!(!may(&row(change), "acc_3"));
        }
        assert!(may(&row(json!({ "reservationExpiresAt": null })), "acc_3"));
        let approved = row(json!({ "status": "approved" }));
        assert_eq!(
            told(&approved, &caller("acc_3", &[APPROVE]))["approve"],
            json!(null)
        );
        // One with neither permission is told of it, and that they may not.
        assert_eq!(
            told(&whole, &caller("acc_3", &[]))["approve"]["allowed"],
            false
        );
    }

    #[test]
    fn an_effect_that_failed_can_be_tried_again_or_done_without() {
        let mut row = decided("return-for-refund", "100.00");
        let effect = |name: &str, status: &str, facts: Value| json!({ "effect": name, "status": status, "facts": facts });
        row["remedy"] = json!({
            "remedyId": "rmd_1",
            "effects": [
                effect("return-label-available", "failed-retryable", json!([{ "idempotencyKey": "a" }, { "idempotencyKey": "b" }])),
                effect("carrier-accepted", "failed-terminal", json!([])),
                effect("refund-completion", "failed-terminal", json!([])),
                effect("operator-release", "pending", json!([])),
            ],
        });
        let offer = told(&row, &caller("acc_1", &[RETRY]));
        assert_eq!(
            offer["effects"].to_string(),
            concat!(
                r#"[{"effect":"return-label-available","retry":{"idempotencyKey":"rmd_1:return-label-available:b:retry","allowed":true},"waive":null,"release":null},"#,
                r#"{"effect":"carrier-accepted","retry":null,"waive":{"idempotencyKey":"rmd_1:carrier-accepted:pending:waive","allowed":false},"release":null},"#,
                r#"{"effect":"refund-completion","retry":null,"waive":null,"release":null},"#,
                r#"{"effect":"operator-release","retry":null,"waive":null,"release":{"idempotencyKey":"rmd_1:operator-release","allowed":false}}]"#
            )
        );
    }
}
