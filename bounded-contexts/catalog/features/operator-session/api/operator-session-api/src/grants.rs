//! The grants themselves. A grant is told once, to who makes it, and only its SHA-256 is kept.

use crate::{Refused, forbidden, turn::lost};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{Acting, Call, Caller, Limiter};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type, column};
use chase_sets_projection_runner::postgres::row::node_row;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub const LAST: &str = "SELECT id, created_at, last_used_at, idle_expires_at, (revoked_at IS NULL AND clock_timestamp() < idle_expires_at) AS active
                 FROM catalog_operator_session_grants ORDER BY (revoked_at IS NULL) DESC, created_at DESC, id DESC LIMIT 1";
pub const END_ALL: &str = "UPDATE catalog_operator_session_grants SET revoked_at = clock_timestamp(), revoke_reason = $1 WHERE revoked_at IS NULL";
/// The id is sent as a text.
pub const ADD: &str = "WITH instant AS (SELECT clock_timestamp() AS t)
                 INSERT INTO catalog_operator_session_grants
                   (id, token_hash, creator_user_id, creator_membership_id, created_at, last_used_at, idle_expires_at)
                 SELECT $1::uuid, $2, $3, $4, t, t, t + interval '30 days' FROM instant RETURNING idle_expires_at";
/// As are the ids here.
pub const UNENDED: &str = "SELECT id::text FROM catalog_operator_session_grants WHERE token_hash = $1 AND revoked_at IS NULL";
pub const FIND: &str = "SELECT id::text FROM catalog_operator_session_grants WHERE token_hash = $1 AND revoked_at IS NULL AND clock_timestamp() < idle_expires_at";
pub const END_ONE: &str = "UPDATE catalog_operator_session_grants SET revoked_at = clock_timestamp(), revoke_reason = 'unpair'
               WHERE id = $1::uuid AND token_hash = $2 AND revoked_at IS NULL AND clock_timestamp() < idle_expires_at RETURNING id";

const LENGTH: usize = 43;

/// The SHA-256 of a grant.
pub struct Hash(pub [u8; 32]);

impl Hash {
    fn of(grant: &str) -> Self {
        Self(Sha256::digest(grant).into())
    }
}

/// `readGrantBearer`: the grant a request brings, by its hash.
pub fn sent(call: &Call) -> Option<Hash> {
    let header = call.header("authorization")?;
    let grant = header.strip_prefix("Bearer ")?;
    let is_grant = grant.len() == LENGTH
        && grant
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte));
    is_grant.then(|| Hash::of(grant))
}

