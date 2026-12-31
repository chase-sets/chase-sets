//! Signing in with a passkey: `POST /passkeys/challenge` and `POST /passkeys/sign-in` of
//! `support/api-support/passkey-routes.ts`. `webauthn.rs` decides whether it is the passkey.

use crate::{
    changes::{Changes, Command, Ended, Evidence},
    choosing, member, passwords, secrets,
    sites::Site,
    starting::{Given, Lifetimes, Proven, is_unavailable},
    switched_off,
    webauthn::{self, Asked, Known},
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, create_id};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const INVALID: &str =
    "We couldn't start with that passkey. Check your email address and try again.";
pub const EXPIRED: &str = "Passkey challenge is invalid or expired.";
pub const UNKNOWN: &str = "Unknown passkey credential.";
pub const REFUSED: &str = "Passkey does not match the requested account.";

const METHOD: &str = "passkey";
/// `CHALLENGE_PURPOSES`
const PURPOSES: [&str; 2] = ["passkey-register", "passkey-sign-in"];
/// `MAX_EMAIL_LENGTH`, as JavaScript counts.
const LONGEST_EMAIL: usize = 320;

const BY_EMAIL: &str = "SELECT users.user_id FROM auth_identity_user_emails AS emails \
    INNER JOIN auth_identity_users AS users ON users.user_id = emails.user_id \
    WHERE emails.email = $1";
/// `insertChallenge`
const ASK: &str = "INSERT INTO identity_auth_challenges \
        (challenge_id, purpose, email, user_id, challenge_value, expires_at, created_at) \
    VALUES ($1, $2, $3, $4, $5, $6::text::timestamptz, now())";
/// `consumeChallenge`: whoever is first uses it up. `created_at` to the millisecond, as Node reads it.
const USE_UP: &str = "UPDATE identity_auth_challenges SET consumed_at = now() \
    WHERE challenge_id = $1 AND purpose = 'passkey-sign-in' AND challenge_value = $2 \
        AND consumed_at IS NULL AND expires_at > now() \
    RETURNING user_id, date_trunc('milliseconds', created_at)::text AS since";
/// `getPasskeyCredentialByExternalId`
const STORED: &str = "SELECT credential_id, user_id, public_key, sign_count \
    FROM identity_passkey_credentials WHERE external_credential_id = $1";
/// `updatePasskeySignCount`
const COUNT: &str = "UPDATE identity_passkey_credentials \
    SET sign_count = GREATEST(sign_count, $2), credential_device_type = $3, \
        credential_backed_up = $4, updated_at = now() \
    WHERE external_credential_id = $1";

/// Asks a browser to sign something nobody can know before. Whether anybody has the address is not told.
pub async fn ask(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    body: &Value,
) -> Result<Answer, Ended> {
    let db = changes.db;
    let email = body["email"].as_str();
    let purpose = body["purpose"].as_str();
    let purpose = purpose.filter(|purpose| PURPOSES.contains(purpose));
    let is_long = email.is_some_and(|email| email.encode_utf16().count() > LONGEST_EMAIL);
    let Some(purpose) = purpose.filter(|_| !is_long) else {
        return Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            INVALID,
        ));
    };
    let email = email.map(|email| js::trim(email).to_lowercase());
    let user = match email.as_deref().filter(|email| !email.is_empty()) {
        Some(email) => rows::all(db, BY_EMAIL, &[Bind::Text(email)]).await?,
        None => vec![],
    };
    let user = user
        .first()
        .map(|row| row["user_id"].as_str().ok_or_else(rows::unread));
    let user = user.transpose()?;
    let (id, challenge) = (create_id("cmd"), secrets::challenge());
    let expires_at = lifetimes.challenge_ends()?;
    let binds = [
        Bind::Text(&id),
        Bind::Text(purpose),
        Bind::Maybe(email.as_deref()),
        Bind::Maybe(user),
        Bind::Text(&challenge),
        Bind::Text(&expires_at),
    ];
    rows::all(db, ASK, &binds).await?;
    let told = json!({ "challengeId": id, "challenge": challenge });
    Ok(Answer::ok(told))
}

struct Stored {
    id: String,
    user: String,
    public_key: String,
    sign_count: i64,
}

