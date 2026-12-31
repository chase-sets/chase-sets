//! What is done to the keys programs sign in with: `api-keys/domain/domain.ts` and
//! `api-keys/api/secret-store.ts`.
//!
//! A key is told once, to who makes it. Only its digest is stored, in the key's stream and in a table of
//! its own, and what is stored there is stored with the event. Neither the key nor its digest may be in a
//! failure or a log.

use crate::{
    NAME, api_keys,
    attempts::{Action, Request, digest_of},
    changes,
    commands::{Commands, Done, Ended, holds_null, refused, text},
    owners::{Asker, Invalid, Kind, Owner, Refused, event},
    users,
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{
    Append, DbError, Expected, NewEvent, Pool, Session, Type, append_all, column, read_stream,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::fmt;
use subtle::ConstantTimeEq;

pub const CREATED: &str = "identity.api-key.created";
pub const ROTATED: &str = "identity.api-key.rotated";
pub const REVOKED: &str = "identity.api-key.revoked";
pub const USED: &str = "identity.api-key.used";
/// Says what proves the key that the event before it made.
pub const PROVED: &str = "identity.api-key.verifier-recorded";

const UNMADE: &str = "API key must be created first.";
const ENDED: &str = "Only active API keys can change.";
/// To every key that opens nothing, whatever the reason.
pub const NO_KEY: &str = "Invalid API key.";

/// `upsertApiKeySecret`: only while the key's stream ends where this change left it.
const KEEP: &str = "WITH current_owner AS MATERIALIZED (\
    SELECT current_version FROM event_store_streams \
    WHERE stream_id = $5 AND current_version = $6 FOR UPDATE) \
    INSERT INTO identity_api_key_secrets \
    (api_key_id, user_id, key_prefix, secret_hash, created_at, updated_at) \
    SELECT $1, $2, $3, $4, now(), now() FROM current_owner WHERE true \
    ON CONFLICT (api_key_id) DO UPDATE \
    SET user_id = $2, key_prefix = $3, secret_hash = $4, updated_at = now()";
/// `deleteApiKeySecret`
const FORGET: &str = "DELETE FROM identity_api_key_secrets WHERE api_key_id = $1";
/// `getApiKeySecretByPrefix`
const FIND: &str = "SELECT api_key_id, user_id, key_prefix, secret_hash \
    FROM identity_api_key_secrets WHERE key_prefix = $1";

/// What a program signs in with.
#[derive(Clone)]
pub struct Secret(String);

impl fmt::Debug for Secret {
    fn fmt(&self, to: &mut fmt::Formatter<'_>) -> fmt::Result {
        to.write_str("Secret")
    }
}

impl PartialEq for Secret {
    fn eq(&self, other: &Self) -> bool {
        self.0.as_bytes().ct_eq(other.0.as_bytes()).into()
    }
}

impl Secret {
    /// `issueOpaqueToken`: nobody can guess one.
    ///
    /// # Panics
    /// When the system has no source of randomness.
    pub fn new() -> Self {
        let mut random = [0_u8; 18];
        getrandom::fill(&mut random).expect("a source of randomness");
        let random: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        Self(format!("key_{random}"))
    }

    /// The first twelve characters, by which a key is known. They prove nothing.
    fn prefix(&self) -> &str {
        let mut units = 0;
        let end = self.0.char_indices().find(|(_, character)| {
            units += character.len_utf16();
            units > 12
        });
        &self.0[..end.map_or(self.0.len(), |(at, _)| at)]
    }

    /// `hashSecret`
    fn digest(&self) -> String {
        digest_of(self.0.as_bytes())
    }

    /// `verifySecret`: how long it takes tells nothing of what is stored.
    fn is_proved_by(&self, stored: &str) -> bool {
        self.digest().as_bytes().ct_eq(stored.as_bytes()).into()
    }

    /// For the one answer that tells it.
    pub fn told(self) -> String {
        self.0
    }
}

/// A key, as far as a change needs it.
#[derive(Clone, Default, Eq, PartialEq)]
pub struct ApiKey {
    /// Whose it is. None until it is made.
    user: Option<String>,
    prefix: String,
    /// The digest of the key. None for one made before the stream said it.
    verifier: Option<String>,
    is_revoked: bool,
    /// Whether the last event made it, or made it anew. Only then what proves it may come.
    is_new: bool,
}

impl fmt::Debug for ApiKey {
    fn fmt(&self, to: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut told = to.debug_struct("ApiKey");
        told.field("is_made", &self.user.is_some());
        told.field("is_revoked", &self.is_revoked)
            .finish_non_exhaustive()
    }
}

impl ApiKey {
    /// `evolveApiKey`, for an event that may come here.
    pub fn take(&mut self, id: &str, kind: &str, payload: &Value) -> Result<(), Invalid> {
        let is_new = std::mem::take(&mut self.is_new);
        let text = |name: &str| payload[name].as_str().map(str::to_owned).ok_or(Invalid);
        let is_active = self.user.is_some() && !self.is_revoked;
        match kind {
            CREATED if self.user.is_none() && payload["apiKeyId"] == id => {
                self.user = Some(text("userId")?);
                self.prefix = text("keyPrefix")?;
                self.is_new = true;
            }
            ROTATED if is_active => {
                self.prefix = text("keyPrefix")?;
                self.verifier = None;
                self.is_new = true;
            }
            PROVED if is_active && is_new && payload["keyPrefix"] == *self.prefix => {
                self.verifier = Some(text("secretHash")?);
            }
            USED if is_active => {}
            REVOKED if is_active => {
                self.is_revoked = true;
                self.verifier = None;
            }
            _ => return Err(Invalid),
        }
        Ok(())
    }

    pub fn user(&self) -> Option<&str> {
        self.user.as_deref()
    }

    pub fn status(&self) -> &'static str {
        if self.is_revoked { "revoked" } else { "active" }
    }

    /// `planOwnerMutation`: what is stored to do what is asked, and the key that is to be told. A key is for who
    /// asks.
    pub fn changed(
        &self,
        id: &str,
        request: &Request,
        asker: Asker<'_>,
    ) -> Result<(Vec<NewEvent>, Option<Secret>), Refused> {
        let is_made = self.user.is_some();
        let made = match request.action {
            Action::RevokeApiKey if self.is_revoked => return Ok((Vec::new(), None)),
            Action::RevokeApiKey if is_made => return Ok((vec![revoked()], None)),
            Action::CreateApiKey if !is_made => Made::Named(id, asker.user, request.text("name")),
            Action::RotateApiKey if is_made && !self.is_revoked => Made::Anew,
            Action::RotateApiKey => return Err(Refused::Over),
            _ => return Err(Refused::State),
        };
        let secret = Secret::new();
        Ok((made.events(&secret).into(), Some(secret)))
    }

    /// `requireActiveApiKey`
    fn active(&self) -> Result<(), Ended> {
        match self.user {
            None => Err(refused(UNMADE)),
            Some(_) if self.is_revoked => Err(refused(ENDED)),
            Some(_) => Ok(()),
        }
    }
}

/// How there comes to be a new secret.
#[derive(Clone, Copy)]
enum Made<'a> {
    /// Of a new key: its id, whose it is and what they call it.
    Named(&'a str, &'a str, &'a str),
    /// Of one there is.
    Anew,
}

impl Made<'_> {
    fn events(self, secret: &Secret) -> [NewEvent; 2] {
        let prefix = secret.prefix();
        let made = match self {
            Self::Named(id, user, name) => event(
                CREATED,
                json!({ "apiKeyId": id, "userId": user, "name": name, "keyPrefix": prefix }),
            ),
            Self::Anew => event(ROTATED, json!({ "keyPrefix": prefix })),
        };
        let proof = json!({ "keyPrefix": prefix, "secretHash": secret.digest() });
        [made, event(PROVED, proof)]
    }
}

