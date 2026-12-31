//! Where an agent platform is told of orders: the address, its secret and what was sent there. The
//! secret is told once, when the address is set. After that only its last four letters are.

use crate::{
    AgentAuthorizations, Fields, NO_CLIENT, clients::text, grant_revoked, leading_number,
    not_found, refused,
};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_auth_webhook_dispatch_runner::accepts;
use chase_sets_event_store::{Param, Pool, Type, now};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const CLIENT: &str =
    "SELECT webhook_callback_url, webhook_signing_secret, webhook_signing_secret_created_at
     FROM identity_ucp_oauth_clients
     WHERE client_id = $1
     LIMIT 1";
const SET: &str = "UPDATE identity_ucp_oauth_clients
       SET webhook_callback_url = $1,
           webhook_signing_secret = $2,
           webhook_signing_secret_created_at = $3::timestamptz
       WHERE client_id = $4
       RETURNING client_id";
const SENT: &str =
    "SELECT delivery_id, client_id, account_id, callback_url, source_event_id, event_type,
                order_id, order_status, status, attempt_count, max_attempts, next_attempt_at,
                last_error, last_response_status, created_at, updated_at, delivered_at
         FROM identity_agent_webhook_deliveries
         WHERE client_id = $1 AND account_id = $2
         ORDER BY created_at DESC, outbox_id DESC
         LIMIT $3";

/// How many of the newest deliveries are looked at to find the last result.
const LOOKED_AT: i64 = 50;
/// In UTF-16 units.
const LONGEST: usize = 2048;
const NEEDED: &str = "callback_url is required and must be a public HTTPS address or null.";
const TOO_LONG: &str = "webhook callback URL is too long.";
const NOT_PUBLIC: &str =
    "webhook callback URL must be a public HTTPS address, without credentials or a fragment.";
/// What a secret begins with, and what stands for the rest of one.
const KIND: &str = "whsec_";
const HIDDEN: char = '\u{2026}';

async fn sent(auth: &Pool, client: &str, account: &str, most: i64) -> Result<Vec<Fields>, Failed> {
    let binds = [Bind::Text(client), Bind::Text(account), Bind::Whole(most)];
    rows::all(auth, SENT, &binds).await
}

pub async fn deliveries(
    auth: &Pool,
    client: &str,
    account: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let limit = query.get("limit").and_then(leading_number).unwrap_or(50.0);
    let sent = sent(auth, client, account, limit.clamp(1.0, 100.0) as i64).await?;
    let only_failed = query.get("status") == Some("dead-letter");
    let told = sent
        .iter()
        .filter(|sent| !only_failed || sent["status"] == "failed");
    let told: Vec<Value> = told.map(delivery).collect();
    Ok(Answer::ok(json!({ "deliveries": told })))
}

/// `rowToSummary`
fn delivery(row: &Fields) -> Value {
    json!({
        "deliveryId": row["delivery_id"],
        "clientId": row["client_id"],
        "accountId": row["account_id"],
        "callbackUrl": row["callback_url"],
        "sourceEventId": row["source_event_id"],
        "eventType": row["event_type"],
        "orderId": row["order_id"],
        "orderStatus": row["order_status"],
        "status": row["status"],
        "attemptCount": row["attempt_count"],
        "maxAttempts": row["max_attempts"],
        "nextAttemptAt": row["next_attempt_at"],
        "lastError": row["last_error"],
        "lastResponseStatus": row["last_response_status"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "deliveredAt": row["delivered_at"],
    })
}

/// `previewAgentWebhookSigningSecret`
pub fn preview(secret: &str) -> String {
    let secret = js::trim(secret);
    let fourth = secret.char_indices().nth_back(3);
    match fourth.filter(|_| js::length(secret) > 8) {
        Some((at, _)) => format!("{KIND}{HIDDEN}{}", &secret[at..]),
        None => format!("{KIND}{HIDDEN}"),
    }
}

pub async fn told(auth: &Pool, client: &str, account: &str) -> Result<Answer, Failed> {
    let held = rows::all(auth, CLIENT, &[Bind::Text(client)]).await?;
    let Some(held) = held.into_iter().next() else {
        return Ok(not_found(NO_CLIENT));
    };
    let filled = |field: &str| held[field].as_str().filter(|text| !text.is_empty());
    let Some(address) = filled("webhook_callback_url") else {
        return Ok(Answer::ok(json!({ "webhook": null })));
    };
    let since = &held["webhook_signing_secret_created_at"];
    let sent = sent(auth, client, account, LOOKED_AT).await?;
    Ok(Answer::ok(json!({
        "webhook": {
            "callback_url": address,
            "callback_url_accepted": accepts(address),
            "signing_secret_preview": filled("webhook_signing_secret").map(preview),
            "signing_secret_created_at": since,
            "delivery_problem": problem(&sent, address, since.as_str()),
        },
    })))
}

/// `agentWebhookDeliveryProblem`: why the last delivery to this address failed, as far as its stored
/// result says. The times are all written alike, so their texts compare as they do.
pub fn problem(sent: &[Fields], address: &str, since: Option<&str>) -> Option<Value> {
    let mut newest: Option<(&str, Option<Value>)> = None;
    for sent in sent {
        let Some(at) = sent["updated_at"].as_str() else {
            continue;
        };
        let is_older = newest.as_ref().is_some_and(|(newest, _)| at <= *newest);
        if sent["callback_url"] != address || since.is_some_and(|since| at < since) || is_older {
            continue;
        }
        let why = failed_for(sent);
        if why.is_none() && sent["status"] != "sent" {
            continue;
        }
        let status = &sent["last_response_status"];
        let told = why.map(|why| json!({ "reason": why, "response_status": status, "at": at }));
        newest = Some((at, told));
    }
    newest?.1
}

/// `problemReason`
fn failed_for(sent: &Fields) -> Option<&'static str> {
    // One that is being sent has the result of an earlier try and the time of this one.
    if sent["status"] != "pending" && sent["status"] != "failed" {
        return None;
    }
    match sent["last_error"].as_str()? {
        "callback_destination_refused" => Some("destination-refused"),
        "delivery_transport_unavailable" | "delivery_outcome_unknown" => Some("no-answer"),
        _ => match sent["last_response_status"].as_i64()? {
            301 | 302 | 303 | 307 | 308 => Some("redirected"),
            _ => Some("error-status"),
        },
    }
}

