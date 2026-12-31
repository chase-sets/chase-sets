//! The grants themselves, with what each may spend and what it spent.

use crate::{AgentAuthorizations, Fields, grant_revoked, object, refused};
use chase_sets_api_mounts::{
    Answer, Call, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Param, Pool, Type};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    time::{SystemTime, UNIX_EPOCH},
};

/// All of an account, or the one with that id.
const OF_ACCOUNT: &str = "SELECT authorization_id, account_id, platform_profile_url, client_id, scopes, status,
         access_token_expires_at, refresh_token_expires_at, granted_at, last_refreshed_at, revoked_at,
         revocation_reason, updated_at
         FROM identity_linked_platform_authorizations
         WHERE account_id = $1 AND ($2::text IS NULL OR authorization_id = $2)
         ORDER BY granted_at DESC, authorization_id DESC";
/// By a token of either kind that is still good.
const OF_TOKEN: &str = "SELECT authorization_id, user_id, account_id, platform_profile_url, client_id, scopes,
         access_token_expires_at
         FROM identity_linked_platform_authorizations
         WHERE status = 'active'
           AND (
             (access_token_hash = $1 AND access_token_expires_at > now())
             OR
             (refresh_token_hash = $1 AND refresh_token_expires_at IS NOT NULL AND refresh_token_expires_at > now())
           )
         LIMIT 1";
const CLIENTS: &str = "SELECT client_id, client_name, client_uri FROM identity_ucp_oauth_clients
         WHERE client_id = ANY($1::text[])";
const MANDATES: &str = "SELECT grant_id, max_per_order_cents, daily_cap_cents, monthly_cap_cents,
         human_present_required, allowed_rails
         FROM platform_agent_grant_spending_mandates
         WHERE grant_id = ANY($1::text[])";
/// Of the last day and of the last thirty.
const SPENT: &str = "SELECT grant_id,
         COALESCE(SUM(amount_cents) FILTER (WHERE authorized_at >= $2::timestamptz), 0)::text AS daily,
         COALESCE(SUM(amount_cents), 0)::text AS monthly
         FROM platform_agent_grant_spend_authorizations
         WHERE grant_id = ANY($1::text[]) AND authorized_at >= $3::timestamptz
         GROUP BY grant_id";
/// The caps are sent as texts, so that the database refuses one it cannot hold.
const SET: &str = "INSERT INTO platform_agent_grant_spending_mandates (
           grant_id, account_id, max_per_order_cents, daily_cap_cents, monthly_cap_cents,
           human_present_required, allowed_rails, updated_at
         ) VALUES ($1, $2, $3::integer, $4::integer, $5::integer, $6, $7::jsonb, now())
         ON CONFLICT (grant_id) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           max_per_order_cents = EXCLUDED.max_per_order_cents,
           daily_cap_cents = EXCLUDED.daily_cap_cents,
           monthly_cap_cents = EXCLUDED.monthly_cap_cents,
           human_present_required = EXCLUDED.human_present_required,
           allowed_rails = EXCLUDED.allowed_rails,
           updated_at = now()";

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
/// `AGENT_GRANT_RAILS`
pub const RAILS: [&str; 2] = ["handoff-only", "stored-pm"];
const BY_HAND: &str = RAILS[0];
/// Every scope there is, in the order `sort` gives them.
pub const SCOPES: [&str; 19] = [
    "account:manage",
    "account:read",
    "catalog:read",
    "dev.ucp.shopping.checkout:manage",
    "dev.ucp.shopping.order:read",
    "fulfillment:read",
    "fulfillment:write",
    "inventory:read",
    "inventory:write",
    "listings:read",
    "listings:write",
    "offers:read",
    "offers:write",
    "operations:read",
    "operations:write",
    "payouts:read",
    "payouts:request",
    "support:read",
    "support:write",
];

/// Every grant the account ever gave, the newest first.
pub async fn all(identity: &Pool, account: &str) -> Result<Vec<Fields>, Failed> {
    let binds = [Bind::Text(account), Bind::Maybe(None)];
    rows::all(identity, OF_ACCOUNT, &binds).await
}

/// One of them.
pub async fn one(identity: &Pool, account: &str, id: &str) -> Result<Option<Fields>, Failed> {
    let binds = [Bind::Text(account), Bind::Maybe(Some(id))];
    let found = rows::all(identity, OF_ACCOUNT, &binds).await?;
    Ok(found.into_iter().next())
}

fn text<'a>(row: &'a Fields, field: &str) -> Result<&'a str, Failed> {
    row[field].as_str().ok_or_else(rows::unread)
}

pub fn client_of(grant: &Fields) -> Result<&str, Failed> {
    text(grant, "client_id")
}

