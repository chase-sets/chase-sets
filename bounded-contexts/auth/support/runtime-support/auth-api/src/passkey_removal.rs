//! Whoever is signed in removes one of their passkeys: `features/sign-in/api/passkey-removal.ts`, for
//! `POST /passkeys/{id}/remove` of `support/api-support/passkey-routes.ts`.

use crate::{
    changes::{self, Changes, Ended, late},
    notice::{self, Notice},
    others::{self, Which},
    passkeys,
    password_change::Asker,
    providers::Providers,
    switched_off::COMPANY,
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Session, Type};
use chase_sets_identity_api::{
    SwitchedOff,
    for_auth::{ForAuth, LoginOwner},
    switched_off,
};
use chase_sets_owner_writes::transaction;
use http::StatusCode;
use serde_json::json;

pub const RECENT_REQUIRED: &str = "Sign in again, then remove your passkey right after.";
pub const ONLY_WAY: &str = "This passkey is the only way you can sign in. Set a password, add another passkey, or sign in once with an email link first.";

/// `removePasskeyCredential`
const IS_THERE: &str =
    "SELECT 1 FROM identity_passkey_credentials WHERE user_id = $1 AND credential_id = $2";
const REMOVE: [&str; 2] = [
    "DELETE FROM identity_passkey_lookup WHERE user_id = $1 AND credential_id = $2",
    "DELETE FROM identity_passkey_credentials WHERE user_id = $1 AND credential_id = $2",
];
/// The first of `listPasskeyCredentials`.
const NEWEST: &str = "SELECT credential_id FROM identity_passkey_credentials \
    WHERE user_id = $1 ORDER BY created_at DESC, credential_id LIMIT 1";

/// `removePasskey`. Every step can be done again, so the same request finishes a removal that stopped part way.
/// `site` is where the marketplace's pages are.
pub async fn remove(
    changes: &Changes<'_>,
    identity: &Pool,
    providers: &Providers,
    asker: Asker<'_>,
    (passkey, site): (&str, &str),
) -> Result<Answer, Ended> {
    const NO: StatusCode = StatusCode::FORBIDDEN;
    let Some(session) = asker.session else {
        return Ok(Answer::error(NO, "session_required", passkeys::OWN_SESSION));
    };
    if !asker.is_recent {
        return Ok(Answer::error(
            NO,
            "recent_sign_in_required",
            RECENT_REQUIRED,
        ));
    }
    let user = asker.user;
    let (trace, theirs) = (changes.context.trace.clone(), Commits::default());
    let known = ForAuth::new(identity, changes.marketplace, trace, &theirs);
    // A way that somebody switched off lets them in no more than one they do not have.
    let off = switched_off(identity, user).await?;
    let has_login = !off.has(COMPANY) && owns_login(changes.db, &known, providers, user).await?;

    let mut held = transaction::begin(changes.db).await?;
    let is_left = async {
        changes::still_in(&mut held, user, session).await?;
        let is_only_way = take(&mut held, user, passkey, (has_login, &off)).await?;
        if is_only_way == Some(false) {
            let trace = changes.context.trace.as_ref();
            notice::keep(&mut held, user, Notice::PasskeyRemoved, site, trace).await?;
        }
        if is_only_way != Some(true) {
            others::stop(&mut held, user, session).await?;
        }
        Ok::<_, Ended>(is_only_way == Some(true))
    };
    let is_left = is_left.await;
    if transaction::finish(held, is_left).await? {
        return Ok(Answer::error(
            StatusCode::CONFLICT,
            "last_sign_in_method",
            ONLY_WAY,
        ));
    }

    let ended = others::end(changes, user, Which::But(session)).await?;
    settle(changes.db, &known, user).await?;
    changes.commits.put_first(&theirs);
    Ok(Answer::ok(json!({ "endedSessionCount": ended })))
}

/// Whether the passkey is the person's only way in, and stays. None where they have no such passkey.
/// Nothing but a passkey is ever removed, so of two removals at once the second no longer counts the first one's.
async fn take(
    session: &mut Session,
    user: &str,
    passkey: &str,
    (has_login, off): (bool, &SwitchedOff),
) -> Result<Option<bool>, Ended> {
    let of = [(&user as _, Type::TEXT), (&passkey as _, Type::TEXT)];
    if session.query(IS_THERE, &of).await.map_err(late)?.is_empty() {
        return Ok(None);
    }
    if !has_login && !passkeys::has_another_way(session, user, passkey, off).await? {
        return Ok(Some(true));
    }
    for sql in REMOVE {
        session.execute(sql, &of).await.map_err(late)?;
    }
    Ok(Some(false))
}

/// `ownsLinkedLogin`: Auth's copy says which logins are linked to them, and Identity whether one lets them in.
async fn owns_login(
    db: &Pool,
    known: &ForAuth<'_>,
    providers: &Providers,
    user: &str,
) -> Result<bool, Failed> {
    for (provider, subject) in passkeys::logins(db, providers, user).await? {
        let subject = subject.as_str().ok_or_else(rows::unread)?;
        let owner = known.login_owner(provider, subject).await?;
        if matches!(owner, LoginOwner::User(owner) if owner == user) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `settleMethod`: tells Identity that passkeys sign nobody in here any more once none is left.
async fn settle(db: &Pool, known: &ForAuth<'_>, user: &str) -> Result<(), Failed> {
    if newest(db, user).await?.is_some() {
        return Ok(());
    }
    known.end_passkeys(user).await?;
    // One added meanwhile had turned them on before this turned them off.
    match newest(db, user).await? {
        Some(added) => known.attach_passkey(user, &added, false).await,
        None => Ok(()),
    }
}

pub async fn newest(db: &Pool, user: &str) -> Result<Option<String>, Failed> {
    let row = rows::all(db, NEWEST, &[Bind::Text(user)]).await?.pop();
    let id = row.map(|row| Some(row.get("credential_id")?.as_str()?.to_owned()));
    id.map(|id| id.ok_or_else(rows::unread)).transpose()
}
