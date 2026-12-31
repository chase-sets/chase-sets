//! Whose a login with another company is: `features/users/api/social-login-ownership.ts`.
//!
//! One stream for each login says who owns it. That never changes: where a second person is linked to the same
//! login, it lets in nobody until somebody has looked at it. The streams follow the events that link a login to a
//! person, up to a horizon that is kept too. A login is named by its hash alone. What the company calls it is in no
//! failure, no id and no event of these streams.

use crate::{
    attempts::MOST,
    changes::{self, KEEP},
    commands::{Ended, Told, refused},
    owners::{Kind, Owner as Holder, User, event},
    user_commands::{self, ENABLED, UNMADE},
};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, Session, Stored, Type, append_all, column,
    read_stream, read_to_head,
};
use chase_sets_projection_runner::{event_store::APPEND_LOCK, js};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const LINKED: &str = "identity.user.social-login-linked";
const CLAIMED: &str = "identity.social-login-ownership.claimed";
const DISPUTED: &str = "identity.social-login-ownership.repair-required";
const CAUGHT_UP: &str = "identity.social-login-ownership.caught-up";
/// The stream of the horizon, and what is held while it moves.
const HORIZON: &str = "identity.social-login-ownership-catch-up";
const USER: &str = "identity.user-";
/// `parseSocialLoginResolveBody`: as JavaScript counts them.
const LONGEST: usize = 512;
/// `parseSocialLoginLinkBody`
const LONGEST_EMAIL: usize = 320;
/// How somebody signs in with any of them.
const WAY: &str = "social-login";
/// What Auth is told of a login that lets in somebody else, or nobody.
pub const TAKEN: &str = "social_login_already_linked";
pub const IN_DISPUTE: &str = "social_login_repair_required";
const PAGE: i64 = 500;

/// `hasLinkHistoryPastHorizon`: holds nothing. A link that is not committed is seen by nobody else either.
const IS_BEHIND: &str = "SELECT EXISTS (SELECT 1 FROM event_store_events \
    WHERE event_type = $2 AND global_position > COALESCE(( \
        SELECT (payload->>'horizon')::bigint FROM event_store_events \
        WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1), 0))";
const LINKS: &str = "SELECT global_position, stream_id, payload FROM event_store_events \
    WHERE event_type = $1 AND global_position > $2 AND global_position <= $3 \
    ORDER BY global_position LIMIT $4";
/// `gapSafeHeadSql`: once nobody appends, every position up to the last one is there or never will be.
const HEAD: &str = "WITH append_fence AS MATERIALIZED (SELECT pg_advisory_xact_lock($1::bigint)) \
    SELECT COALESCE(pg_sequence_last_value( \
        pg_get_serial_sequence('event_store_events', 'global_position')::regclass), 0) \
    FROM append_fence";
/// What is held to read the head is let go with it, before anything is stored.
const BEFORE_HEAD: &str = "SAVEPOINT identity_login_head";
const AFTER_HEAD: &str = "ROLLBACK TO SAVEPOINT identity_login_head";

/// `SocialLoginSubjectResolution`
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Owner {
    Nobody,
    User(String),
    /// More than one person was linked to it.
    Disputed,
}

/// What a stream says of one login, and at which version.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Claim {
    owner: Owner,
    version: i64,
}

/// `SocialLoginOwnershipHistoryError`
fn unread() -> Failed {
    Failed("the ownership of a login cannot be read".into())
}