/// `normalizeAgentOAuthScopes` of a stored list.
pub fn scopes(held: &Value) -> Vec<&'static str> {
    let held = held.as_array().map(Vec::as_slice).unwrap_or_default();
    let is_held = |scope: &&str| held.iter().any(|held| held == scope);
    SCOPES.into_iter().filter(is_held).collect()
}

/// The rows of a statement about several, by the column that names each.
async fn by(
    db: &Pool,
    sql: &str,
    binds: &[Bind<'_>],
    name: &str,
) -> Result<HashMap<String, Fields>, Failed> {
    let rows = rows::all(db, sql, binds).await?.into_iter();
    rows.map(|row| Ok((text(&row, name)?.to_owned(), row)))
        .collect()
}

/// What `authorizationToJson` says of each.
pub async fn told(auth: &Pool, control: &Pool, grants: Vec<Fields>) -> Result<Vec<Value>, Failed> {
    if grants.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Result<Vec<_>, _> = grants
        .iter()
        .map(|of| text(of, "authorization_id"))
        .collect();
    let clients: Result<Vec<_>, _> = grants.iter().map(client_of).collect();
    let (ids, mut clients) = (ids?, clients?);
    clients.sort_unstable();
    clients.dedup();
    let clients = by(auth, CLIENTS, &[Bind::Texts(&clients)], "client_id").await?;
    let mandates = by(control, MANDATES, &[Bind::Texts(&ids)], "grant_id").await?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = now.map_or(0, |since| since.as_millis() as i64);
    let since = |days: i64| time::iso(now - days * DAY_MS).ok_or_else(rows::unread);
    let (day, month) = (since(1)?, since(30)?);
    let binds = [Bind::Texts(&ids), Bind::Text(&day), Bind::Text(&month)];
    let spent = by(control, SPENT, &binds, "grant_id").await?;

    let told = |grant: &Fields| -> Result<Value, Failed> {
        let id = text(grant, "authorization_id")?;
        let client = clients.get(client_of(grant)?);
        let of_client = |field: &str| client.map_or(Value::Null, |client| client[field].clone());
        let cents = |field: &str| match spent.get(id) {
            Some(spent) => text(spent, field).map(number),
            None => Ok(json!(0)),
        };
        Ok(json!({
            "id": id,
            "account_id": grant["account_id"],
            "platform_profile_url": grant["platform_profile_url"],
            "client_id": grant["client_id"],
            "client_name": of_client("client_name"),
            "client_uri": of_client("client_uri"),
            "scopes": scopes(&grant["scopes"]),
            "status": grant["status"],
            "access_token_expires_at": grant["access_token_expires_at"],
            "refresh_token_expires_at": grant["refresh_token_expires_at"],
            "granted_at": grant["granted_at"],
            "last_refreshed_at": grant["last_refreshed_at"],
            "revoked_at": grant["revoked_at"],
            "revocation_reason": grant["revocation_reason"],
            "updated_at": grant["updated_at"],
            "spending_mandate": mandate(mandates.get(id)),
            "spend": { "daily_cents": cents("daily")?, "monthly_cents": cents("monthly")? },
        }))
    };
    grants.iter().map(told).collect()
}

/// `Number` of a sum.
fn number(sum: &str) -> Value {
    let sum: f64 = sum.parse().unwrap_or(0.0);
    rows::whole(sum).map_or_else(|| json!(sum), Value::from)
}

/// `mandateToJson`. A grant for which none was set buys nothing on its own.
pub fn mandate(row: Option<&Fields>) -> Value {
    let Some(row) = row else {
        return json!({
            "max_per_order_cents": 0,
            "daily_cap_cents": 0,
            "monthly_cap_cents": 0,
            "human_present_required": true,
            "allowed_rails": [BY_HAND],
        });
    };
    let cap = |field: &str| row[field].as_i64().filter(|cents| *cents >= 0);
    let held = row["allowed_rails"].as_array().map(Vec::as_slice);
    let known = held.unwrap_or_default().iter().filter_map(Value::as_str);
    let mut rails: Vec<&str> = known.filter(|rail| RAILS.contains(rail)).collect();
    if rails.is_empty() {
        rails.push(BY_HAND);
    }
    json!({
        "max_per_order_cents": cap("max_per_order_cents"),
        "daily_cap_cents": cap("daily_cap_cents"),
        "monthly_cap_cents": cap("monthly_cap_cents"),
        "human_present_required": row["human_present_required"] != false,
        "allowed_rails": rails,
    })
}

async fn mandate_of(control: &Pool, id: &str) -> Result<Value, Failed> {
    let held = by(control, MANDATES, &[Bind::Texts(&[id])], "grant_id").await?;
    Ok(mandate(held.get(id)))
}

/// What a person lets an agent spend. A cap is a whole number of cents as a text, or none.
#[derive(Debug, PartialEq)]
pub struct Mandate {
    pub caps: [Option<String>; 3],
    pub wants_a_person: bool,
    pub rails: Vec<&'static str>,
}

impl Mandate {
    /// `parseSpendingMandate`
    pub fn read(sent: Option<&Fields>) -> Result<Self, &'static str> {
        const CAPS: &str = "Spending caps must be non-negative integer cent amounts or null.";
        const KNOWN: &str = "allowed_rails must list one or more supported payment rails.";
        let sent = sent.ok_or("A spending mandate body is required.")?;
        let cap = |field: &str| {
            let cents = sent.get(field).filter(|cents| !cents.is_null());
            let whole = |cents: &Value| {
                let cents = cents.as_f64()?;
                // The absolute value turns -0 into 0.
                (cents.fract() == 0.0 && cents >= 0.0).then(|| cents.abs().to_string())
            };
            cents.map(|cents| whole(cents).ok_or(CAPS)).transpose()
        };
        let caps = [
            cap("max_per_order_cents")?,
            cap("daily_cap_cents")?,
            cap("monthly_cap_cents")?,
        ];
        let listed = sent.get("allowed_rails").and_then(Value::as_array);
        let listed = listed.filter(|rails| !rails.is_empty()).ok_or(KNOWN)?;
        let mut rails = Vec::new();
        for rail in listed {
            let rail = RAILS.into_iter().find(|known| rail == known).ok_or(KNOWN)?;
            if !rails.contains(&rail) {
                rails.push(rail);
            }
        }
        Ok(Self {
            caps,
            wants_a_person: sent.get("human_present_required") != Some(&Value::Bool(false)),
            rails,
        })
    }
}