fn revoked() -> NewEvent {
    event(REVOKED, json!({}))
}

/// Keeps what a key is known and proved by, in the transaction of the events that made it. False when the key's
/// stream does not end at that version, which nobody else can do meanwhile.
pub async fn keep(
    session: &mut Session,
    id: &str,
    user: &str,
    secret: &Secret,
    version: i64,
) -> Result<bool, DbError> {
    let (prefix, digest, stream) = (secret.prefix(), secret.digest(), Kind::ApiKey.stream(id));
    let kept = session
        .execute(
            KEEP,
            &[
                (&id, Type::TEXT),
                (&user, Type::TEXT),
                (&prefix, Type::TEXT),
                (&digest, Type::TEXT),
                (&stream, Type::TEXT),
                (&version, Type::INT8),
            ],
        )
        .await?;
    Ok(kept == 1)
}

pub async fn forget(session: &mut Session, id: &str) -> Result<(), DbError> {
    session.execute(FORGET, &[(&id, Type::TEXT)]).await?;
    Ok(())
}

/// `POST /api-keys` without a key of an attempt. An administrator makes one for anybody.
pub async fn create(
    commands: &Commands<'_>,
    caller: &str,
    is_admin: bool,
    body: &Value,
) -> Result<Answer, Ended> {
    let user = body["userId"].as_str().unwrap_or_default();
    let user = crate::id(user, "usr", "userId")?;
    if !is_admin && caller != user {
        return Err(crate::forbidden().into());
    }
    if !is_person(commands.db, user).await? {
        return Err(not_found(users::NOT_FOUND));
    }
    let name = js::trim(text(body, "name")?);
    let id = chase_sets_event_store::create_id("key");
    let (done, secret) = store(commands, &id, user, |_| {
        Ok(Change::To(Made::Named(&id, user, name)))
    })
    .await?;
    Ok(Answer::new(
        StatusCode::CREATED,
        with_secret(&done, &id, secret)?,
    ))
}

