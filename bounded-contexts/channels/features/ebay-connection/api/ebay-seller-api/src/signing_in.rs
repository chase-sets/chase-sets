//! What a seller is asked to allow at eBay, and their way there and back
//! (`ebay-connection/domain/oauth.ts` and `runtime.ts`). `connecting.rs` has what coming back does.

use crate::{Done, INVALID, STALE, Sellers, Stop, UNAVAILABLE, closed, now, within};
use chase_sets_api_mounts::{Answer, Query};
use chase_sets_channels_ebay::{Custody, postgres::current, sign_in_state};
use chase_sets_projection_runner::postgres::{Error, Handler};
use chrono::{DateTime, TimeDelta, Utc};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const CONSUME: &str = "UPDATE channels_ebay_oauth_attempts SET consumed_at=$1
        WHERE state_hash=$2 AND account_id=$3 AND environment=$4 AND ru_name=$5 AND consumed_at IS NULL AND expires_at>$1
        RETURNING *";
pub const LOCK_ATTEMPTS: &str = "LOCK TABLE channels_ebay_oauth_attempts IN ROW EXCLUSIVE MODE";
pub const LOCK_ACCOUNT: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1,0))";
pub const CLOSED: &str = "SELECT 1 FROM channels_ebay_closed_accounts WHERE account_id=$1";
pub const BEGIN: &str = "INSERT INTO channels_ebay_oauth_attempts
          (state_hash,account_id,candidate_connection_id,expected_connection_id,expected_generation,environment,ru_name,capabilities,scopes,created_at,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)";

/// How long a seller has to come back.
const LASTS: TimeDelta = TimeDelta::minutes(10);

/// `scopesForCapabilities`, the last three for who lists there too.
const SCOPES: [&str; 6] = [
    "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly",
    "https://api.ebay.com/oauth/api_scope/sell.account.readonly",
    "https://api.ebay.com/oauth/api_scope/sell.inventory.readonly",
    "https://api.ebay.com/oauth/api_scope/sell.inventory",
    "https://api.ebay.com/oauth/api_scope/sell.listing.read",
    "https://api.ebay.com/oauth/api_scope/sell.fulfillment",
];
/// `capabilitiesForConsent`, the last three likewise.
const CAPABILITIES: [&str; 5] = [
    "connection",
    "sellerSetup",
    "inventoryPublication",
    "listingCensus",
    "orders",
];

/// `GET /consent`
pub fn consent(custody: &Custody, query: &Query) -> Answer {
    let Some(ebay) = &custody.ebay else {
        return Answer::refused(StatusCode::NOT_FOUND, "unavailable", None);
    };
    let Some(lists) = lists(query) else {
        return Answer::refused(StatusCode::BAD_REQUEST, "invalid-request", None);
    };
    let (scopes, capabilities) = allowed(lists);
    Answer::ok(json!({
        "environment": ebay.environment().as_str(),
        "scopes": scopes,
        "capabilities": capabilities,
    }))
}

/// What a seller is asked for, and what it lets us do.
fn allowed(lists: bool) -> (&'static [&'static str], &'static [&'static str]) {
    match lists {
        true => (&SCOPES, &CAPABILITIES),
        false => (&SCOPES[..3], &CAPABILITIES[..2]),
    }
}

/// Whether the seller is to list on eBay too, or none for a question that is no such one.
fn lists(query: &Query) -> Option<bool> {
    let mut given = query.all("publication");
    let (first, second) = (given.next(), given.next());
    let is_known = !query.has_nameless() && query.names().all(|name| name == "publication");
    match first {
        _ if !is_known || second.is_some() => None,
        None | Some("false") => Some(false),
        Some("true") => Some(true),
        Some(_) => None,
    }
}

/// `hashOAuthState`, or none for what is no state of ours: 32 bytes as base64url writes them.
pub fn hashed(state: &str) -> Option<String> {
    let bytes = state.as_bytes();
    let is_word = |it: &u8| it.is_ascii_alphanumeric() || b"_-".contains(it);
    // The last character stands for four bits, so what it has beyond them is zero.
    let is_ours =
        bytes.len() == 43 && bytes.iter().all(is_word) && b"AEIMQUYcgkosw048".contains(&bytes[42]);
    is_ours.then(|| {
        let digest = Sha256::digest(bytes);
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    })
}

/// Locks what every sign-in locks first, and refuses one for an account that is closed.
pub async fn admitted(handler: &Handler<'_>, account: &str) -> Done<()> {
    handler.run(LOCK_ATTEMPTS, &[]).await?;
    let key = format!("channels.ebay-account:{account}");
    handler.rows(LOCK_ACCOUNT, &[&key]).await?;
    let closed = handler.rows(CLOSED, &[&account]).await?;
    Ok(if closed.is_empty() {
        Ok(())
    } else {
        Err(STALE)
    })
}