/// `socialLoginLinkKey`
fn key(provider: &str, subject: &str) -> String {
    let hash = Sha256::digest(format!("{provider}:{}", js::trim(subject)).as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn stream(key: &str) -> String {
    format!("identity.social-login-ownership-{key}")
}

impl Claim {
    /// `readClaim`: that somebody owns it, that it is disputed, or one after the other. All else is no such history.
    fn told<'a>(
        history: impl IntoIterator<Item = &'a Stored>,
        key: &str,
        provider: &str,
    ) -> Option<Self> {
        let mut claim = Self {
            owner: Owner::Nobody,
            version: 0,
        };
        for event in history {
            let told = &event.payload;
            let is_next = event.version == claim.version + 1;
            if !is_next || told["linkKey"] != key || told["providerName"] != provider {
                return None;
            }
            let owner = match (&*event.kind, &claim.owner) {
                (CLAIMED, Owner::Nobody) => Owner::User(told["userId"].as_str()?.to_owned()),
                (DISPUTED, Owner::Nobody | Owner::User(_)) => {
                    let users = told["userIds"].as_array().filter(|users| users.len() > 1)?;
                    let is_one = |user: &Value| user.as_str().is_some_and(|id| !id.is_empty());
                    users.iter().all(is_one).then_some(Owner::Disputed)?
                }
                _ => return None,
            };
            claim = Self {
                owner,
                version: event.version,
            };
        }
        Some(claim)
    }

    /// What has to be stored so that it says who was linked to the login, by the order of the links. Nothing where
    /// it says so already.
    fn event(&self, key: &str, linked: &Linked) -> Option<NewEvent> {
        let mut users = match &self.owner {
            Owner::Disputed => return None,
            Owner::User(owner) => vec![owner],
            Owner::Nobody => vec![],
        };
        for user in &linked.users {
            if !users.contains(&user) {
                users.push(user);
            }
        }
        let provider = &linked.provider;
        let (kind, payload) = match (users.as_slice(), &self.owner) {
            ([_], Owner::User(_)) => return None,
            ([user], _) => (
                CLAIMED,
                json!({ "userId": user, "providerName": provider, "linkKey": key }),
            ),
            (users, _) => (
                DISPUTED,
                json!({ "providerName": provider, "linkKey": key, "userIds": users }),
            ),
        };
        Some(NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        })
    }
}

/// Who was linked to one login, in the order of the links.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
struct Linked {
    provider: String,
    users: Vec<String>,
}

/// `readLinkFact`: who was linked, the company, and the key of the login.
fn link<'a>(stream: &'a str, told: &'a Value) -> Option<(&'a str, &'a str, String)> {
    let user = stream.strip_prefix(USER).filter(|user| !user.is_empty())?;
    let provider = told["providerName"].as_str().filter(|it| !it.is_empty())?;
    let subject = told["providerSubject"].as_str();
    let subject = subject.filter(|subject| !js::trim(subject).is_empty())?;
    Some((user, provider, key(provider, subject)))
}

/// `resolveSocialLoginSubject`. The streams are brought up to date first where a link has come since.
pub async fn owner(
    db: &Pool,
    context: &Context,
    provider: &str,
    subject: &str,
) -> Result<Owner, Ended> {
    let subject = usable(subject)?;
    let mut session = db.session().await?;
    let behind = [(&HORIZON as _, Type::TEXT), (&LINKED as _, Type::TEXT)];
    let behind = session.query(IS_BEHIND, &behind).await?;
    if column(behind.first().ok_or(DbError::Column)?, 0)? {
        changes::begin(&mut session).await?;
        let done = async {
            changes::hold_text(&mut session, HORIZON).await?;
            catch_up(&mut session, context, true).await
        };
        let done = done.await;
        finish(&mut session, done).await?;
    }
    let key = key(provider, subject);
    let history = read_stream(&mut session, &stream(&key), 2).await?;
    let claim = Claim::told(&history, &key, provider).ok_or_else(unread)?;
    Ok(claim.owner)
}

/// What a company calls somebody, or a failure where Identity would not take it.
fn usable(subject: &str) -> Result<&str, Failed> {
    let subject = js::trim(subject);
    let is_usable = !subject.is_empty() && subject.encode_utf16().count() <= LONGEST;
    is_usable
        .then_some(subject)
        .ok_or_else(|| Failed("a login without a usable id".into()))
}

async fn finish<T>(session: &mut Session, done: Result<T, Ended>) -> Result<T, Ended> {
    match done {
        Ok(done) => {
            session.commit().await?;
            Ok(done)
        }
        Err(ended) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            Err(ended)
        }
    }
}

/// A login with another company, as a person links it to themselves.
#[derive(Clone, Copy)]
pub struct Login<'a> {
    pub provider: &'a str,
    pub subject: &'a str,
    pub email: &'a str,
    /// When Auth accepted what the link rests on, as `toISOString` writes it.
    pub at: &'a str,
    /// Whether they add it while signed in by another way. That alone turns such logins on where somebody switched
    /// them off.
    pub turns_on: bool,
}