pub async fn set_mandate(
    of: &AgentAuthorizations,
    account: &str,
    id: &str,
    sent: Option<Fields>,
) -> Result<Answer, Failed> {
    let mandate = match Mandate::read(sent.as_ref()) {
        Ok(mandate) => mandate,
        Err(why) => return Ok(refused(StatusCode::BAD_REQUEST, "invalid_request", why)),
    };
    let rails = json!(mandate.rails).to_string();
    let [order, daily, monthly] = &mandate.caps;
    let params: [Param<'_>; 7] = [
        (&id, Type::TEXT),
        (&account, Type::TEXT),
        (order, Type::TEXT),
        (daily, Type::TEXT),
        (monthly, Type::TEXT),
        (&mandate.wants_a_person, Type::BOOL),
        (&rails, Type::TEXT),
    ];
    let stored = of.while_active(&of.control, (account, id), SET, &params);
    if stored.await?.is_none() {
        return Ok(grant_revoked());
    }
    let mandate = mandate_of(&of.control, id).await?;
    Ok(Answer::ok(json!({ "spending_mandate": mandate })))
}

async fn of_token(identity: &Pool, hash: &str) -> Result<Option<Fields>, Failed> {
    let found = rows::all(identity, OF_TOKEN, &[Bind::Text(hash)]).await?;
    Ok(found.into_iter().next())
}

/// What a token is good for, to whoever has it.
pub async fn introspect(identity: &Pool, control: &Pool, call: Call) -> Result<Answer, Failed> {
    let inactive = || Ok(Answer::ok(json!({ "active": false })));
    let kind = call.header("content-type").unwrap_or_default();
    let token = if kind.contains("application/x-www-form-urlencoded") {
        call.body.read().await.map(|body| {
            // Of several, the last.
            let fields = url::form_urlencoded::parse(&body);
            let token = fields.filter(|(name, _)| name == "token").last();
            token.map(|(_, token)| token.into_owned())
        })
    } else {
        let sent = object(call.body).await;
        sent.map(|sent| Some(sent?.get("token")?.as_str()?.to_owned()))
    };
    let token = match token {
        Ok(token) => token.unwrap_or_default(),
        Err(unread) => return Ok(unread),
    };
    let token = js::trim(&token);
    if token.is_empty() {
        return inactive();
    }
    let digest = Sha256::digest(token);
    let hash: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    let Some(grant) = of_token(identity, &hash).await? else {
        return inactive();
    };
    let mandate = mandate_of(control, text(&grant, "authorization_id")?).await?;
    // It may have ended meanwhile.
    let now = of_token(identity, &hash).await?;
    let is_same = |field| now.as_ref().is_some_and(|now| now[field] == grant[field]);
    if !is_same("authorization_id") || !is_same("account_id") {
        return inactive();
    }
    let Parsed::Ms(expires) = time::parse(text(&grant, "access_token_expires_at")?) else {
        return Err(rows::unread());
    };
    Ok(Answer::ok(json!({
        "active": true,
        "client_id": grant["client_id"],
        "username": grant["user_id"],
        "sub": grant["user_id"],
        "account_id": grant["account_id"],
        "platform_profile_url": grant["platform_profile_url"],
        "scope": scopes(&grant["scopes"]).join(" "),
        "exp": expires.div_euclid(1000),
        "spending_mandate": mandate,
    })))
}