/// `POST /start`
pub async fn started(of: &Sellers, account: String, sent: &Value) -> Result<Value, Stop> {
    let asked = closed(sent, ["publication", "connectionId"]);
    let [lists, again] = asked.ok_or(INVALID)?;
    let lists = lists.as_bool().ok_or(INVALID)?;
    let again = match again {
        Value::Null => None,
        again => Some(again.as_str().ok_or(INVALID)?.to_owned()),
    };
    let ebay = of.custody.ebay.as_ref().ok_or(UNAVAILABLE)?;
    let state = sign_in_state().ok_or(UNAVAILABLE)?;
    let hash = hashed(&state).ok_or(UNAVAILABLE)?;
    let (environment, ru_name) = (ebay.environment().as_str(), of.settings.ru_name.clone());
    let (scopes, capabilities) = allowed(lists);
    within(&of.channels, async move |handler| {
        if let Err(why) = admitted(handler, &account).await? {
            return Ok(Err(why));
        }
        let at = now();
        // A connection without a name is none.
        let generation = match again.as_deref().filter(|again| !again.is_empty()) {
            None => None,
            Some(again) => match current(handler, &account, again).await? {
                None => return Ok(Err(STALE)),
                Some(known) => Some(known.envelope.generation),
            },
        };
        let candidate = handler.mint("chn").await?;
        handler
            .run(
                BEGIN,
                &[
                    &hash,
                    &account,
                    &candidate,
                    &again,
                    &generation,
                    &environment,
                    &ru_name,
                    &json!(capabilities),
                    &json!(scopes),
                    &at,
                    &(at + LASTS),
                ],
            )
            .await?;
        Ok(Ok(()))
    })
    .await?;
    let address = ebay.consent(&of.settings.ru_name, scopes, &state);
    Ok(json!({ "authorizationUrl": address }))
}

/// A sign-in that its seller has come back from.
pub struct Attempt {
    pub hash: String,
    /// The connection it is for if the seller has none.
    pub candidate: String,
    /// The one it was to renew, and the tokens that one had.
    pub renews: Option<String>,
    pub generation: Option<i64>,
    /// What the seller allowed.
    pub capabilities: Value,
    pub created_at: DateTime<Utc>,
}

/// Ends a sign-in, which is done once (`consume`).
pub async fn consumed(of: &Sellers, account: String, state: &str) -> Result<Attempt, Stop> {
    let ebay = of.custody.ebay.as_ref().ok_or(UNAVAILABLE)?;
    let hash = hashed(state).ok_or(Stop::Refused("invalid-state"))?;
    let (environment, ru_name) = (ebay.environment().as_str(), of.settings.ru_name.clone());
    within(&of.channels, async move |handler| {
        let consumed = handler
            .rows(CONSUME, &[&now(), &hash, &account, &environment, &ru_name])
            .await?;
        let [row] = consumed.as_slice() else {
            return Ok(Err("invalid-state"));
        };
        let of = |_| Error::State;
        Ok(Ok(Attempt {
            hash,
            candidate: row.try_get("candidate_connection_id").map_err(of)?,
            renews: row.try_get("expected_connection_id").map_err(of)?,
            generation: row.try_get("expected_generation").map_err(of)?,
            capabilities: row.try_get("capabilities").map_err(of)?,
            created_at: row.try_get("created_at").map_err(of)?,
        }))
    })
    .await
}

/// `POST /declined`
pub async fn declined(of: &Sellers, account: String, sent: &Value) -> Result<Value, Stop> {
    let state = closed(sent, ["state"]).and_then(|[state]| state.as_str());
    consumed(of, account, state.ok_or(INVALID)?).await?;
    Ok(json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_question_is_read_as_it_is_asked() {
        for (query, expected) in [
            ("", Some(false)),
            ("publication=true", Some(true)),
            ("publication=false", Some(false)),
            ("publication", None),
            ("publication=TRUE", None),
            ("publication=true&publication=true", None),
            ("publication=true&a=b", None),
            ("=true", None),
        ] {
            assert_eq!(lists(&Query::parse(Some(query))), expected, "{query}");
        }
    }

    #[test]
    fn a_state_is_one_this_api_gives_out() {
        let hash = hashed(&"A".repeat(43)).unwrap();
        assert_eq!(
            hash,
            "0f007385b6f9d4b7eeb2748605afe1a984a0a3bfa3f014d09e2a784ce9e5cd1a"
        );
        for state in [
            "A".repeat(42),
            "A".repeat(44),
            format!("{}B", "A".repeat(42)),
            format!("{}=", "A".repeat(42)),
            format!("+{}", "A".repeat(42)),
        ] {
            assert_eq!(hashed(&state), None, "{state}");
        }
    }
}