/// `linkSocialLogin`: that a login is this person's, together with the claim that says so. What is so already is
/// not stored again. Somebody else's login, and one in dispute, are refused and nothing is stored.
pub async fn link_to(
    db: &Pool,
    context: &Context,
    user: &str,
    login: Login<'_>,
) -> Result<Vec<Stored>, Ended> {
    let subject = usable(login.subject)?;
    let email = js::trim(login.email);
    if email.is_empty() || email.encode_utf16().count() > LONGEST_EMAIL {
        return Err(Failed("a login without a usable address".into()).into());
    }
    let key = key(login.provider, subject);
    let mut session = db.session().await?;
    changes::begin(&mut session).await?;
    let done = async {
        let claims = format!("identity:social-login-ownership:{key}");
        for scope in [HORIZON, claims.as_str()] {
            changes::hold_text(&mut session, scope).await?;
        }
        catch_up(&mut session, context, false).await?;
        let stream = stream(&key);
        let history = read_to_head(&mut session, &stream, MOST).await?;
        let events = history.iter().map(|recorded| &recorded.event);
        let claim = Claim::told(events, &key, login.provider).ok_or_else(unread)?;
        match &claim.owner {
            Owner::Disputed => return Err(conflict(IN_DISPUTE)),
            Owner::User(owner) if owner != user => return Err(conflict(TAKEN)),
            Owner::User(_) | Owner::Nobody => {}
        }

        let theirs = Kind::User.stream(user);
        let history = read_to_head(&mut session, &theirs, MOST).await?;
        let events = history.iter().map(|recorded| &recorded.event);
        let holder = Holder::of(Kind::User, user, events)?;
        let person = User::of(&holder).ok_or_else(unread)?;
        if !person.is_made {
            return Err(refused(UNMADE));
        }
        let added = added(person, login, subject);
        let claimed = [event(
            CLAIMED,
            json!({ "userId": user, "providerName": login.provider, "linkKey": key }),
        )];
        let mut appends = Vec::new();
        if claim.owner == Owner::Nobody {
            appends.push(Append {
                stream: &stream,
                expected: Expected::Version(claim.version),
                context,
                events: &claimed,
            });
        }
        if !added.is_empty() {
            appends.push(Append {
                stream: &theirs,
                expected: Expected::Version(history.len() as i64),
                context,
                events: &added,
            });
        }
        match appends.is_empty() {
            true => Ok(vec![]),
            false => {
                let stored = append_all(&mut session, &appends).await?;
                Ok(stored.into_iter().flatten().collect())
            }
        }
    };
    let done = done.await;
    finish(&mut session, done).await
}

/// What a person has not said of themselves yet: that such logins let them in, and that this one is theirs.
fn added(person: &User, login: Login<'_>, subject: &str) -> Vec<NewEvent> {
    let is_theirs = [login.provider.to_owned(), subject.to_owned()];
    if person.logins.contains(&is_theirs) {
        return vec![];
    }
    let stays_off = person.switched_off.has(WAY) && !login.turns_on;
    let is_new = !person.ways.contains(WAY) && !stays_off;
    let enabled = || event(ENABLED, json!({ "authMethod": WAY }));
    let mut added: Vec<NewEvent> = Vec::from_iter(is_new.then(enabled));
    let linked = json!({
        "providerName": login.provider,
        "providerSubject": subject,
        "email": user_commands::email(login.email),
        "linkedAt": login.at,
    });
    added.push(event(LINKED, linked));
    added
}

/// Auth has words of its own for each.
fn conflict(code: &str) -> Ended {
    Answer::refused(StatusCode::CONFLICT, code, None).into()
}

