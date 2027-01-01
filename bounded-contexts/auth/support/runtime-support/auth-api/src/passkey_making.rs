//! Making a passkey, for whoever is signed in or for somebody new: `POST /passkeys/register` of
//! `support/api-support/passkey-routes.ts`. `webauthn_new.rs` decides whether the browser made it for us.

use crate::{
    changes::{Changes, Ended, Evidence, late, still_in},
    first_proof, member,
    notice::{self, Notice},
    passkey_sign_in,
    password_change::Asker,
    reached,
    registering::is_about_consent,
    sites::Site,
    starting::{Lifetimes, Proven},
    switched_off::{self, Added},
    webauthn::{self, Asked, Unfit},
    webauthn_new::{self, New},
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Session, Type, column, create_id};
use chase_sets_identity_api::for_auth::{ForAuth, Named, Sort};
use chase_sets_owner_writes::transaction;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const SIGN_IN_FIRST: &str = "Sign in before adding a passkey to an existing account.";
pub const NOT_YOURS: &str = "Passkeys can only be linked to your user.";
pub const NO_USER: &str = "Passkey registration requires a user.";
pub const TAKEN: &str = "A user already exists for that email.";
pub const ELSEWHERE: &str = "This request didn't come from Chase Sets.";
pub const RECENT_REQUIRED: &str = "Sign in again, then add your passkey right after.";
pub const OWN_SESSION: &str = "Only the person signed in can add a passkey.";

/// What the passkey of a guest is called who gives it no name.
const UNNAMED: &str = "Passkey";

/// `consumeChallenge`: whoever is first uses it up.
const USE_UP: &str = "UPDATE identity_auth_challenges SET consumed_at = now() \
    WHERE challenge_id = $1 AND purpose = 'passkey-register' AND challenge_value = $2 \
        AND consumed_at IS NULL AND expires_at > now() \
    RETURNING user_id, email";
/// `upsertPasskeyCredential`, under an id that nobody has yet.
const KEEP: &str = "INSERT INTO identity_passkey_credentials \
        (credential_id, user_id, external_credential_id, label, public_key, sign_count, \
            credential_device_type, credential_backed_up, created_at, updated_at) \
    VALUES ($1, $2, $3, $4, $5, $6::bigint, $7, $8, now(), now())";
const LOOK_UP: &str = "INSERT INTO identity_passkey_lookup \
        (external_credential_id, credential_id, user_id, label, updated_at) \
    VALUES ($3, $1, $2, $4, now()) \
    ON CONFLICT (external_credential_id) DO UPDATE \
        SET credential_id = $1, user_id = $2, label = $4, updated_at = now()";

/// Who adds one to how they sign in, and where the marketplace's pages are.
#[derive(Clone, Copy)]
pub struct Adding<'a> {
    pub asker: Asker<'a>,
    pub is_elsewhere: bool,
    pub pages: &'a str,
}

impl Adding<'_> {
    /// `passkeyAdditionRefusal`: a passkey signs in as them, so it takes a sign-in of their own of just now.
    fn refused(&self) -> Option<Answer> {
        let (code, why) = if self.is_elsewhere {
            ("cross_site_request", ELSEWHERE)
        } else if self.asker.session.is_none() {
            ("session_required", OWN_SESSION)
        } else if !self.asker.is_recent {
            ("recent_sign_in_required", RECENT_REQUIRED)
        } else {
            return None;
        };
        Some(Answer::error(StatusCode::FORBIDDEN, code, why))
    }
}

/// What the request says, and which site it is for. None where another site's page sent it.
#[derive(Clone, Copy)]
pub struct Sent<'a> {
    pub body: &'a Value,
    pub site: Option<&'a Site>,
}

/// To whoever adds one without being signed in, and to whoever has an account already.
pub fn sign_in_first() -> Answer {
    told(StatusCode::CONFLICT, SIGN_IN_FIRST)
}