/// `POST /api-keys/:id/rotate` without a key of an attempt.
pub async fn rotate(
    commands: &Commands<'_>,
    caller: &str,
    is_admin: bool,
    id: &str,
) -> Result<Answer, Ended> {
    let user = owner(commands.db, caller, is_admin, id).await?;
    let change = |key: &ApiKey| key.active().map(|()| Change::To(Made::Anew));
    let (done, secret) = store(commands, id, &user, change).await?;
    Ok(Answer::ok(with_secret(&done, id, secret)?))
}

/// `POST /api-keys/:id/revoke` without a key of an attempt.
pub async fn revoke(
    commands: &Commands<'_>,
    caller: &str,
    is_admin: bool,
    id: &str,
) -> Result<Answer, Ended> {
    let user = owner(commands.db, caller, is_admin, id).await?;
    let change = |key: &ApiKey| key.active().map(|()| Change::End);
    let (done, _) = store(commands, id, &user, change).await?;
    Ok(Answer::ok(done.told(id)))
}

/// `POST /api-keys/resolve`: whose key it is. That it was used is stored first.
pub async fn resolve(commands: &Commands<'_>, body: &Value) -> Result<Answer, Ended> {
    let given = body["secret"]
        .as_str()
        .filter(|given| !given.contains('\0'));
    let secret = Secret(given.ok_or_else(invalid)?.to_owned());
    let prefix = secret.prefix();
    let kept = find(commands.db, prefix).await?;
    let kept = kept.filter(|kept| secret.is_proved_by(&kept.digest));
    let kept = kept.ok_or_else(invalid)?;
    let done = commands.carry_out(&kept.id, |key: &ApiKey| {
        key.active().map_err(|_| invalid())?;
        let is_same = |verifier: &String| secret.is_proved_by(verifier);
        // What the table keeps may be of before the key was made anew.
        if key.prefix != kept.prefix || !key.verifier.as_ref().is_none_or(is_same) {
            return Err(invalid());
        }
        let at = json!({ "usedAt": chase_sets_event_store::now() });
        Ok(Some(event(USED, at)))
    });
    let done = done.await?;
    Ok(Answer::ok(json!({
        "apiKeyId": kept.id,
        "userId": kept.user,
        "keyPrefix": prefix,
        "version": done.version,
        "status": done.owner.current(&kept.id, done.version).status,
    })))
}

