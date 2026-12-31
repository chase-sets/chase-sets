//! What is done to an account without a key: `accounts/api/route.ts`, `accounts/api/account-enforcement.ts`
//! and `decideAccount`.

use crate::{
    commands::{Commands, Ended, refused, text, text_or},
    names,
    owners::{Account, event},
    reports::is_account,
    wallet,
};
use chase_sets_api_mounts::{Answer, coerce};
use chase_sets_event_store::{Pool, create_id};
use chase_sets_projection_runner::js;
use chase_sets_reported_content_facts::support_request_id;
use http::StatusCode;
use serde_json::{Value, json};

const CREATED: &str = "identity.account.created";
const SUSPENDED: &str = "identity.account.suspended";
const REACTIVATED: &str = "identity.account.reactivated";
const CLOSED: &str = "identity.account.closed";
const ASSIGNED: &str = "identity.account.badge-assigned";
const REMOVED: &str = "identity.account.badge-removed";

/// `AccountType`
pub const SORTS: [&str; 3] = ["personal", "business", "enterprise"];
const FOUNDING: &str = "founding-account";
const TRUSTED: &str = "trusted-seller";

/// `accountEnforcementReasonCodes`
pub const REASONS: [&str; 6] = [
    "policy-violation",
    "fulfillment-failure",
    "payment-risk",
    "identity-verification",
    "seller-requested",
    USUAL,
];
/// `accountEnforcementReversalReasonCodes`
pub const REVERSAL_REASONS: [&str; 4] =
    ["appeal-upheld", "issue-resolved", "operator-error", USUAL];
/// The reason of a request that gives none.
const USUAL: &str = "operator-other";

pub const UNMADE: &str = "Account must be created first.";
pub const UNSUPPORTED: &str = "Account badge is not supported.";
/// What an agent is told who asks for the badge a review of payouts once was.
pub const A_HOLD: &str = "Manual payout review is now a Settlement payout review hold.";
const REVIEW: &str = "manual-payout-review";
pub const NOT_AN_ID: &str =
    "Expected an 'acc_' id followed by 1 to 128 letters, digits, underscores and hyphens.";

/// `POST /accounts`
pub async fn create(commands: &Commands<'_>, body: &Value) -> Result<Answer, Ended> {
    let given = body["accountId"].as_str().unwrap_or_default();
    let id = crate::id(given, "acc", "accountId")?;
    if !is_account(id) {
        return Err(refused(NOT_AN_ID));
    }
    let created = commands.carry_out(id, |account: &Account| {
        if account.status.is_some() {
            return Err(refused("Account has already been created."));
        }
        // The legal name is shown where no other is given.
        let is_named = !body["displayName"].is_null();
        let shown = js::trim(text(body, if is_named { "displayName" } else { "name" })?);
        if let Some(why) = names::refusal(shown) {
            return Err(Answer::refused(StatusCode::BAD_REQUEST, why, None).into());
        }
        let name = js::trim(text(body, "name")?);
        let sort = body["accountType"].as_str();
        let sort = sort.filter(|sort| SORTS.contains(sort));
        let sort = sort.ok_or_else(|| refused("accountType is not a known one."))?;
        let created = json!({
            "accountId": id,
            "name": name,
            "accountType": sort,
            "displayName": shown,
        });
        Ok(Some(event(CREATED, created)))
    });
    Ok(Answer::new(StatusCode::CREATED, created.await?.told(id)))
}

/// `PUT /accounts/:id` without a key. Names there are already are stored once more.
pub async fn rename(commands: &Commands<'_>, id: &str, body: &Value) -> Result<Answer, Ended> {
    let done = commands.carry_out(id, |account: &Account| {
        let status = account.status.ok_or_else(|| refused(UNMADE))?;
        if status == "closed" {
            return Err(refused("Closed accounts cannot be updated."));
        }
        let name = js::trim(text(body, "name")?);
        // The legal name is shown where no other is given.
        let shown = js::trim(text_or(body, "displayName", name)?);
        Ok(Some(account.named(name, shown)?))
    });
    Ok(Answer::ok(done.await?.told(id)))
}

/// `POST /accounts/:id/suspend`
pub async fn suspend(commands: &Commands<'_>, id: &str, body: &[u8]) -> Result<Answer, Ended> {
    let why = "Only active accounts can be suspended.";
    let given = enforcement(body, &REASONS)?;
    enforce(commands, id, given, SUSPENDED, |status| {
        (status != "active").then_some(why)
    })
    .await
}

