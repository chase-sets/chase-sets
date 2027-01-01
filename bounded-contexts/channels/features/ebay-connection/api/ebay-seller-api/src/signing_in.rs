//! What a seller is asked to allow at eBay, and the end of a sign-in they did not finish
//! (`ebay-connection/domain/oauth.ts` and `runtime.ts`).

use crate::{INVALID, Sellers, Stop, UNAVAILABLE, closed, now, within};
use chase_sets_api_mounts::{Answer, Query};
use chase_sets_channels_ebay::Custody;
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const CONSUME: &str = "UPDATE channels_ebay_oauth_attempts SET consumed_at=$1
        WHERE state_hash=$2 AND account_id=$3 AND environment=$4 AND ru_name=$5 AND consumed_at IS NULL AND expires_at>$1
        RETURNING *";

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
    let (scopes, capabilities) = match lists(query) {
        None => return Answer::refused(StatusCode::BAD_REQUEST, "invalid-request", None),
        Some(true) => (&SCOPES[..], &CAPABILITIES[..]),
        Some(false) => (&SCOPES[..3], &CAPABILITIES[..2]),
    };
    Answer::ok(json!({
        "environment": ebay.environment().as_str(),
        "scopes": scopes,
        "capabilities": capabilities,
    }))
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
fn hashed(state: &str) -> Option<String> {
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

/// `POST /declined`
pub async fn declined(of: &Sellers, account: String, sent: &Value) -> Result<Value, Stop> {
    let state = closed(sent, ["state"]).and_then(|[state]| state.as_str());
    let state = state.ok_or(INVALID)?;
    let ebay = of.custody.ebay.as_ref().ok_or(UNAVAILABLE)?;
    let state = hashed(state).ok_or(Stop::Refused("invalid-state"))?;
    let environment = ebay.environment().as_str();
    let ru_name = of.settings.ru_name.clone();
    within(&of.channels, async move |handler| {
        let consumed = handler
            .rows(CONSUME, &[&now(), &state, &account, &environment, &ru_name])
            .await?;
        Ok((consumed.len() == 1).then_some(()).ok_or("invalid-state"))
    })
    .await?;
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