fn invalid() -> Ended {
    let answer = Answer::error(StatusCode::UNAUTHORIZED, "authentication_required", NO_KEY);
    Ended::Told(answer)
}

fn not_found(why: &str) -> Ended {
    Ended::Told(Answer::error(StatusCode::NOT_FOUND, "not_found", why))
}

fn with_secret(done: &Done, id: &str, secret: Option<Secret>) -> Result<Value, Ended> {
    let secret = secret.ok_or_else(|| Failed("a key was made without a secret".into()))?;
    let mut told = done.told(id);
    let prefix = secret.prefix().to_owned();
    told["secret"] = secret.told().into();
    told["keyPrefix"] = prefix.into();
    Ok(told)
}

async fn is_person(db: &Pool, user: &str) -> Result<bool, Failed> {
    const SQL: &str = "SELECT user_id FROM identity_users WHERE user_id = $1";
    Ok(!rows::all(db, SQL, &[Bind::Text(user)]).await?.is_empty())
}

/// Whose key it is by its row, once whoever asks may change it: `canManageApiKey`.
async fn owner(db: &Pool, caller: &str, is_admin: bool, id: &str) -> Result<String, Ended> {
    const SQL: &str = "SELECT user_id FROM identity_api_keys WHERE api_key_id = $1";
    let row = rows::all(db, SQL, &[Bind::Text(id)]).await?.pop();
    let row = row.ok_or_else(|| not_found(api_keys::NOT_FOUND))?;
    let user = crate::text(&row, "user_id")?;
    if !is_admin && caller != user {
        return Err(crate::forbidden().into());
    }
    Ok(user)
}

/// What is kept of a key beside its stream.
struct Kept {
    id: String,
    user: String,
    prefix: String,
    digest: String,
}

async fn find(db: &Pool, prefix: &str) -> Result<Option<Kept>, Ended> {
    let mut session = db.session().await?;
    let rows = session.query(FIND, &[(&prefix, Type::TEXT)]).await?;
    let kept = rows.first().map(|row| {
        Ok::<_, DbError>(Kept {
            id: column(row, 0)?,
            user: column(row, 1)?,
            prefix: column(row, 2)?,
            digest: column(row, 3)?,
        })
    });
    Ok(kept.transpose()?)
}

enum Change<'a> {
    To(Made<'a>),
    End,
}

