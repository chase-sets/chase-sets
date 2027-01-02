//! What an operator's agent changes of the evidence policy: `mcp.ts` of the listing evidence policy.

use super::{ACTIVATE, CHECK, DRAFT, DROP, ROLL_BACK, required, words};
use crate::{evidence_policy, evidence_steps};
use chase_sets_api_mounts::{
    Answer, Body, Commits,
    agent_tools::{KEY, Stopped, ToolCall},
};
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::Maker;
use http::StatusCode;
use serde_json::{Value, json};

const NOBODY: &str = "An authenticated operator actor is required.";

/// What the operator agrees to, where it is a sentence, and the permission.
fn asks(tool: &str) -> (Option<&'static str>, &'static str) {
    match tool {
        DRAFT => (
            Some("Create Listing Evidence Policy Draft."),
            "listing-evidence-policy.draft",
        ),
        ROLL_BACK => (
            Some("Create Listing Evidence Policy Rollback Draft."),
            "listing-evidence-policy.draft",
        ),
        CHECK => (
            Some("Validate Listing Evidence Policy Draft."),
            "listing-evidence-policy.validate",
        ),
        DROP => (
            Some("Reject Listing Evidence Policy Draft."),
            "listing-evidence-policy.draft",
        ),
        // Activation is agreed to by the hash of what it changes.
        _ => (None, "listing-evidence-policy.activate"),
    }
}

pub(super) async fn change(db: &Pool, call: &ToolCall) -> Result<Value, Stopped> {
    let tool = call.tool.name;
    let (sentence, permission) = asks(tool);
    agreed(call, sentence)?;
    let caller = call.caller.as_ref().ok_or_else(|| Stopped::told(NOBODY))?;
    if !caller.may(permission) {
        let words = format!("Missing required permission: {permission}.");
        return Err(Stopped::Told(words));
    }
    let maker = &Maker::new(caller, None, Commits::default());
    let id = || required(call, "policyId");
    let made = match tool {
        DRAFT => {
            let asked = json!({
                "policyName": required(call, "policyName")?,
                "rules": call.arguments.get("rules"),
            });
            evidence_policy::draft(db, maker, sent(&asked)).await?
        }
        ROLL_BACK => evidence_policy::rollback(db, maker, &id()?).await?,
        CHECK => evidence_steps::validate(db, maker, &id()?).await?,
        DROP => evidence_steps::reject(db, maker, &id()?).await?,
        _ => {
            let id = &id()?;
            let asked = json!({
                "effectiveFrom": required(call, "effectiveFrom")?,
                "effectiveUntil": call.text("effectiveUntil"),
                "impactAcknowledgmentHash": required(call, "impactAcknowledgmentHash")?,
            });
            evidence_steps::activate(db, maker, id, sent(&asked)).await?
        }
    };
    told(tool, made)
}

/// `requireWriteEnvelope`
fn agreed(call: &ToolCall, sentence: Option<&str>) -> Result<(), Stopped> {
    if call.arguments.get("confirmed") != Some(&Value::Bool(true)) {
        return Err(Stopped::told("confirmed must be true."));
    }
    required(call, KEY)?;
    let said = required(call, "confirmationText")?;
    let hash = call.text("impactAcknowledgmentHash");
    let hash = hash.filter(|_| call.tool.name == ACTIVATE);
    match sentence.or(hash.as_deref()) {
        Some(sentence) if said != sentence => {
            let words = format!("confirmationText must exactly match '{sentence}'.");
            Err(Stopped::Told(words))
        }
        _ => Ok(()),
    }
}

fn sent(asked: &Value) -> Body {
    let asked = asked.to_string();
    Body::new(std::future::ready(Ok(asked.into())))
}

/// What is wrong with a draft is an answer, not a refusal.
fn told(tool: &str, answer: Answer) -> Result<Value, Stopped> {
    let is_judged = tool == CHECK && answer.status == StatusCode::UNPROCESSABLE_ENTITY;
    if is_judged || answer.status.is_success() {
        return Ok(answer.body);
    }
    Err(words(&answer).map_or_else(|failed| failed, Stopped::told))
}

#[cfg(test)]
mod tests {
    use super::{super::tests::call, *};

    #[test]
    fn a_change_is_agreed_to_in_its_own_words() {
        let of = |tool: &str, given: Value| {
            let call = call(tool, given);
            agreed(&call, asks(tool).0)
        };
        let agreed = |said: &str| {
            json!({
                "confirmed": true, "idempotencyKey": "k", "confirmationText": said,
                "impactAcknowledgmentHash": "abc",
            })
        };
        let sentence = "Reject Listing Evidence Policy Draft.";
        assert_eq!(of(DROP, agreed(&format!(" {sentence} "))), Ok(()));
        assert_eq!(of(ACTIVATE, agreed("abc")), Ok(()));
        for (tool, given, words) in [
            (DROP, json!({}), "confirmed must be true."),
            (
                DROP,
                json!({ "confirmed": true }),
                "idempotencyKey is required.",
            ),
            (DROP, agreed(" "), "confirmationText is required."),
            (
                DROP,
                agreed("abc"),
                "confirmationText must exactly match 'Reject Listing Evidence Policy Draft.'.",
            ),
            (
                ACTIVATE,
                agreed("Yes."),
                "confirmationText must exactly match 'abc'.",
            ),
        ] {
            assert_eq!(of(tool, given), Err(Stopped::told(words)));
        }
    }

    #[test]
    fn a_draft_that_is_wrong_is_answered() {
        let wrong = || Answer::new(StatusCode::UNPROCESSABLE_ENTITY, json!({ "valid": false }));
        assert_eq!(told(CHECK, wrong()), Ok(json!({ "valid": false })));
        assert!(told(DRAFT, wrong()).is_err());
        let refused = Answer::error(StatusCode::BAD_REQUEST, "x", "No.");
        assert_eq!(told(CHECK, refused), Err(Stopped::told("No.")));
    }
}