/// Whether the request is to add one to how whoever is signed in does that.
pub fn adds(body: &Value) -> bool {
    body["addToSignedInUser"] == true
}

/// A challenge that is used up, and whom it was made for.
pub struct Used {
    challenge: String,
    pub user: Option<String>,
    pub email: Option<String>,
}

/// Uses up the challenge a request names. None where it is worth nothing.
pub async fn asked(db: &Pool, body: &Value) -> Result<Option<Used>, Failed> {
    let [id, challenge] = [member(body, "challengeId")?, member(body, "challenge")?];
    let of = [Bind::Text(&id), Bind::Text(&challenge)];
    let used = rows::all(db, USE_UP, &of).await?.pop();
    Ok(used.map(|row| {
        let of = |name: &str| row[name].as_str().map(str::to_owned);
        Used {
            user: of("user_id"),
            email: of("email"),
            challenge,
        }
    }))
}

impl Used {
    /// The passkey a browser made for it on this site, if it did, and what it is called.
    pub fn answered_by(&self, body: &Value, site: Option<&Site>) -> Option<(New, String)> {
        let site = site?;
        let asked = Asked {
            challenge: &self.challenge,
            origin: &site.origin,
            host: &site.host,
        };
        let named = body["externalCredentialId"].as_str();
        let named = named.filter(|named| !named.is_empty());
        let made = webauthn_new::verify(body.get("webauthnResponse"), asked, named);
        let made = made.and_then(|new| Ok((new, label(body)?)));
        webauthn::passed("webauthn.create", made)
    }
}

pub async fn make(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    with: reached::With<'_>,
    adding: Option<Adding<'_>>,
    Sent { body, site }: Sent<'_>,
) -> Result<Answer, Ended> {
    if let Some(refused) = adding.as_ref().and_then(Adding::refused) {
        return Ok(refused);
    }
    // Used up by itself and first, so that one challenge is never tried twice, whatever comes of it.
    let asked = asked(changes.db, body).await?;
    let new = asked
        .as_ref()
        .and_then(|asked| asked.answered_by(body, site));
    let (Some(asked), Some((new, label))) = (asked, new) else {
        return Ok(passkey_sign_in::expired());
    };
    let new = (&*label, &new);
    match adding {
        Some(adding) => add(changes, with.identity, adding, new, body).await,
        // Whoever has the address signs in first. A passkey proves nothing about them.
        None if asked.user.is_some() => Ok(sign_in_first()),
        None => {
            let email = asked.email.as_deref().unwrap_or_default();
            begin(changes, lifetimes, with, email, new, body).await
        }
    }
}

/// What they call it. It is refused before anybody is registered where it could not be stored.
fn label(body: &Value) -> Result<String, Unfit> {
    let label = coerce::text(body.get("label")).filter(|label| !label.contains('\0'));
    label.ok_or(Unfit::Label)
}

/// Another way for whoever is signed in.
async fn add(
    changes: &Changes<'_>,
    identity: &Pool,
    Adding { asker, pages, .. }: Adding<'_>,
    (label, new): (&str, &New),
    body: &Value,
) -> Result<Answer, Ended> {
    let named = body["userId"].as_str().filter(|user| !user.is_empty());
    if named.is_some_and(|user| user != asker.user) {
        return Ok(told(StatusCode::FORBIDDEN, NOT_YOURS));
    }
    let own = (asker.user, asker.session);
    let added = switched_off::added(changes, identity, own, "passkey").await?;
    let sign_in_again = || {
        let (code, why) = ("recent_sign_in_required", RECENT_REQUIRED);
        Answer::error(StatusCode::FORBIDDEN, code, why)
    };
    if added == Added::Refused {
        return Ok(sign_in_again());
    }
    let evidence = Evidence {
        user: asker.user,
        since: asker.signed_in_at,
        settles: false,
        selection: None,
    };
    let (trace, theirs) = (changes.context.trace.clone(), Commits::default());
    let identity = ForAuth::new(identity, changes.marketplace, trace, &theirs);
    let id = create_id("crd");
    let turns_on = added == Added::TurnsOn;
    identity.attach_passkey(asker.user, &id, turns_on).await?;
    match keep(changes, evidence, (&id, label, new), Some((asker, pages))).await {
        // They proved an address or a number elsewhere since this sign-in, which ended it.
        Err(Ended::Over) => return Ok(sign_in_again()),
        kept => kept?,
    }
    changes.commits.put_first(&theirs);
    Ok(made(&id, asker.user, Value::Null))
}

