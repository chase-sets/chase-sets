//! What an extension is given and asks with, which is Auth's: `connector-oauth.ts`. Every secret is random and
//! only its SHA-256 is kept.

use super::{
    Refusal, finish,
    said::{self, Asked, Fields},
    unavailable,
};
use crate::{Row, column, millis, read_on, text};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::{
    hashed,
    oauth::{ENDED, Lifetimes, opaque},
};
use chase_sets_event_store::{Param, Pool, Session, Type, now};
use chase_sets_projection_runner::time;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

/// Where an extension may be sent back to: the seller's, and the one the platform's operators use.
pub const REDIRECTS: [&str; 2] = [
    "https://ebnhngdhefamkdjajldafonajgkadfhh.chromiumapp.org/ucp/oauth/callback",
    "https://ghemdloifdkoadnapmigabiekchlholm.chromiumapp.org/ucp/oauth/callback",
];
/// `CHANNEL_CONNECTOR_SCOPE_FAMILY`
pub const SCOPES: &str =
    "channel-connector:claim channel-connector:report channel-connector:ingest";

pub const REGISTER: &str = "INSERT INTO auth_connector_clients (client_id, redirect_uri, created_at) VALUES ($1, $2, $3::timestamptz)";
pub const REGISTERED: &str = "SELECT redirect_uri FROM auth_connector_clients WHERE client_id = $1";
pub const BY_ID: &str = "SELECT * FROM auth_connector_grants WHERE grant_id = $1";
pub const BY_ACCESS: &str = "SELECT * FROM auth_connector_grants WHERE access_hash = $1";
pub const BY_CODE: &str = "SELECT * FROM auth_connector_grants WHERE code_hash = $1 FOR UPDATE";
pub const BY_REFRESH: &str =
    "SELECT * FROM auth_connector_grants WHERE refresh_hash = $1 FOR UPDATE";
pub const GRANT: &str = "INSERT INTO auth_connector_grants
        (grant_id, connection_id, account_id, pairing_id, user_id, client_id, revision, expires_at,
         code_hash, code_challenge, code_expires_at, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,1,$7::timestamptz,$8,$9,$10::timestamptz,$11::timestamptz)
        ON CONFLICT DO NOTHING RETURNING grant_id";
pub const ROTATE: &str = "UPDATE auth_connector_grants SET code_hash = NULL, access_hash = $1,
          access_expires_at = $2::timestamptz, refresh_hash = $3, expires_at = $4::timestamptz, revision = revision + 1
          WHERE grant_id = $5 AND revision = $6 AND revoked_at IS NULL RETURNING grant_id";
pub const END: &str =
    "UPDATE auth_connector_grants SET revoked_at = $5::timestamptz, revision = revision + 1,
        code_hash = NULL, access_hash = NULL, refresh_hash = NULL
        WHERE connection_id = $1 AND account_id = $2 AND pairing_id = $3 AND user_id = $4 AND revoked_at IS NULL";

/// Milliseconds since 1970.
pub fn now_ms() -> Result<i64, Failed> {
    millis(&now())
}

/// So many milliseconds after a time, as `toISOString` writes it.
pub fn after(at: i64, ms: i64) -> Result<String, Failed> {
    time::iso(at + ms).ok_or_else(rows::unread)
}

/// `randomUUID`
pub fn uuid() -> Result<String, Failed> {
    let mut bytes: [u8; 16] = random()?;
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let part = |from: usize, to: usize| &hex[from..to];
    let parts = [
        part(0, 8),
        part(8, 12),
        part(12, 16),
        part(16, 20),
        part(20, 32),
    ];
    Ok(parts.join("-"))
}

pub fn random<const N: usize>() -> Result<[u8; N], Failed> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|_| Failed("no randomness".into()))?;
    Ok(bytes)
}

/// Whose extension a grant lets in, and to what.
#[derive(Clone, Copy)]
pub struct Binding<'a> {
    pub connection: &'a str,
    pub account: &'a str,
    pub pairing: &'a str,
    pub user: &'a str,
}

/// A grant as Auth has it.
pub struct Grant(Row);

impl Grant {
    pub fn id(&self) -> Result<&str, Failed> {
        text(&self.0, "grant_id")
    }

