//! `POST /token`: who counts it, and new tokens for a refresh token (`refreshAccessToken`). codes.rs has
//! those for a code.

use crate::{
    AgentAuthorizations, Fields,
    clients::{BY_CODE, BY_REFRESH, text},
    codes, form,
    grants::{self, column, now_ms},
    hashed, opaque, refused,
    revocation::is_activated,
};
use chase_sets_api_mounts::{Answer, Call, Failed, rows};
use chase_sets_event_store::{Param, Session, Type, column as at, room};
use chase_sets_identity_api::for_auth::{close, delegation, drive};
use chase_sets_owner_writes::{Failure, Status};
use chase_sets_projection_runner::{
    postgres::row::node_row,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::json;

/// `delegationTransaction`
pub const BRIEFLY: [&str; 2] = [
    "SET LOCAL lock_timeout = '2s'",
    "SET LOCAL statement_timeout = '5s'",
];
/// One at the most, because no two grants have the same token.
pub const FOUND: &str = "SELECT authorization_id FROM identity_linked_platform_authorizations WHERE refresh_token_hash = $1 AND status = 'active' AND refresh_token_expires_at > now()";
/// `rotateRefreshToken`. No token lasts longer than its grant.
const ROTATE: &str = "UPDATE identity_linked_platform_authorizations
         SET access_token_hash = $2,
             refresh_token_hash = $3,
             access_token_expires_at = LEAST($4::timestamptz, COALESCE(absolute_expires_at, $4::timestamptz)),
             refresh_token_expires_at = LEAST($5::timestamptz, COALESCE(absolute_expires_at, $5::timestamptz)),
             last_refreshed_at = $6::timestamptz,
             refresh_token_rotated_at = $6::timestamptz,
             updated_at = now()
         WHERE refresh_token_hash = $1
           AND authorization_id = $7
           AND status = 'active'
           AND refresh_token_expires_at IS NOT NULL
           AND refresh_token_expires_at > now()
         RETURNING scopes, access_token_expires_at";

/// The hashes of the tokens, the one that was sent first, and the times of the new ones.
struct Rotation {
    old: String,
    access: String,
    refresh: String,
    access_ends: String,
    refresh_ends: String,
    now: String,
}

enum Tried {
    /// The grant as it is now, or none that has this token.
    Done(Option<Fields>),
    /// Nothing is changed but that the key is closing.
    Closing(String),
}

fn failed(failure: Failure) -> Failed {
    Failed(failure.to_string())
}

/// One transaction (`attempt`). Whoever acts on the grant elsewhere stops before it changes.
async fn try_once(of: &AgentAuthorizations, by: &Rotation) -> Result<Tried, Failed> {
    let mut session = of.identity.session().await?;
    session.begin().await?;
    session.batch(&BRIEFLY.join("; ")).await?;
    let found = session.query(FOUND, &[(&by.old, Type::TEXT)]).await?;
    let Some(row) = found.first() else {
        session.rollback().await?;
        return Ok(Tried::Done(None));
    };
    let id: String = at(row, 0)?;
    let key = delegation(&id);
    let is_closed = close(&of.identity, &mut session, &key).await;
    if !is_closed.map_err(failed)? {
        session.commit().await?;
        return Ok(Tried::Closing(key));
    }
    let row = rotate(&mut session, by, &id).await?;
    session.commit().await?;
    Ok(Tried::Done(row))
}

async fn rotate(session: &mut Session, by: &Rotation, id: &str) -> Result<Option<Fields>, Failed> {
    let params: [Param<'_>; 7] = [
        (&by.old, Type::TEXT),
        (&by.access, Type::TEXT),
        (&by.refresh, Type::TEXT),
        (&by.access_ends, Type::TEXT),
        (&by.refresh_ends, Type::TEXT),
        (&by.now, Type::TEXT),
        (&id, Type::TEXT),
    ];
    let rows = session.query(ROTATE, &params).await?;
    let row = rows.first().map(node_row).transpose();
    row.map_err(|_| rows::unread())
}

/// Another store still has to close the grant. It is asked again with the next try.
fn waits(why: &str) -> Answer {
    let why = format!("Configuration epoch: Identity delegation writer {why}");
    Answer::error(StatusCode::CONFLICT, "conflict", &why)
}

/// Two tries at the most, and between them the other stores are asked to close the key.
async fn rotated(
    of: &AgentAuthorizations,
    by: &Rotation,
) -> Result<Result<Option<Fields>, Answer>, Failed> {
    let key = match try_once(of, by).await? {
        Tried::Done(grant) => return Ok(Ok(grant)),
        Tried::Closing(key) => key,
    };
    let closure = drive(&of.identity, &of.marketplace, &key).await;
    let closure = closure.map_err(failed)?;
    if !closure.pending.is_empty() {
        let status = match closure.status {
            Status::Open => "OPEN",
            Status::Pending => "PENDING",
            Status::Blocked => "BLOCKED",
        };
        return Ok(Err(waits(&format!("{status}: {key}; retry after closure"))));
    }
    Ok(match try_once(of, by).await? {
        Tried::Done(grant) => Ok(grant),
        Tried::Closing(_) => Err(waits("PENDING: closure changed during retry")),
    })
}

pub async fn token(of: &AgentAuthorizations, call: Call) -> Result<Answer, Failed> {
    room::changes_only_databases();
    let invalid = |error, why| Ok(refused(StatusCode::BAD_REQUEST, error, why));
    let whom = call.address();
    let sent = match form(call).await {
        Ok(sent) => sent,
        Err(unread) => return Ok(unread),
    };
    let asked = text(&sent, "grant_type");
    if asked == Some(BY_CODE) && !is_activated(&mut of.identity.session().await?).await? {
        // The grant it makes may have to end again, which is the TypeScript API's until ends are recorded.
        // It counts the request, where this host counts too.
        return Ok(Answer::relayed());
    }
    if let Some(refused) = of.limits.token.refuses(&of.auth, &whom).await? {
        return Ok(refused);
    }
    match asked {
        Some(BY_CODE) => return codes::exchange(of, &sent).await,
        Some(BY_REFRESH) => {}
        _ => {
            return invalid(
                "unsupported_grant_type",
                "UCP identity linking supports authorization_code and refresh_token.",
            );
        }
    }
    let Some(old) = text(&sent, "refresh_token") else {
        return invalid("invalid_request", "refresh_token is required.");
    };
    let (access, refresh) = (opaque("ucp_at")?, opaque("ucp_rt")?);
    let lifetimes = of.lifetimes()?;
    let now = now_ms();
    let after = |ms: i64| time::iso(now + ms).ok_or_else(rows::unread);
    let by = Rotation {
        old: hashed(old),
        access: hashed(&access),
        refresh: hashed(&refresh),
        access_ends: after(lifetimes.access_ms)?,
        refresh_ends: after(lifetimes.refresh_ms)?,
        now: after(0)?,
    };
    let grant = match rotated(of, &by).await? {
        Ok(Some(grant)) => grant,
        Ok(None) => return invalid("invalid_grant", "Refresh token is invalid or expired."),
        Err(waits) => return Ok(waits),
    };
    let scopes = grants::scopes(&grant["scopes"]);
    if scopes.is_empty() {
        return invalid(
            "invalid_grant",
            "No supported scopes remain. Reconnect the agent.",
        );
    }
    given(&grant, now, &access, &refresh, &scopes)
}

/// What the platform is told of its new tokens, once.
pub fn given(
    grant: &Fields,
    now: i64,
    access: &str,
    refresh: &str,
    scopes: &[&str],
) -> Result<Answer, Failed> {
    let Parsed::Ms(ends) = time::parse(column(grant, "access_token_expires_at")?) else {
        return Err(rows::unread());
    };
    Ok(Answer::ok(json!({
        "access_token": access,
        "token_type": "Bearer",
        "expires_in": (ends - now).div_euclid(1000).max(0),
        "refresh_token": refresh,
        "scope": scopes.join(" "),
    })))
}