/// Somebody new, who signs in with it from the first time on.
async fn begin(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    with: reached::With<'_>,
    email: &str,
    (label, new): (&str, &New),
    body: &Value,
) -> Result<Answer, Ended> {
    let since = first_proof::clock(changes).await?;
    if email.is_empty() {
        return Ok(told(StatusCode::BAD_REQUEST, NO_USER));
    }
    let is_founder = match with.admission.admitted(changes.db, email).await? {
        Ok(is_founder) => is_founder,
        Err(refused) => return Ok(refused),
    };
    let name = body["displayName"].as_str().map(js::trim);
    let name = name.filter(|name| !name.is_empty());
    let name = name.unwrap_or_else(|| reached::called(email));
    let agreed = with.registering.brought(body.get("registrationConsent"))?;
    let agreed = match agreed {
        Ok(agreed) => agreed,
        Err(refused) => return Ok(refused),
    };
    let (trace, theirs) = (changes.context.trace.clone(), Commits::default());
    let identity = ForAuth::new(with.identity, changes.marketplace, trace, &theirs);
    let named = Named {
        agreed,
        ..Named::only(name)
    };
    let registered = identity.register((Sort::Email, email), named, is_founder);
    let registered = match registered.await? {
        Ok(registered) => registered,
        Err(refused) if is_about_consent(&refused) => return Ok(refused),
        Err(refused) => return reached::refused_by_identity(refused).map_err(Ended::from),
    };
    if registered.was_there {
        let (code, why) = ("email_already_taken", TAKEN);
        return Ok(Answer::error(StatusCode::CONFLICT, code, why));
    }
    let mirror = [Bind::Text(&registered.account), Bind::Text(name)];
    rows::all(changes.db, reached::MIRROR, &mirror).await?;

    let evidence = Evidence {
        user: &registered.user,
        since: Some(&since),
        settles: false,
        selection: None,
    };
    let id = create_id("crd");
    identity
        .attach_passkey(&registered.user, &id, false)
        .await?;
    keep(changes, evidence, (&id, label, new), None).await?;
    let memberships = [reached::owner_of(&registered)];
    let proven = Proven {
        evidence,
        method: "passkey",
        account: Some(&registered.account),
        destination: None,
        memberships: Some(&memberships),
    };
    let given = changes.sign_in(lifetimes, proven).await?;
    changes.commits.put_first(&theirs);
    Ok(made(&id, &registered.user, given.told()))
}

/// The first of somebody who was a guest at checkout until now, who signs in with it.
pub async fn keep_first(
    changes: &Changes<'_>,
    identity: &ForAuth<'_>,
    evidence: Evidence<'_>,
    (label, new): (&str, &New),
    body: &Value,
) -> Result<(), Ended> {
    let id = create_id("crd");
    identity.attach_passkey(evidence.user, &id, false).await?;
    let label = match &body["label"] {
        Value::Null => UNNAMED,
        _ => label,
    };
    keep(changes, evidence, (&id, label, new), None).await
}