fn admitted(address: &str) -> Result<&str, &'static str> {
    if js::length(address) > LONGEST {
        Err(TOO_LONG)
    } else if !accepts(address) {
        Err(NOT_PUBLIC)
    } else {
        Ok(address)
    }
}

/// `parseWebhookRegistration`: the address a client registers with, if it has one.
pub fn registered(sent: &Fields) -> Result<Option<&str>, &'static str> {
    let nested = || {
        let webhook = sent.get("webhook")?.as_object()?;
        let first = webhook.get("callback_url").filter(|it| !it.is_null());
        let nested = js::trim(first.or_else(|| webhook.get("url"))?.as_str()?);
        (!nested.is_empty()).then_some(nested)
    };
    let address = text(sent, "webhook_callback_url").or_else(nested);
    address.map(admitted).transpose()
}

/// What is told of an address as it is set, its secret among it.
pub fn set_up(address: &str, secret: &str) -> Value {
    json!({
        "callback_url": address,
        "signing_secret": secret,
        "signing_secret_preview": preview(secret),
    })
}

/// `parseWebhookConfiguration`: the address, or none to turn it off.
pub fn address(sent: Option<&Fields>) -> Result<Option<&str>, &'static str> {
    let address = match sent.and_then(|sent| sent.get("callback_url")) {
        Some(Value::Null) => return Ok(None),
        Some(Value::String(address)) => js::trim(address),
        _ => "",
    };
    if address.is_empty() {
        Err(NEEDED)
    } else {
        admitted(address).map(Some)
    }
}

pub async fn set(
    of: &AgentAuthorizations,
    account: &str,
    id: &str,
    client: &str,
    sent: Option<Fields>,
) -> Result<Answer, Failed> {
    let address = match address(sent.as_ref()) {
        Ok(address) => address,
        Err(why) => return Ok(refused(StatusCode::BAD_REQUEST, "invalid_request", why)),
    };
    let secret = address.map(|_| secret()).transpose()?;
    let since = address.map(|_| now());
    let params: [Param<'_>; 4] = [
        (&address, Type::TEXT),
        (&secret, Type::TEXT),
        (&since, Type::TEXT),
        (&client, Type::TEXT),
    ];
    let stored = of.while_active(&of.auth, (account, id), SET, &params);
    let Some(stored) = stored.await? else {
        return Ok(grant_revoked());
    };
    if stored.is_empty() {
        return Ok(not_found(NO_CLIENT));
    }
    let webhook = address.zip(secret);
    let webhook = webhook.map(|(address, secret)| set_up(address, &secret));
    Ok(Answer::ok(json!({ "webhook": webhook })))
}

/// `generateAgentWebhookSigningSecret`
pub fn secret() -> Result<String, Failed> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| Failed("no randomness".into()))?;
    Ok(format!("{KIND}{}", BASE64_URL_SAFE_NO_PAD.encode(bytes)))
}