/// `POST /accounts/:id/reactivate`
pub async fn reactivate(commands: &Commands<'_>, id: &str, body: &[u8]) -> Result<Answer, Ended> {
    let why = "Only suspended accounts can be reactivated.";
    let given = enforcement(body, &REVERSAL_REASONS)?;
    enforce(commands, id, given, REACTIVATED, |status| {
        (status != "suspended").then_some(why)
    })
    .await
}

/// `POST /accounts/:id/close`. Nobody can sign in to a closed account, so its people could not withdraw what is
/// left in its wallet. Only an operator with a reason of enforcement closes one that holds or owes money.
pub async fn close(
    commands: &Commands<'_>,
    settlement: &Pool,
    id: &str,
    is_operator: bool,
    body: &[u8],
) -> Result<Answer, Ended> {
    let given = enforcement(body, &REASONS)?;
    if !(is_operator && wallet::WITH_MONEY.contains(&given.0))
        && let Some(refused) = wallet::refusal(settlement, id, is_operator).await
    {
        return Err(refused.into());
    }
    let why = "Account has already been closed.";
    enforce(commands, id, given, CLOSED, |status| {
        (status == "closed").then_some(why)
    })
    .await
}

async fn enforce(
    commands: &Commands<'_>,
    id: &str,
    (reason, reference): (&str, Value),
    kind: &'static str,
    refusal: impl FnOnce(&str) -> Option<&'static str>,
) -> Result<Answer, Ended> {
    let done = commands.carry_out(id, |account: &Account| {
        let status = account.status.ok_or_else(|| refused(UNMADE))?;
        if let Some(why) = refusal(status) {
            return Err(refused(why));
        }
        let enforcement = json!({
            "version": 1,
            "enforcementActionId": create_id("enf"),
            "reason": reason,
            "reference": reference,
        });
        Ok(Some(event(kind, json!({ "enforcement": enforcement }))))
    });
    Ok(Answer::ok(done.await?.told(id)))
}

/// `readAccountEnforcementRequest`: the reason, and the support request it is about.
fn enforcement(body: &[u8], reasons: &[&'static str]) -> Result<(&'static str, Value), Ended> {
    const NONE: (&str, Value) = (USUAL, Value::Null);
    if body.is_empty() {
        return Ok(NONE);
    }
    let body = coerce::parse(body);
    let fields = body.as_ref().and_then(Value::as_object);
    let fields =
        fields.ok_or_else(|| refused("Account enforcement request must be a JSON object."))?;
    if fields.is_empty() {
        return Ok(NONE);
    }
    let (reason, reference) = match (fields.get("reason"), fields.get("reference")) {
        (Some(reason), Some(reference)) if fields.len() == 2 => (reason, reference),
        _ => {
            let why = "Account enforcement request must contain exactly reason and reference.";
            return Err(refused(why));
        }
    };
    let reason = reasons.iter().find(|known| *reason == **known);
    let reason =
        reason.ok_or_else(|| refused("Account enforcement reason is invalid for this action."))?;
    Ok((reason, referred(reference)?))
}

/// `readAccountEnforcementReference`
fn referred(reference: &Value) -> Result<Value, Ended> {
    if reference.is_null() {
        return Ok(Value::Null);
    }
    let is_one = reference.as_object().is_some_and(|it| it.len() == 2)
        && reference["kind"] == "support-request";
    let request = reference["supportRequestId"].as_str().filter(|_| is_one);
    let request = request.ok_or_else(|| refused("Account enforcement reference is invalid."))?;
    if !request.starts_with("sup_") {
        return Err(refused("Expected 'sup_' id prefix."));
    }
    if !support_request_id(request) {
        return Err(refused("Expected a canonical 'sup_' ULID."));
    }
    Ok(json!({ "kind": "support-request", "supportRequestId": request }))
}

/// `POST /accounts/:id/badges`. Whoever asks is staff.
pub async fn assign(commands: &Commands<'_>, id: &str, body: &Value) -> Result<Answer, Ended> {
    give(commands, id, badge(body["badgeKey"].as_str())?).await
}

/// `AssignAccountBadge`, of one of `accountBadgeKeys`.
pub async fn give(commands: &Commands<'_>, id: &str, badge: &str) -> Result<Answer, Ended> {
    let done = commands.carry_out(id, |account: &Account| {
        let status = account.status.ok_or_else(|| refused(UNMADE))?;
        if status == "closed" {
            return Err(refused("Closed accounts cannot receive badges."));
        }
        if badge == REVIEW {
            return Err(refused(A_HOLD));
        }
        if badge == FOUNDING {
            // Only a claim gives one, with its number.
            let why = "Founding Account badges require a positive founder number.";
            return Err(refused(why));
        }
        let assigned = || event(ASSIGNED, json!({ "badgeKey": badge }));
        Ok((!account.badges.contains(badge)).then(assigned))
    });
    worn(id, done.await?)
}

/// `DELETE /accounts/:id/badges/:badgeKey`
pub async fn remove(commands: &Commands<'_>, id: &str, key: &str) -> Result<Answer, Ended> {
    take(commands, id, badge(Some(key))?).await
}

/// `RemoveAccountBadge`, of one of `accountBadgeKeys`.
pub async fn take(commands: &Commands<'_>, id: &str, badge: &str) -> Result<Answer, Ended> {
    let done = commands.carry_out(id, |account: &Account| {
        account.status.ok_or_else(|| refused(UNMADE))?;
        if badge == REVIEW {
            return Err(refused(A_HOLD));
        }
        if badge == FOUNDING {
            return Err(refused("Founding Account badges are permanent."));
        }
        let removed = || event(REMOVED, json!({ "badgeKey": badge }));
        Ok(account.badges.contains(badge).then(removed))
    });
    worn(id, done.await?)
}

/// One that can be asked for here. A payout review is a hold of Settlement's now.
fn badge(given: Option<&str>) -> Result<&'static str, Ended> {
    let mut known = [FOUNDING, TRUSTED].into_iter();
    let badge = known.find(|badge| given == Some(badge));
    badge.ok_or_else(|| refused(UNSUPPORTED))
}