    pub fn binding(&self) -> Result<Binding<'_>, Failed> {
        Ok(Binding {
            connection: text(&self.0, "connection_id")?,
            account: text(&self.0, "account_id")?,
            pairing: text(&self.0, "pairing_id")?,
            user: text(&self.0, "user_id")?,
        })
    }

    /// Whether a time that may not be set is still to come.
    fn lasts(&self, name: &str, now: i64) -> Result<bool, Failed> {
        let ends = column(&self.0, name)?.as_str();
        let ends = ends.map(millis).transpose()?;
        Ok(ends.is_some_and(|ends| ends > now))
    }

    /// Until when its access token lets in.
    pub fn access_ends(&self) -> Result<i64, Failed> {
        millis(text(&self.0, "access_expires_at")?)
    }

    pub fn is_valid(&self, now: i64) -> Result<bool, Failed> {
        Ok(column(&self.0, "revoked_at")?.is_null() && self.lasts("expires_at", now)?)
    }

    /// Every change of a grant raises it, also new tokens.
    pub fn revision(&self) -> Result<i32, Failed> {
        let revision = column(&self.0, "revision")?.as_i64();
        let revision = revision.and_then(|revision| i32::try_from(revision).ok());
        revision.ok_or_else(rows::unread)
    }
}

async fn one(db: &mut Session, sql: &str, by: &str) -> Result<Option<Grant>, Failed> {
    let rows = read_on(db, sql, &[(&by, Type::TEXT)]).await?;
    Ok(rows.into_iter().next().map(Grant))
}

/// `readGrant`
pub async fn by_id(db: &mut Session, id: &str) -> Result<Option<Grant>, Failed> {
    one(db, BY_ID, id).await
}

/// `readTokenGrant`: the grant an access token is of, if that has not ended. Of use as `resolveTokenToRevoke`: the
/// token itself may have expired, so this lets nobody read or send anything.
pub async fn to_end(auth: &mut Session, token: &str) -> Result<Option<Grant>, Failed> {
    if !token.starts_with("cc_at_") {
        return Ok(None);
    }
    let grant = one(auth, BY_ACCESS, &hashed(token)).await?;
    match grant {
        Some(grant) if grant.is_valid(now_ms()?)? => Ok(Some(grant)),
        _ => Ok(None),
    }
}

/// `resolveToken`: the grant an access token stands for now.
pub async fn by_access(auth: &mut Session, token: &str) -> Result<Option<Grant>, Failed> {
    match to_end(auth, token).await? {
        Some(grant) if grant.lasts("access_expires_at", now_ms()?)? => Ok(Some(grant)),
        _ => Ok(None),
    }
}

/// `revokePairing`. Doing so twice changes nothing.
pub async fn end(db: &mut Session, of: Binding<'_>) -> Result<(), Failed> {
    let params: [Param<'_>; 5] = [
        (&of.connection, Type::TEXT),
        (&of.account, Type::TEXT),
        (&of.pairing, Type::TEXT),
        (&of.user, Type::TEXT),
        (&now(), Type::TEXT),
    ];
    db.execute(END, &params).await?;
    Ok(())
}

/// `register`: an extension says where it is sent back to, and is given a name.
pub async fn register(auth: &Pool, sent: Value) -> Result<Value, Refusal> {
    let keys = ["redirect_uri", "scope", "token_endpoint_auth_method"];
    let sent = said::record(sent, &keys)?;
    let redirect = said::redirect(&sent)?;
    let is_ours = REDIRECTS.contains(&redirect)
        && sent.get("scope") == Some(&SCOPES.into())
        && sent.get("token_endpoint_auth_method") == Some(&"none".into());
    if !is_ours {
        return Err(Refusal::InvalidRequest);
    }
    let client = format!("cc_client_{}", uuid()?);
    let at = now();
    let binds = [Bind::Text(&client), Bind::Text(redirect), Bind::Text(&at)];
    rows::all(auth, REGISTER, &binds).await?;
    Ok(json!({
        "client_id": client,
        "redirect_uri": redirect,
        "scope": SCOPES,
        "token_endpoint_auth_method": "none",
    }))
}

/// `validateAuthorization`: whether one of ours asks, from where it said it would.
pub async fn validate(auth: &Pool, asked: &Asked) -> Result<(), Refusal> {
    let client = said::plain(&asked.client)?;
    let is_whole = REDIRECTS.contains(&&*asked.redirect)
        && said::is_challenge(&asked.challenge)
        && asked.method == "S256";
    if !is_whole {
        return Err(Refusal::InvalidRequest);
    }
    let found = rows::all(auth, REGISTERED, &[Bind::Text(client)]).await?;
    let is_its_own = match found.first() {
        Some(row) => text(row, "redirect_uri")? == asked.redirect,
        None => false,
    };
    is_its_own.then_some(()).ok_or(Refusal::InvalidRequest)
}

