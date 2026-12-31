//! What an agent did under one grant, as the audit of its calls tells it.

use crate::{Fields, leading_number};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind, PAST_EVERY_ROW},
};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

pub const PAGE: &str = "SELECT id, occurred_at, outcome, method, tool_name, resource_uri,
                  audit_event_name, target_type, reason, limit_kind
           FROM platform_mcp_audit_log
           WHERE account_id = $1 AND agent_grant_id = $2
           ORDER BY occurred_at DESC, id DESC
           LIMIT $3 OFFSET $4";
pub const TOTAL: &str = "SELECT COUNT(*)::text AS total FROM platform_mcp_audit_log WHERE account_id = $1 AND agent_grant_id = $2";

const USUAL: f64 = 50.0;
const MOST: f64 = 200.0;

/// `readPositiveIntOrDefault`, or None for the default.
fn asked(query: &Query, name: &str) -> Option<f64> {
    let number = query.get(name).and_then(leading_number);
    number.filter(|number| *number >= 0.0)
}

pub async fn told(
    control: &Pool,
    account: &str,
    id: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let limit = asked(query, "limit").filter(|limit| *limit > 0.0);
    let limit = limit.unwrap_or(USUAL).min(MOST) as i64;
    let offset = asked(query, "offset").unwrap_or(0.0);
    if offset >= PAST_EVERY_ROW {
        return Err(Failed("a page past every row was asked for".into()));
    }
    let (account, id) = (Bind::Text(account), Bind::Text(id));
    let page = [account, id, Bind::Whole(limit), Bind::Whole(offset as i64)];
    let calls = rows::all(control, PAGE, &page).await?;
    let counted = rows::all(control, TOTAL, &[account, id]).await?;
    let total = counted.first().and_then(|row| row["total"].as_str());
    let total: Option<i64> = total.and_then(|total| total.parse().ok());
    let calls: Vec<Value> = calls.iter().map(one).collect();
    let told = json!({ "activity": calls, "total": total.unwrap_or(0) });
    Ok(Answer::ok(told))
}

fn one(call: &Fields) -> Value {
    let outcome = call["outcome"].as_str();
    let outcome = outcome.filter(|it| ["allowed", "denied"].contains(it));
    let outcome = outcome.unwrap_or("failed");
    json!({
        "id": call["id"],
        "occurred_at": call["occurred_at"],
        "outcome": outcome,
        "method": call["method"],
        "tool_name": call["tool_name"],
        "resource_uri": call["resource_uri"],
        "audit_event_name": call["audit_event_name"],
        "target_type": call["target_type"],
        "reason_code": call["reason"].as_str().map(|stored| reason(outcome, stored)),
        "limit_kind": call["limit_kind"],
    })
}

const NOT_GRANTED: &str = "permission-not-granted";
const OTHER_ACCOUNT: &str = "account-mismatch";
const NOT_CONFIRMED: &str = "confirmation-missing";
const INVALID: &str = "invalid-request";
const TOO_MANY: &str = "too-many-requests";
const UNAVAILABLE: &str = "unavailable";
const REPEATED: &str = "repeated-request";

/// `deniedReasons`
pub const DENIED: [(&str, &str); 19] = [
    ("operator-authority-no-membership", NOT_GRANTED),
    ("operator-authority-inactive", "access-removed"),
    ("operator-authority-not-platform-admin", NOT_GRANTED),
    ("operator-authority-membership-mismatch", NOT_GRANTED),
    ("operator-authority-authority-unavailable", UNAVAILABLE),
    ("operator-grant-scope-missing", NOT_GRANTED),
    ("operator-role-permission-missing", NOT_GRANTED),
    (
        "MCP tool accountId must match the authenticated actor account.",
        OTHER_ACCOUNT,
    ),
    (
        "MCP resource accountId must match the authenticated actor account.",
        OTHER_ACCOUNT,
    ),
    ("Invalid MCP tool arguments.", INVALID),
    (
        "Owner-authoritative tools require a canonical UUIDv4 idempotency key.",
        INVALID,
    ),
    ("An idempotency key is required for this MCP tool.", INVALID),
    (
        "Idempotency key was already used with different MCP tool arguments.",
        INVALID,
    ),
    (
        "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.",
        REPEATED,
    ),
    (
        "This idempotency key was used before and its answer is no longer kept. Look up what that call did. The key will not run it again.",
        REPEATED,
    ),
    (
        "Too many MCP tool calls are already running for this principal.",
        TOO_MANY,
    ),
    (
        "Too many MCP tool calls are already running. Retry shortly.",
        TOO_MANY,
    ),
    (
        "This agent grant is sending writes too quickly. Retry after the rate-limit window.",
        TOO_MANY,
    ),
    ("MCP tool call limiter is unavailable.", UNAVAILABLE),
];

/// `deniedReasonPrefixes`
pub const DENIED_FOR: [(&str, &str); 8] = [
    ("Missing required OAuth scope: ", NOT_GRANTED),
    ("Missing required permission: ", NOT_GRANTED),
    ("Confirmation is required ", NOT_CONFIRMED),
    ("Confirmation text ", NOT_CONFIRMED),
    ("Confirmation input field ", NOT_CONFIRMED),
    ("dryRun is not supported ", INVALID),
    ("The idempotency key ", INVALID),
    ("No runtime handler is registered ", UNAVAILABLE),
];

/// `agentActivityReason`: why a call ended as it did, in words a page knows. What a failed one said is
/// never told.
fn reason(outcome: &str, stored: &str) -> &'static str {
    match outcome {
        "allowed" if stored == "idempotency-replay" => REPEATED,
        "allowed" => "other",
        "denied" => {
            let whole = DENIED.iter().find(|(text, _)| *text == stored);
            let begun = || DENIED_FOR.iter().find(|(text, _)| stored.starts_with(text));
            whole.or_else(begun).map_or("other", |(_, reason)| reason)
        }
        _ => "request-failed",
    }
}