pub async fn first(
    turn: &mut Session,
    sql: &str,
    params: &[Param<'_>],
) -> Result<Option<Map<String, Value>>, Refused> {
    let rows = turn.query(sql, params).await.map_err(lost)?;
    let row = rows.first().map(node_row).transpose();
    row.map_err(|_| lost(DbError::Column))
}

/// The grant that is there, or the last one that was. The rest is what the TypeScript API says of a
/// provider's session, of which none is kept.
pub async fn told(turn: &mut Session) -> Result<Value, Refused> {
    // The id, which is told to nobody, is of no type the row's reader knows.
    let sql =
        format!("SELECT created_at, last_used_at, idle_expires_at, active FROM ({LAST}) AS last");
    let grant = first(turn, &sql, &[]).await?.map(|row| {
        json!({
            "active": row["active"],
            "createdAt": row["created_at"],
            "idleExpiresAt": row["idle_expires_at"],
            "lastUsedAt": row["last_used_at"],
        })
    });
    Ok(json!({
        "revision": 0,
        "storedAt": null,
        "browserExpiresAt": null,
        "custodyAvailable": false,
        "grant": grant,
    }))
}

async fn end_all(turn: &mut Session, why: &str) -> Result<(), Refused> {
    let ended = turn.execute(END_ALL, &[(&why, Type::TEXT)]).await;
    ended.map(drop).map_err(lost)
}

pub async fn end(turn: &mut Session) -> Result<Value, Refused> {
    end_all(turn, "disconnect").await?;
    Ok(json!({ "outcome": "cleared", "revision": 0 }))
}

/// A new grant in place of the one there is. Whether its maker operates the platform is asked of
/// Identity just before, while nobody else can make one. If Identity can't say, the one there is stays.
pub async fn make(
    turn: &mut Session,
    identity: &Pool,
    caller: &Caller,
    acting: &Acting,
) -> Result<Value, Refused> {
    let member = &acting.membership_id;
    match chase_sets_identity_api::is_operator(identity, caller, member).await {
        Ok(Some(true)) => {}
        Ok(Some(false)) => return Err(forbidden()),
        Ok(None) => return Err(Refused::no_authority("nothing is stored of the membership")),
        Err(_) => return Err(Refused::no_authority("the membership cannot be read")),
    }
    let grant = BASE64_URL_SAFE_NO_PAD.encode(random::<32>()?);
    let (id, hash) = (uuid(random()?), Hash::of(&grant));
    end_all(turn, "replaced").await?;
    let params: [Param<'_>; 4] = [
        (&id, Type::TEXT),
        (&hash.0.as_slice(), Type::BYTEA),
        (&caller.user_id, Type::TEXT),
        (member, Type::TEXT),
    ];
    let added = first(turn, ADD, &params).await?;
    let ends = added.ok_or_else(|| lost(DbError::Column))?;
    Ok(json!({ "grant": grant, "idleExpiresAt": ends["idle_expires_at"] }))
}

/// `requireUnendedGrant`: refuses a grant that nobody has or that was ended, without the lock. One past its
/// idle time passes: whoever has the lock may be renewing it, so only [`FIND`] says that it ran out.
pub async fn unended(catalog: &Pool, own: &Hash) -> Result<(), Refused> {
    let mut session = catalog.session().await.map_err(lost)?;
    let found = session
        .query(UNENDED, &[(&own.0.as_slice(), Type::BYTEA)])
        .await;
    match found.map_err(lost)?.is_empty() {
        true => Err(Refused::no_grant()),
        false => Ok(()),
    }
}

/// Ends the grant the extension calls with.
pub async fn end_own(turn: &mut Session, own: &Hash, of_one: &Limiter) -> Result<Value, Refused> {
    let hash = own.0.as_slice();
    let hash: Param<'_> = (&hash, Type::BYTEA);
    let found = turn.query(FIND, &[(hash.0, hash.1.clone())]).await;
    let found = found.map_err(lost)?;
    let id: String = column(found.first().ok_or_else(Refused::no_grant)?, 0).map_err(lost)?;
    if let Some(seconds) = of_one.limited_as_made(&id) {
        return Err(Refused::limited(seconds));
    }
    let ended = turn.query(END_ONE, &[(&id, Type::TEXT), hash]).await;
    if ended.map_err(lost)?.is_empty() {
        return Err(Refused::no_grant());
    }
    Ok(json!({ "outcome": "revoked" }))
}

fn random<const LENGTH: usize>() -> Result<[u8; LENGTH], Refused> {
    let mut bytes = [0; LENGTH];
    getrandom::fill(&mut bytes).map_err(|_| Refused::unavailable("no randomness"))?;
    Ok(bytes)
}

/// `randomUUID`
fn uuid(mut bits: [u8; 16]) -> String {
    bits[6] = bits[6] & 0x0f | 0x40;
    bits[8] = bits[8] & 0x3f | 0x80;
    let hex = |part: &[u8]| -> String { part.iter().map(|byte| format!("{byte:02x}")).collect() };
    let parts = [
        &bits[..4],
        &bits[4..6],
        &bits[6..8],
        &bits[8..10],
        &bits[10..],
    ];
    parts.map(hex).join("-")
}