/// Stores the events of one change of a key and what is kept beside its stream, or nothing. `user` is whose key
/// it is.
async fn store<'a>(
    commands: &Commands<'_>,
    id: &str,
    user: &str,
    decide: impl FnOnce(&ApiKey) -> Result<Change<'a>, Ended>,
) -> Result<(Done, Option<Secret>), Ended> {
    let stream = Kind::ApiKey.stream(id);
    let history = read_stream(&mut commands.db.session().await?, &stream, usize::MAX).await?;
    let mut owner = Owner::of(Kind::ApiKey, id, history.iter())?;
    let Owner::ApiKey(key) = &owner else {
        return Err(Invalid.into());
    };
    let (events, secret) = match decide(key)? {
        Change::End => (vec![revoked()], None),
        Change::To(made) => {
            let secret = Secret::new();
            (made.events(&secret).into(), Some(secret))
        }
    };
    for event in &events {
        if holds_null(&event.payload) {
            return Err(refused("The request holds the character NUL."));
        }
        let taken = owner.take(id, event.kind, &event.payload);
        taken.map_err(|_| refused("The request holds a text that is too long."))?;
    }
    let version = history.len() as i64;
    let write = Append {
        stream: &stream,
        expected: Expected::Version(version),
        context: &commands.context,
        events: &events,
    };
    let version = version + events.len() as i64;
    let mut session = commands.db.session().await?;
    changes::begin(&mut session).await?;
    let stored = async {
        let stored = append_all(&mut session, &[write]).await?;
        match &secret {
            Some(secret) => {
                if !keep(&mut session, id, user, secret, version).await? {
                    return Err(Failed("a key has another history than was stored".into()).into());
                }
            }
            None => forget(&mut session, id).await?,
        }
        Ok::<_, Ended>(stored)
    };
    match stored.await {
        Ok(stored) => {
            session.commit().await?;
            for stored in &stored {
                commands.commits.record(NAME, stored);
            }
            Ok((Done { owner, version }, secret))
        }
        Err(ended) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            Err(ended)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PREFIX: &str = "key_01234567";

    fn created() -> (&'static str, Value) {
        let made =
            json!({ "apiKeyId": "key_1", "userId": "usr_1", "name": "x", "keyPrefix": PREFIX });
        (CREATED, made)
    }

    fn proved(prefix: &str) -> (&'static str, Value) {
        let proof = json!({ "keyPrefix": prefix, "secretHash": "a1".repeat(32) });
        (PROVED, proof)
    }

    fn rotated() -> (&'static str, Value) {
        (ROTATED, json!({ "keyPrefix": "key_89abcdef" }))
    }

    fn told(events: &[(&str, Value)]) -> Result<ApiKey, Invalid> {
        let mut owner = Owner::ApiKey(ApiKey::default());
        for (kind, payload) in events {
            owner.take("key_1", kind, payload)?;
        }
        match owner {
            Owner::ApiKey(key) => Ok(key),
            _ => Err(Invalid),
        }
    }

    #[test]
    fn a_secret_is_long_and_never_the_same_and_told_once() {
        let (one, two) = (Secret::new(), Secret::new());
        assert!(one != two && one == one.clone());
        assert_eq!(format!("{one:?}"), "Secret");
        assert_eq!(one.prefix().len(), 12);
        assert!(one.is_proved_by(&one.digest()) && !one.is_proved_by(&two.digest()));
        assert!(!one.is_proved_by("") && !one.is_proved_by(&one.digest().to_uppercase()));
        let text = one.clone().told();
        assert!(text.starts_with(one.prefix()) && text.len() == 40);
        let random = text.strip_prefix("key_").unwrap();
        let is_hex = |byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
        assert!(random.bytes().all(is_hex));
    }

    /// The digest is what `hashSecret` makes of the same.
    #[test]
    fn a_secret_somebody_gives_is_cut_and_hashed_as_the_typescript_does() {
        assert_eq!(
            Secret("abc".into()).digest(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        for (given, prefix) in [
            ("", ""),
            ("key_0123", "key_0123"),
            ("key_0123456789", "key_01234567"),
            (
                "\u{1f0a1}\u{1f0a1}\u{1f0a1}\u{1f0a1}\u{1f0a1}\u{1f0a1}x",
                "\u{1f0a1}\u{1f0a1}\u{1f0a1}\u{1f0a1}\u{1f0a1}\u{1f0a1}",
            ),
        ] {
            assert_eq!(Secret(given.into()).prefix(), prefix);
        }
    }

    #[test]
    fn a_key_is_what_its_events_say() {
        let used = (USED, json!({ "usedAt": "2026-12-28T00:00:00.000Z" }));
        let key = told(&[created(), proved(PREFIX), used.clone(), rotated()]).unwrap();
        assert_eq!((key.user(), key.status()), (Some("usr_1"), "active"));
        assert_eq!(
            (key.prefix.as_str(), &key.verifier),
            ("key_89abcdef", &None)
        );
        // One made before the stream said what proves it.
        assert!(told(&[created(), used.clone()]).is_ok());
        let ended = (REVOKED, json!({}));
        let key = told(&[created(), proved(PREFIX), ended.clone()]).unwrap();
        assert_eq!((key.status(), &key.verifier), ("revoked", &None));
        let mut others = created();
        others.1["apiKeyId"] = "key_2".into();
        let mut short = proved(PREFIX);
        short.1["secretHash"] = "a1".into();
        for events in [
            vec![rotated()],
            vec![others],
            vec![created(), created()],
            vec![created(), proved("key_89abcdef")],
            vec![created(), proved(PREFIX), proved(PREFIX)],
            vec![created(), used.clone(), proved(PREFIX)],
            vec![created(), short],
            vec![created(), ended.clone(), rotated()],
            vec![created(), ended.clone(), used],
            vec![created(), ended.clone(), ended.clone()],
            vec![created(), ("identity.api-key.renamed", json!({}))],
        ] {
            assert_eq!(told(&events), Err(Invalid), "{}", events.last().unwrap().0);
        }
    }

    #[test]
    fn what_proves_a_key_is_not_in_its_debug_text() {
        let key = told(&[created(), proved(PREFIX)]).unwrap();
        let text = format!("{key:?}");
        assert!(!text.contains("a1a1") && !text.contains(PREFIX) && !text.contains("usr_1"));
    }

    fn changed(
        events: &[(&str, Value)],
        action: Action,
    ) -> Result<(Vec<NewEvent>, Option<Secret>), Refused> {
        let target = (action != Action::CreateApiKey).then_some("key_1");
        let body = match action {
            Action::CreateApiKey => json!({ "name": " Mine ", "userId": "usr_1" }),
            _ => json!({}),
        };
        let request = Request::read(action, target, &body).unwrap();
        let asker = Asker {
            user: "usr_1",
            account: "acc_1",
            role: "owner",
            now: 0,
        };
        told(events).unwrap().changed("key_1", &request, asker)
    }

    #[test]
    fn a_new_secret_is_stored_as_its_digest_beside_what_made_it() {
        let open = [created()];
        for (events, action, kind) in [
            (&[][..], Action::CreateApiKey, CREATED),
            (&open[..], Action::RotateApiKey, ROTATED),
        ] {
            let (stored, secret) = changed(events, action).unwrap();
            let secret = secret.unwrap();
            let kinds: Vec<&str> = stored.iter().map(|event| event.kind).collect();
            assert_eq!(kinds, [kind, PROVED]);
            assert_eq!(kinds, action.events());
            let proof = json!({ "keyPrefix": secret.prefix(), "secretHash": secret.digest() });
            assert_eq!(stored[1].payload, proof);
            assert_eq!(stored[0].payload["keyPrefix"], secret.prefix());
            let whole = secret.told();
            let is_told = |event: &NewEvent| event.payload.to_string().contains(&whole);
            assert!(!stored.iter().any(is_told));
            if kind == CREATED {
                let made = &stored[0].payload;
                assert_eq!(
                    (&made["name"], &made["userId"]),
                    (&json!("Mine"), &json!("usr_1"))
                );
            }
        }
    }

    #[test]
    fn a_key_is_made_once_and_changed_while_it_counts() {
        let ended = [created(), (REVOKED, json!({}))];
        for (events, action, refused) in [
            (&ended[..1], Action::CreateApiKey, Refused::State),
            (&[], Action::RotateApiKey, Refused::Over),
            (&ended, Action::RotateApiKey, Refused::Over),
            (&[], Action::RevokeApiKey, Refused::State),
        ] {
            assert_eq!(changed(events, action), Err(refused));
        }
        assert_eq!(
            changed(&ended[..1], Action::RevokeApiKey),
            Ok((vec![revoked()], None))
        );
        assert_eq!(
            changed(&ended, Action::RevokeApiKey),
            Ok((Vec::new(), None))
        );
    }
}