/// `authorize`: the grant of a pairing, and the code its first tokens are given for.
pub async fn authorize(
    db: &mut Session,
    asked: &Asked,
    of: Binding<'_>,
    signed_in_at: Option<&str>,
    lifetimes: Lifetimes,
) -> Result<(String, String), Refusal> {
    let code = opaque("cc_code")?;
    let id = format!("cc_grant_{}", uuid()?);
    let at = now_ms()?;
    let params: [Param<'_>; 11] = [
        (&id, Type::TEXT),
        (&of.connection, Type::TEXT),
        (&of.account, Type::TEXT),
        (&of.pairing, Type::TEXT),
        (&of.user, Type::TEXT),
        (&asked.client, Type::TEXT),
        (&after(at, lifetimes.refresh_ms)?, Type::TEXT),
        (&hashed(&code), Type::TEXT),
        (&asked.challenge, Type::TEXT),
        (&after(at, lifetimes.code_ms)?, Type::TEXT),
        (&after(at, 0)?, Type::TEXT),
    ];
    if db.query(GRANT, &params).await?.len() != 1 {
        return Err(Refusal::InvalidCredential);
    }
    // A first proof ends the grants it finds. One recorded before this grant was stored is found here.
    let since: [Param<'_>; 2] = [(&of.user, Type::TEXT), (&signed_in_at, Type::TEXT)];
    if !db.query(ENDED, &since).await?.is_empty() {
        end(db, of).await?;
        return Err(Refusal::InvalidCredential);
    }
    Ok((id, code))
}

/// What an extension shows for new tokens.
#[derive(Debug, Eq, PartialEq)]
pub enum By<'a> {
    Refresh(&'a str),
    Code {
        code: &'a str,
        verifier: &'a str,
        redirect: &'a str,
    },
}

const EXCHANGE: [&str; 6] = [
    "grant_type",
    "client_id",
    "redirect_uri",
    "code",
    "code_verifier",
    "refresh_token",
];

/// An exchange, looked at before anything is asked.
pub struct Exchange(Fields);

impl Exchange {
    pub fn of(sent: Value) -> Result<Self, Refusal> {
        let exchange = Self(said::record(sent, &EXCHANGE)?);
        exchange.read()?;
        Ok(exchange)
    }

    /// The client, and what it shows.
    pub fn read(&self) -> Result<(&str, By<'_>), Refusal> {
        let sent = &self.0;
        let client = said::string(sent, "client_id")?;
        let kind = sent.get("grant_type").and_then(Value::as_str);
        let says = |name: &str| sent.contains_key(name);
        let by = match kind {
            Some("refresh_token")
                if !["code", "code_verifier", "redirect_uri"]
                    .into_iter()
                    .any(says) =>
            {
                By::Refresh(said::string(sent, "refresh_token")?)
            }
            Some("authorization_code") if !says("refresh_token") => By::Code {
                code: said::string(sent, "code")?,
                verifier: said::verifier(sent)?,
                redirect: said::redirect(sent)?,
            },
            _ => return Err(Refusal::InvalidRequest),
        };
        Ok((client, by))
    }
}

/// How long the rest of an exchange may have taken before Auth is asked for new tokens. The extension waits 30 seconds,
/// and tokens that nobody waits for any more would only end the ones it has.
const IN_TIME: Duration = Duration::from_secs(20);
const QUICKLY: &str = "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '5s'";

/// Whether an exchange may be read only, or is made now.
#[derive(Clone, Copy, Eq, PartialEq)]
enum For {
    Looking,
    Changing,
}

/// The grant an exchange is for, if what it shows is good now. Nothing is changed, so it stays good.
pub async fn shown(auth: &Pool, exchange: &Exchange) -> Result<Grant, Refusal> {
    let mut db = auth.session().await?;
    Ok(good(&mut db, exchange, For::Looking).await?.0)
}

/// `exchange`: new tokens for a code or a refresh token, which is good only once. What it answers is
/// committed, so whoever fails after it has cost the extension its access.
pub async fn exchange(
    auth: &Pool,
    exchange: &Exchange,
    lifetimes: Lifetimes,
    begun: Instant,
) -> Result<Value, Refusal> {
    let mut db = auth.session().await?;
    if begun.elapsed() > IN_TIME {
        return Err(unavailable("too late for new tokens"));
    }
    db.begin().await?;
    let done = rotated(&mut db, exchange, lifetimes).await;
    finish(db, done).await
}

async fn good(db: &mut Session, exchange: &Exchange, what: For) -> Result<(Grant, i64), Refusal> {
    let (client, by) = exchange.read()?;
    let (sql, secret) = match by {
        By::Refresh(token) => (BY_REFRESH, token),
        By::Code { code, .. } => (BY_CODE, code),
    };
    let sql = match what {
        For::Looking => sql.trim_end_matches(" FOR UPDATE"),
        For::Changing => sql,
    };
    let grant = one(db, sql, &hashed(secret)).await?;
    let grant = grant.ok_or(Refusal::InvalidCredential)?;
    let now = now_ms()?;
    if !grant.is_valid(now)? || text(&grant.0, "client_id")? != client {
        return Err(Refusal::InvalidCredential);
    }
    if let By::Code {
        verifier, redirect, ..
    } = by
    {
        let found = read_on(db, REGISTERED, &[(&client, Type::TEXT)]).await?;
        let is_its_own = match found.first() {
            Some(row) => text(row, "redirect_uri")? == redirect,
            None => false,
        };
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier));
        let is_theirs = is_its_own
            && grant.lasts("code_expires_at", now)?
            && text(&grant.0, "code_challenge")? == challenge;
        if !is_theirs {
            return Err(Refusal::InvalidCredential);
        }
    }
    Ok((grant, now))
}