/// Keeps it, if what it rests on still stands. Of whoever adds one that is their sign-in too, and they are told by an
/// email, which is kept together with it and leads to `pages`.
async fn keep(
    changes: &Changes<'_>,
    evidence: Evidence<'_>,
    (id, label, new): (&str, &str, &New),
    adding: Option<(Asker<'_>, &str)>,
) -> Result<(), Ended> {
    let user = evidence.user;
    let mut session = transaction::begin(changes.db).await?;
    let done = async {
        if let Some(own) = adding.and_then(|(asker, _)| asker.session) {
            still_in(&mut session, user, own).await?;
        }
        evidence.stands(&mut session).await?;
        store(&mut session, user, (id, label, new)).await?;
        let Some((_, pages)) = adding else {
            return Ok(());
        };
        let trace = changes.context.trace.as_ref();
        notice::keep(&mut session, user, Notice::PasskeyAdded, pages, trace).await
    };
    let done = done.await;
    transaction::finish(session, done).await
}

/// The same in a transaction that has looked at what it rests on.
pub async fn store(
    session: &mut Session,
    user: &str,
    (id, label, new): (&str, &str, &New),
) -> Result<(), Ended> {
    let count = i64::from(new.sign_count);
    let whose = [
        (&id as _, Type::TEXT),
        (&user as _, Type::TEXT),
        (&new.id as _, Type::TEXT),
        (&label as _, Type::TEXT),
    ];
    let what = [
        (&new.public_key as _, Type::TEXT),
        (&count as _, Type::INT8),
        (&new.device as _, Type::TEXT),
        (&new.is_backed_up as _, Type::BOOL),
    ];
    session.execute(LOOK_UP, &whose).await.map_err(late)?;
    let all = [whose, what].concat();
    session.execute(KEEP, &all).await.map_err(late)?;
    Ok(())
}

/// Uses a challenge up in a transaction of its caller. None where it is worth nothing, or was asked for without an
/// address.
pub async fn use_up(
    session: &mut Session,
    id: &str,
    challenge: &str,
) -> Result<Option<String>, Ended> {
    let of = [(&id as _, Type::TEXT), (&challenge as _, Type::TEXT)];
    let rows = session.query(USE_UP, &of).await.map_err(late)?;
    let email = rows.first().map(|row| column::<Option<String>>(row, 1));
    Ok(email.transpose()?.flatten())
}

fn made(id: &str, user: &str, given: Value) -> Answer {
    let made = json!({ "credentialId": id, "userId": user, "authResult": given });
    Answer::new(StatusCode::CREATED, made)
}

fn told(status: StatusCode, why: &str) -> Answer {
    Answer::new(status, json!({ "error": why }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_is_added_from_a_page_of_ours_by_a_sign_in_of_just_now() {
        let adding = |is_elsewhere, session, is_recent| Adding {
            asker: Asker {
                user: "usr_1",
                session,
                signed_in_at: None,
                is_recent,
                from: "",
            },
            is_elsewhere,
            pages: "",
        };
        let own = Some("ses_1");
        assert!(adding(false, own, true).refused().is_none());
        for (adding, code) in [
            (adding(true, None, false), "cross_site_request"),
            (adding(false, None, false), "session_required"),
            (adding(false, own, false), "recent_sign_in_required"),
        ] {
            let refused = adding.refused().unwrap();
            assert_eq!(refused.status, StatusCode::FORBIDDEN);
            assert_eq!(refused.body["error"]["code"], code);
        }
    }

    #[test]
    fn a_label_is_whatever_can_be_stored_as_a_text() {
        for (sent, called) in [
            (json!({}), ""),
            (json!({ "label": null }), ""),
            (json!({ "label": 7 }), "7"),
            (json!({ "label": ["a", null, 1] }), "a,,1"),
        ] {
            assert_eq!(label(&sent).as_deref(), Ok(called));
        }
        for sent in [json!("a\0"), json!(["a\0"]), json!({ "toString": 1 })] {
            assert_eq!(label(&json!({ "label": sent })), Err(Unfit::Label));
        }
    }

    #[test]
    fn only_true_adds_one() {
        assert!(adds(&json!({ "addToSignedInUser": true })));
        for body in [json!({ "addToSignedInUser": "true" }), json!([]), json!({})] {
            assert!(!adds(&body));
        }
    }
}