/// `catchUpSocialLoginOwnership`: what every link since the horizon says of the logins, and the new horizon. Whoever
/// calls it holds the horizon. Nothing is stored where there is no link. Where nothing new is said of any login the
/// horizon stays, unless it is to move whatever the links say.
async fn catch_up(session: &mut Session, context: &Context, moves: bool) -> Result<(), Ended> {
    session.batch(KEEP).await?;
    let recorded = read_to_head(session, HORIZON, MOST).await?;
    let version = recorded.len() as i64;
    let horizon = recorded.last().map(|last| &last.event.payload["horizon"]);
    let horizon = horizon.map_or(Some(0), position).ok_or_else(unread)?;

    session.batch(BEFORE_HEAD).await?;
    let head = session.query(HEAD, &[(&APPEND_LOCK, Type::INT8)]).await?;
    let head: i64 = column(head.first().ok_or(DbError::Column)?, 0)?;
    session.batch(AFTER_HEAD).await?;

    // By their keys, which is the order they are stored in.
    let mut logins: BTreeMap<String, Linked> = BTreeMap::new();
    let mut after = horizon;
    while after < head {
        let of = [
            (&LINKED as _, Type::TEXT),
            (&after as _, Type::INT8),
            (&head as _, Type::INT8),
            (&PAGE as _, Type::INT8),
        ];
        let page = session.query(LINKS, &of).await?;
        for row in &page {
            let (stream, told): (String, Value) = (column(row, 1)?, column(row, 2)?);
            let (user, provider, key) = link(&stream, &told).ok_or_else(unread)?;
            let linked = logins.entry(key).or_insert_with(|| Linked {
                provider: provider.to_owned(),
                users: vec![],
            });
            if !linked.users.iter().any(|known| known == user) {
                linked.users.push(user.to_owned());
            }
            after = column(row, 0)?;
        }
        if (page.len() as i64) < PAGE {
            break;
        }
    }
    if logins.is_empty() {
        return Ok(());
    }

    let mut changed = Vec::new();
    for (key, linked) in &logins {
        let stream = stream(key);
        let history = read_to_head(session, &stream, MOST).await?;
        let events = history.iter().map(|recorded| &recorded.event);
        let claim = Claim::told(events, key, &linked.provider).ok_or_else(unread)?;
        if let Some(event) = claim.event(key, linked) {
            changed.push((stream, claim.version, event));
        }
    }
    if changed.is_empty() && !moves {
        return Ok(());
    }
    let disputed = changed.iter().filter(|(_, _, it)| it.kind == DISPUTED);
    let disputed = disputed.count();
    let caught_up = json!({
        "horizon": head.to_string(),
        "claimed": changed.len() - disputed,
        "repairRequired": disputed,
    });
    let caught_up = NewEvent {
        kind: CAUGHT_UP,
        payload: caught_up,
        metadata: Value::Null,
    };
    changed.push((HORIZON.to_owned(), version, caught_up));
    let appends = changed.iter().map(|(stream, version, event)| Append {
        stream,
        expected: Expected::Version(*version),
        context,
        events: std::slice::from_ref(event),
    });
    append_all(session, &appends.collect::<Vec<_>>()).await?;
    Ok(())
}

