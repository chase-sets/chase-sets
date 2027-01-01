//! `POST /token` for a platform that has a code. The code is used up first, so whatever fails after it
//! needs a person to link the agent anew.

use crate::{
    AgentAuthorizations, Fields,
    clients::text,
    consents::{OPERATING_MS, operates},
    ending,
    grants::{self, column},
    hashed, opaque, refused,
    tokens::{BRIEFLY, given},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::oauth::ENDED;
use chase_sets_event_store::{Param, Pool, Type, column as at, create_id};
use chase_sets_projection_runner::{js, postgres::row::node_row, time};
use http::StatusCode;
use serde_json::json;
use sha2::{Digest, Sha256};

const HELD: &str = "SELECT code_id, client_id, redirect_uri, code_challenge, code_challenge_method
     FROM identity_ucp_oauth_authorization_codes
     WHERE code_hash = $1
       AND consumed_at IS NULL
       AND expires_at > now()
       AND ($2::text IS NULL OR redirect_uri = $2)
     LIMIT 1";
pub const USE: &str = "UPDATE identity_ucp_oauth_authorization_codes
     SET consumed_at = now()
     WHERE code_id = $1
       AND consumed_at IS NULL
     RETURNING code_id, client_id, platform_profile_url, redirect_uri, user_id,
               account_id, scopes, state, code_challenge, code_challenge_method, expires_at, created_at";
/// `readSignInClock`, in whole milliseconds as `Date` keeps it.
const CLOCK: &str = "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now";
const GRANT: &str = "INSERT INTO identity_linked_platform_authorizations (
           authorization_id, platform_profile_url, client_id, user_id, account_id, scopes, status,
           access_token_hash, refresh_token_hash, access_token_expires_at, refresh_token_expires_at,
           absolute_expires_at, granted_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6::jsonb, 'active', $7, $8,
           LEAST($9::timestamptz, COALESCE($11::timestamptz, $9::timestamptz)),
           LEAST($10::timestamptz, COALESCE($11::timestamptz, $10::timestamptz)),
           $11::timestamptz, $12::timestamptz, now()
         )
         RETURNING authorization_id, access_token_expires_at";

fn invalid(error: &str, why: &str) -> Answer {
    refused(StatusCode::BAD_REQUEST, error, why)
}

/// `pkceS256`
fn challenge_of(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier))
}

/// `consumeAuthorizationCode`. Of several with one code, one has it.
async fn used(
    auth: &Pool,
    sent: &Fields,
    code: &str,
    verifier: &str,
) -> Result<Option<Fields>, Failed> {
    let hash = hashed(code);
    let binds = [Bind::Text(&hash), Bind::Maybe(text(sent, "redirect_uri"))];
    let Some(held) = rows::all(auth, HELD, &binds).await?.into_iter().next() else {
        return Ok(None);
    };
    // A client that does not say who it is still has to know what the code was asked for with.
    let is_its_own = text(sent, "client_id").is_none_or(|client| held["client_id"] == client);
    let is_proven = held["code_challenge_method"] == "S256"
        && held["code_challenge"] == challenge_of(verifier).as_str();
    if !is_its_own || !is_proven {
        return Ok(None);
    }
    let id = [Bind::Text(column(&held, "code_id")?)];
    Ok(rows::all(auth, USE, &id).await?.into_iter().next())
}

/// `grant`. Nobody relies on a grant there was not until now, so nobody is asked to stop.
async fn grant(identity: &Pool, params: &[Param<'_>]) -> Result<Fields, Failed> {
    let mut session = identity.session().await?;
    session.begin().await?;
    session.batch(&BRIEFLY.join("; ")).await?;
    let made = session.query(GRANT, params).await?;
    let made = made.first().map(node_row).transpose();
    let made = made.ok().flatten().ok_or_else(rows::unread)?;
    session.commit().await?;
    Ok(made)
}

pub async fn exchange(of: &AgentAuthorizations, sent: &Fields) -> Result<Answer, Failed> {
    let Some(code) = text(sent, "code") else {
        return Ok(invalid("invalid_request", "code is required."));
    };
    let Some(verifier) = text(sent, "code_verifier") else {
        return Ok(invalid("invalid_request", "code_verifier is required."));
    };
    let lifetimes = of.lifetimes()?;
    let gone = || {
        Ok(invalid(
            "invalid_grant",
            "Authorization code is invalid or expired.",
        ))
    };
    let Some(bound) = used(&of.auth, sent, code, verifier).await? else {
        return gone();
    };
    let (access, refresh) = (opaque("ucp_at")?, opaque("ucp_rt")?);
    // By the clock a first proof is recorded by, because the proof ends the grants made up to it.
    let mut clock = of.auth.session().await?;
    let now: f64 = at(
        clock
            .query(CLOCK, &[])
            .await?
            .first()
            .ok_or_else(rows::unread)?,
        0,
    )?;
    drop(clock);
    let now = now as i64;
    let after = |ms: i64| time::iso(now + ms).ok_or_else(rows::unread);
    let scopes = grants::scopes(&bound["scopes"]);
    let ends = operates(&scopes).then(|| after(OPERATING_MS)).transpose()?;
    let mut kept: Vec<String> = scopes.iter().map(|&scope| scope.to_owned()).collect();
    js::sort(&mut kept);
    let (id, kept) = (create_id("lpa"), json!(kept).to_string());
    let (user, account) = (column(&bound, "user_id")?, column(&bound, "account_id")?);
    let hash = hashed(&refresh);
    let (access_ends, refresh_ends) = (after(lifetimes.access_ms)?, after(lifetimes.refresh_ms)?);
    let (profile, client) = (
        column(&bound, "platform_profile_url")?,
        column(&bound, "client_id")?,
    );
    let (access_hash, granted_at) = (hashed(&access), after(0)?);
    let params: [Param<'_>; 12] = [
        (&id, Type::TEXT),
        (&profile, Type::TEXT),
        (&client, Type::TEXT),
        (&user, Type::TEXT),
        (&account, Type::TEXT),
        (&kept, Type::TEXT),
        (&access_hash, Type::TEXT),
        (&hash, Type::TEXT),
        (&access_ends, Type::TEXT),
        (&refresh_ends, Type::TEXT),
        (&ends, Type::TEXT),
        (&granted_at, Type::TEXT),
    ];
    let made = grant(&of.identity, &params).await?;
    // The first proof deletes unused codes and ends the grants it finds. One recorded between this code's
    // use and the grant found neither, so the grant is taken back here, before anybody holds its tokens.
    let ended = [Bind::Text(user), Bind::Maybe(bound["created_at"].as_str())];
    if !rows::all(&of.auth, ENDED, &ended).await?.is_empty() {
        ending::taken_back(of, account, &id, &hash).await?;
        return gone();
    }
    given(&made, now, &access, &refresh, &scopes)
}

#[cfg(test)]
mod tests {
    use super::challenge_of;

    /// The example of RFC 7636, appendix B.
    #[test]
    fn a_challenge_is_the_hash_of_its_verifier() {
        assert_eq!(
            challenge_of("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }
}