fn worn(id: &str, done: crate::commands::Done) -> Result<Answer, Ended> {
    let mut told = done.told(id);
    if let crate::owners::Owner::Account(account) = &done.owner {
        told["badges"] = account.badges.iter().cloned().collect();
    }
    Ok(Answer::ok(told))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(body: &str, reasons: &[&'static str]) -> Result<(&'static str, Value), String> {
        enforcement(body.as_bytes(), reasons).map_err(|ended| {
            let answer = ended.answer().unwrap();
            assert_eq!(answer.status, StatusCode::BAD_REQUEST);
            answer.body.to_string()
        })
    }

    #[test]
    fn a_reason_is_one_for_what_is_done() {
        for reasons in [&REASONS[..], &REVERSAL_REASONS] {
            for body in ["", "{}"] {
                assert_eq!(told(body, reasons), Ok((USUAL, Value::Null)));
            }
            for reason in reasons {
                let body = json!({ "reference": null, "reason": reason });
                assert_eq!(told(&body.to_string(), reasons), Ok((*reason, Value::Null)));
            }
        }
        for (body, why) in [
            (" ", "must be a JSON object"),
            ("[]", "must be a JSON object"),
            (r#"{"reason":"operator-other"}"#, "exactly reason and"),
            (
                r#"{"reason":"operator-other","note":null}"#,
                "exactly reason and",
            ),
            (
                r#"{"reason":"appeal-upheld","reference":null}"#,
                "reason is invalid",
            ),
            (r#"{"reason":1,"reference":null}"#, "reason is invalid"),
        ] {
            let refused = told(body, &REASONS).unwrap_err();
            assert!(refused.contains(why), "{body} {refused}");
        }
    }

    #[test]
    fn a_reference_names_a_support_request() {
        let of = |reference: Value| {
            let body = json!({ "reason": "policy-violation", "reference": reference });
            told(&body.to_string(), &REASONS)
        };
        let good = json!({ "kind": "support-request", "supportRequestId": "sup_seed_one" });
        assert_eq!(of(good.clone()), Ok(("policy-violation", good)));
        for (reference, why) in [
            (json!("sup_seed_one"), "reference is invalid"),
            (json!({ "kind": "support-request" }), "reference is invalid"),
            (
                json!({ "kind": "other", "supportRequestId": "sup_seed_one" }),
                "reference is invalid",
            ),
            (
                json!({ "kind": "support-request", "supportRequestId": "acc_1" }),
                "Expected 'sup_' id prefix.",
            ),
            (
                json!({ "kind": "support-request", "supportRequestId": "sup_1" }),
                "Expected a canonical 'sup_' ULID.",
            ),
        ] {
            assert!(of(reference).unwrap_err().contains(why), "{why}");
        }
    }

    #[test]
    fn a_badge_is_one_that_is_given_here() {
        assert_eq!(badge(Some("trusted-seller")), Ok(TRUSTED));
        for given in [None, Some("manual-payout-review"), Some("Trusted-Seller")] {
            assert_eq!(badge(given), Err(refused(UNSUPPORTED)));
        }
    }
}