async fn rotated(
    db: &mut Session,
    exchange: &Exchange,
    lifetimes: Lifetimes,
) -> Result<Value, Refusal> {
    db.batch(QUICKLY).await?;
    let (grant, now) = good(db, exchange, For::Changing).await?;
    let (access, refresh) = (opaque("cc_at")?, opaque("cc_rt")?);
    let params: [Param<'_>; 6] = [
        (&hashed(&access), Type::TEXT),
        (&after(now, lifetimes.access_ms)?, Type::TEXT),
        (&hashed(&refresh), Type::TEXT),
        (&after(now, lifetimes.refresh_ms)?, Type::TEXT),
        (&grant.id()?, Type::TEXT),
        (&grant.revision()?, Type::INT4),
    ];
    if db.query(ROTATE, &params).await?.len() != 1 {
        return Err(Refusal::InvalidCredential);
    }
    Ok(json!({
        "access_token": access,
        "refresh_token": refresh,
        "token_type": "Bearer",
        "expires_in": seconds(lifetimes.access_ms),
        "scope": SCOPES,
    }))
}

/// Milliseconds as the seconds a JavaScript number has for them.
fn seconds(ms: i64) -> Value {
    if ms % 1000 == 0 {
        return (ms / 1000).into();
    }
    (ms as f64 / 1000.0).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_exchange_shows_one_thing() {
        let code = json!({
            "grant_type": "authorization_code",
            "client_id": "c",
            "redirect_uri": REDIRECTS[0],
            "code": "cc_code_1",
            "code_verifier": "v".repeat(43),
        });
        let refresh =
            json!({ "grant_type": "refresh_token", "client_id": "c", "refresh_token": "r" });
        let read = Exchange::of(refresh.clone()).unwrap();
        assert_eq!(read.read(), Ok(("c", By::Refresh("r"))));
        assert!(matches!(
            Exchange::of(code.clone()).unwrap().read(),
            Ok((
                "c",
                By::Code {
                    code: "cc_code_1",
                    ..
                }
            ))
        ));
        // A member that says nothing is one all the same.
        for (from, name, value) in [
            (&refresh, "code", json!(null)),
            (&refresh, "redirect_uri", json!(REDIRECTS[0])),
            (&refresh, "refresh_token", json!(null)),
            (&refresh, "client_id", json!("a b")),
            (&refresh, "grant_type", json!("password")),
            (&refresh, "scope", json!(SCOPES)),
            (&code, "refresh_token", json!(null)),
            (&code, "code_verifier", json!("short")),
            (&code, "redirect_uri", json!("nowhere")),
        ] {
            let mut sent = from.clone();
            sent[name] = value;
            let refused = Exchange::of(sent.clone()).err();
            assert_eq!(refused, Some(Refusal::InvalidRequest), "{sent}");
        }
    }

    #[test]
    fn a_grant_lasts_until_its_time_or_its_end() {
        let now = 1_782_900_000_000;
        let of = |revoked: Value, expires: &str| {
            let row = json!({ "revoked_at": revoked, "expires_at": expires });
            Grant(row.as_object().unwrap().clone()).is_valid(now)
        };
        assert_eq!(of(json!(null), "2026-07-01T10:00:00.001Z"), Ok(true));
        assert_eq!(of(json!(null), "2026-07-01T10:00:00.000Z"), Ok(false));
        let ended = json!("2026-07-01T09:00:00.000Z");
        assert_eq!(of(ended, "2026-07-01T10:00:00.001Z"), Ok(false));
    }

    #[test]
    fn an_id_is_a_random_uuid() {
        let id = uuid().unwrap();
        let lengths: Vec<usize> = id.split('-').map(str::len).collect();
        assert_eq!(lengths, [8, 4, 4, 4, 12], "{id}");
        assert_eq!(&id[14..15], "4", "{id}");
        assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"), "{id}");
        assert_ne!(id, uuid().unwrap());
    }

    #[test]
    fn seconds_are_whole_where_they_can_be() {
        assert_eq!(seconds(3_600_000).to_string(), "3600");
        assert_eq!(seconds(300_500).to_string(), "300.5");
    }
}