/// `parseGlobalPosition`
fn position(told: &Value) -> Option<i64> {
    let text = told.as_str()?;
    let position: i64 = text.parse().ok()?;
    (position >= 0 && position.to_string() == text).then_some(position)
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "k";

    fn event(version: i64, kind: &str, payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version,
            position: version,
            kind: kind.into(),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    fn claimed(version: i64, user: &str) -> Stored {
        let told = json!({ "userId": user, "providerName": "google", "linkKey": KEY });
        event(version, CLAIMED, told)
    }

    fn disputed(version: i64, users: Value) -> Stored {
        let told = json!({ "userIds": users, "providerName": "google", "linkKey": KEY });
        event(version, DISPUTED, told)
    }

    fn told(history: &[Stored]) -> Option<Claim> {
        Claim::told(history, KEY, "google")
    }

    #[test]
    fn a_login_is_added_to_a_person_once() {
        let login = Login {
            provider: "google",
            subject: "1",
            email: " A@Example.test ",
            at: "2026-01-02T03:04:05.678Z",
            turns_on: false,
        };
        let mut person = User::default();
        let kinds = |person: &User| {
            let added = added(person, login, "1");
            added.iter().map(|it| it.kind).collect::<Vec<_>>()
        };
        assert_eq!(kinds(&person), [ENABLED, LINKED]);
        let linked = &added(&person, login, "1")[1].payload;
        let is = json!({ "providerName": "google", "providerSubject": "1", "email": "a@example.test",
            "linkedAt": "2026-01-02T03:04:05.678Z" });
        assert_eq!(*linked, is);
        person.ways.insert(WAY.into());
        assert_eq!(kinds(&person), [LINKED]);
        person.logins.insert(["facebook", "1"].map(String::from));
        assert_eq!(kinds(&person), [LINKED]);
        person.logins.insert(["google", "1"].map(String::from));
        assert!(kinds(&person).is_empty());

        // One that somebody switched off stays off, but for whoever is signed in by another way.
        let mut person = User::default();
        let off = "identity.user.auth-method-disabled";
        let way = json!({ "authMethod": WAY });
        person.switched_off.take(off, &way, "usr_1");
        assert_eq!(kinds(&person), [LINKED]);
        let turned_on = Login {
            turns_on: true,
            ..login
        };
        let turned_on = added(&person, turned_on, "1");
        assert_eq!(turned_on[0].kind, ENABLED);
    }

    #[test]
    fn a_login_is_somebody_s_until_it_is_disputed() {
        let owner = |history: &[Stored]| told(history).map(|claim| claim.owner);
        let both = || json!(["usr_1", "usr_2"]);
        assert_eq!(owner(&[]), Some(Owner::Nobody));
        assert_eq!(
            owner(&[claimed(1, "usr_1")]),
            Some(Owner::User("usr_1".into()))
        );
        for history in [
            vec![claimed(1, "usr_1"), disputed(2, both())],
            vec![disputed(1, both())],
        ] {
            assert_eq!(owner(&history), Some(Owner::Disputed));
        }
        let mut other = claimed(1, "usr_1");
        other.payload["providerName"] = "facebook".into();
        for history in [
            vec![claimed(2, "usr_1")],
            vec![claimed(1, "usr_1"), claimed(2, "usr_1")],
            vec![disputed(1, both()), claimed(2, "usr_1")],
            vec![disputed(1, both()), disputed(2, both())],
            vec![disputed(1, json!(["usr_1"]))],
            vec![disputed(1, json!(["usr_1", ""]))],
            vec![event(1, CAUGHT_UP, claimed(1, "usr_1").payload)],
            vec![event(
                1,
                CLAIMED,
                json!({ "linkKey": KEY, "providerName": "google" }),
            )],
            vec![other],
        ] {
            assert_eq!(owner(&history), None);
        }
        assert_eq!(
            Claim::told(&[claimed(1, "usr_1")], "another", "google"),
            None
        );
    }

    #[test]
    fn a_second_person_makes_it_disputed_and_a_second_link_does_not() {
        let kind = |history: &[Stored], users: &[&str]| {
            let linked = Linked {
                provider: "google".into(),
                users: users.iter().map(|user| (*user).to_owned()).collect(),
            };
            let event = told(history).unwrap().event(KEY, &linked)?;
            Some((event.kind, event.payload["userIds"].clone()))
        };
        assert_eq!(kind(&[], &["usr_1"]), Some((CLAIMED, Value::Null)));
        let both = json!(["usr_2", "usr_1"]);
        let is_disputed = Some((DISPUTED, both.clone()));
        assert_eq!(kind(&[], &["usr_2", "usr_1"]), is_disputed);
        // Whose it is comes first.
        let owned = [claimed(1, "usr_2")];
        assert_eq!(kind(&owned, &["usr_1", "usr_2"]), is_disputed);
        assert_eq!(kind(&owned, &["usr_2"]), None);
        assert_eq!(kind(&[disputed(1, both)], &["usr_3"]), None);
    }

    #[test]
    fn a_login_is_named_by_its_hash() {
        // What Node makes of `google:123`.
        let hash = key("google", "123");
        let node = "491ea64fa362912a48f7e49dab3f67db770c02abac5955cd0ee870a7f7b5a39f";
        assert_eq!(hash, node);
        assert_eq!(hash, key("google", " 123\u{feff}"));
        assert_ne!(hash, key("facebook", "123"));
        let told = |name: Value, subject: Value| json!({ "providerName": name, "providerSubject": subject });
        let good = told(json!("google"), json!(" 123 "));
        let read = link("identity.user-usr_1", &good);
        assert_eq!(read, Some(("usr_1", "google", hash)));
        for (stream, told) in [
            ("identity.user-", good.clone()),
            ("identity.account-acc_1", good),
            ("identity.user-usr_1", told(json!(""), json!("123"))),
            ("identity.user-usr_1", told(json!("google"), json!("  "))),
            ("identity.user-usr_1", told(json!("google"), json!(123))),
        ] {
            assert_eq!(link(stream, &told), None);
        }
    }

    #[test]
    fn a_horizon_is_a_position_and_nothing_else() {
        assert_eq!(position(&json!("0")), Some(0));
        assert_eq!(position(&json!("9223372036854775807")), Some(i64::MAX));
        for told in [
            json!(1),
            json!("01"),
            json!("-1"),
            json!("+1"),
            json!(""),
            json!(null),
        ] {
            assert_eq!(position(&told), None);
        }
    }
}