impl Stored {
    async fn of(db: &Pool, external: &str) -> Result<Option<Self>, Failed> {
        let row = rows::all(db, STORED, &[Bind::Text(external)]).await?;
        let row = row.into_iter().next();
        let stored = row.map(|row| {
            let text = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
            Some(Self {
                id: text("credential_id")?,
                user: text("user_id")?,
                public_key: text("public_key")?,
                sign_count: row.get("sign_count")?.as_i64()?,
            })
        });
        stored
            .map(|stored| stored.ok_or_else(rows::unread))
            .transpose()
    }
}

/// `site` is the one the request is for, or none where another site's page sent it. `identity` is asked whether
/// passkeys were switched off.
pub async fn sign_in(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    (identity, site): (&Pool, Option<Site>),
    body: &Value,
) -> Result<Answer, Ended> {
    let db = changes.db;
    // Used up by itself and first, so that one challenge is never tried twice, whatever comes of it.
    let [id, challenge] = [member(body, "challengeId")?, member(body, "challenge")?];
    let asked = rows::all(db, USE_UP, &[Bind::Text(&id), Bind::Text(&challenge)]).await?;
    let Some(asked) = asked.first() else {
        return Ok(expired());
    };

    let response = body.get("webauthnResponse");
    let named = body["externalCredentialId"].as_str();
    let named = named.filter(|named| !named.is_empty()).map(str::to_owned);
    let external = named.or_else(|| {
        let response = webauthn::response(response)?;
        let id = response["id"].as_str().filter(|id| !id.is_empty());
        id.map(str::to_owned)
    });
    let Some(external) = external else {
        return Ok(refused("passkey_unknown", UNKNOWN));
    };
    let Some(passkey) = Stored::of(db, &external).await? else {
        return Ok(refused("passkey_unknown", UNKNOWN));
    };
    if asked["user_id"] != passkey.user {
        return Ok(refused("passkey_refused", REFUSED));
    }
    let used = site.and_then(|site| {
        let asked = Asked {
            challenge: &challenge,
            origin: &site.origin,
            host: &site.host,
        };
        let known = Known {
            id: &external,
            public_key: &passkey.public_key,
            sign_count: passkey.sign_count,
        };
        webauthn::passed("webauthn.get", webauthn::verify(response, asked, known))
    });
    let Some(used) = used else {
        return Ok(refused("passkey_refused", REFUSED));
    };
    if switched_off::is_off(identity, &passkey.user, METHOD).await? {
        return Ok(refused("passkey_refused", REFUSED));
    }
    if is_unavailable(changes.status(&passkey.user).await?.as_deref()) {
        return Ok(passwords::unavailable());
    }
    let count = i64::from(used.sign_count);
    let binds = [
        Bind::Text(&external),
        Bind::Whole(count),
        Bind::Text(used.device),
        Bind::Flag(used.is_backed_up),
    ];
    rows::all(db, COUNT, &binds).await?;

    let proven = Proven {
        evidence: Evidence {
            user: &passkey.user,
            since: asked["since"].as_str(),
            selection: None,
            settles: false,
        },
        method: METHOD,
        account: body["accountId"].as_str(),
        destination: None,
        memberships: None,
    };
    let given = changes.sign_in(lifetimes, proven).await?;

    // Whoever removes a passkey ends the sign-ins they can see. If that was while this one began, it ends itself.
    let still = Stored::of(db, &external).await?;
    if still.is_some_and(|now| now.id == passkey.id) {
        return Ok(Answer::ok(given.told()));
    }
    match given {
        Given::Session { id, .. } => {
            changes.carry_out(&id, Command::Revoke).await?;
        }
        Given::Choice { token, .. } => choosing::take_back(changes, &token).await?,
    }
    Ok(refused("passkey_unknown", UNKNOWN))
}

pub fn expired() -> Answer {
    refused("passkey_challenge_expired", EXPIRED)
}

/// Whether Auth has the passkey is told before whose it is, so that a browser may forget one that is gone.
fn refused(code: &'static str, why: &'static str) -> Answer {
    Answer::error(StatusCode::UNAUTHORIZED, code, why)
}
