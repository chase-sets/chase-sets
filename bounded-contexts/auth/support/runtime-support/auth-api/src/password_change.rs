//! Whoever is signed in sets, changes or confirms their password: `features/sign-in/api/password-change.ts`, for
//! `POST /password` and `POST /password/confirm` of `support/api-support/password-routes.ts`.

use crate::{
    attempts::{Attempts, Surface, Try},
    changes::{self, Changes, Ended, Evidence, late, still_in},
    notice::{self, Notice},
    others::{self, Which},
    passwords,
    secrets::{Compared, Passwords},
    strength::{Weakness, weakness},
    switched_off::{self, Added},
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed, Hosted, Limit,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Type, create_id};
use chase_sets_identity_api::for_auth::ForAuth;
use chase_sets_owner_writes::transaction;
use http::StatusCode;
use serde_json::{Value, json};

/// `PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES`: how long a sign-in stands in for the password.
pub const RECENT_MINUTES: f64 = 10.0;

pub const CROSS_SITE: &str = "This request didn't come from Chase Sets.";
pub const NEW_REQUIRED: &str = "Enter a new password.";
pub const RECENT_REQUIRED: &str = "Sign in again, then set your password right after.";
pub const CURRENT_REQUIRED: &str =
    "Enter your current password, or sign in again and change it right after.";
/// What a try that was wrong is answered with.
pub const WRONG_ONE: &str = "current_password_incorrect";
pub const INCORRECT: &str = "That isn't your current password.";
pub const UNCHANGED: &str = "Choose a password that isn't your current one.";
pub const CONFLICT: &str =
    "Your password was changed somewhere else just now. Check it, then try again.";
pub const TOO_SHORT: &str = "Use at least 12 characters for your password.";
pub const TOO_COMMON: &str =
    "That password is too easy to guess. Choose one other people wouldn't think of.";

/// `readPasswordCredentialForChange`. The minutes are how long a repeated change counts as the same one.
const FOR_CHANGE: &str = "SELECT credential_id, secret_hash, \
        updated_at > now() - interval '10 minutes' AS recently_written \
    FROM identity_password_credentials WHERE user_id = $1";
/// `replacePasswordCredential`, for somebody without a password and for somebody with one.
const FIRST: &str = "INSERT INTO identity_password_credentials \
        (credential_id, user_id, secret_hash, created_at, updated_at) \
    SELECT $1, $2, $3, now(), now() \
    WHERE NOT EXISTS (SELECT 1 FROM identity_password_credentials WHERE user_id = $2) \
    RETURNING credential_id";
const NEXT: &str = "UPDATE identity_password_credentials \
    SET secret_hash = $3, set_aside_at = NULL, updated_at = now() \
    WHERE user_id = $1 AND EXISTS \
        (SELECT 1 FROM identity_password_credentials WHERE user_id = $1 AND secret_hash = $2) \
    RETURNING credential_id";
/// `confirmPasswordCredential`
const CONFIRM: &str = "UPDATE identity_password_credentials \
    SET set_aside_at = NULL, updated_at = now() \
    WHERE user_id = $1 AND secret_hash = $2 RETURNING credential_id";

/// `passwordChangeFailureRateLimits`, by the person and by where they come from.
pub const WRONG: Limit = Limit {
    max: 5,
    window_ms: 5 * 60 * 1000,
    disabled: false,
};
pub const TRIES: [Surface; 2] = [
    Surface {
        name: "auth.password-change.user-failures",
        key: "AUTH_PASSWORD_CHANGE_USER_FAILURES",
    },
    Surface {
        name: "auth.password-change.ip-failures",
        key: "AUTH_PASSWORD_CHANGE_IP_FAILURES",
    },
];

/// Who asks.
#[derive(Clone, Copy, Debug)]
pub struct Asker<'a> {
    pub user: &'a str,
    /// Their own sign-in. A guest and an agent have none.
    pub session: Option<&'a str>,
    pub signed_in_at: Option<&'a str>,
    /// Whether that was so lately that nobody has to know the current password.
    pub is_recent: bool,
    /// Where they come from.
    pub from: &'a str,
}

/// `PasswordChangeRefusal`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Refused {
    Session,
    New,
    Recent,
    Current,
    Incorrect,
    Unchanged,
    Conflict,
    Weak(Weakness),
}

impl From<Refused> for Answer {
    /// `passwordChangeRefusal`
    fn from(refused: Refused) -> Self {
        const BAD: StatusCode = StatusCode::BAD_REQUEST;
        const NO: StatusCode = StatusCode::FORBIDDEN;
        let (status, code, message) = match refused {
            Refused::Session => (NO, "session_required", passwords::OWN_SESSION),
            Refused::New => (BAD, "new_password_required", NEW_REQUIRED),
            Refused::Recent => (NO, "recent_sign_in_required", RECENT_REQUIRED),
            Refused::Current => (NO, "current_password_required", CURRENT_REQUIRED),
            Refused::Incorrect => (NO, WRONG_ONE, INCORRECT),
            Refused::Unchanged => (BAD, "new_password_unchanged", UNCHANGED),
            Refused::Conflict => (StatusCode::CONFLICT, "password_change_conflict", CONFLICT),
            Refused::Weak(Weakness::TooShort) => (BAD, "password_too_short", TOO_SHORT),
            Refused::Weak(Weakness::TooCommon) => (BAD, "password_too_common", TOO_COMMON),
        };
        Answer::error(status, code, message)
    }
}

/// The password of a person before it is changed.
struct Stored {
    id: String,
    hash: String,
    /// So lately that a repeated change may be the same one.
    is_recent: bool,
}

impl Stored {
    async fn of(db: &Pool, user: &str) -> Result<Option<Self>, Ended> {
        let rows = rows::all(db, FOR_CHANGE, &[Bind::Text(user)]).await?;
        let stored = rows.first().map(|row| {
            Some(Self {
                id: row.get("credential_id")?.as_str()?.to_owned(),
                hash: row.get("secret_hash")?.as_str()?.to_owned(),
                is_recent: row.get("recently_written")?.as_bool()?,
            })
        });
        let stored = stored.map(|stored| stored.ok_or_else(rows::unread));
        Ok(stored.transpose()?)
    }
}

pub struct PasswordChange {
    /// Of both: each tells whether a password is right.
    tries: Attempts,
}

impl PasswordChange {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            tries: Attempts::new(hosted, [WRONG; 2], TRIES),
        }
    }

    /// Does what was asked for, or says that somebody has no try left. It counts as one from its beginning, and
    /// stays counted only if the password was wrong.
    pub async fn tried(
        &self,
        db: &Pool,
        asker: Asker<'_>,
        work: impl Future<Output = Result<Answer, Ended>>,
    ) -> Result<Answer, Ended> {
        let (who, from) = (format!("user:{}", asker.user), asker.from);
        let one = Try { who: &who, from };
        if let Some(refused) = self.tries.one_more(db, one).await? {
            return Ok(refused);
        }
        let is_wrong = |answer: &Answer| answer.body["error"]["code"] == WRONG_ONE;
        self.tries.judge(db, one, work, is_wrong).await
    }
}

/// `changePassword`. Every step can be done again, so the same request finishes a change that stopped part way.
/// `site` is where the marketplace's pages are.
pub async fn change(
    passwords: &Passwords,
    changes: &Changes<'_>,
    identity: &Pool,
    asker: Asker<'_>,
    (body, site): (&Value, &str),
) -> Result<Answer, Ended> {
    let Some(session) = asker.session else {
        return Ok(Refused::Session.into());
    };
    let new = body["newPassword"].as_str().unwrap_or_default();
    if new.is_empty() {
        return Ok(Refused::New.into());
    }
    let current = body["currentPassword"].as_str();
    let current = current.filter(|current| !current.is_empty());
    let stored = Stored::of(changes.db, asker.user).await?;
    let (mut turn, mut is_done, mut hash) = (None, false, None);
    match (&stored, current) {
        (None, _) if !asker.is_recent => return Ok(Refused::Recent.into()),
        (Some(_), None) if !asker.is_recent => return Ok(Refused::Current.into()),
        (None, _) | (Some(_), None) => {}
        (Some(stored), Some(current)) => {
            let Some(mine) = passwords.turn().await? else {
                return Ok(Answer::busy());
            };
            let theirs = || Some(stored.hash.clone());
            let (compared, mut mine) = mine.compare(current.to_owned(), theirs()).await?;
            if compared == Compared::Wrong {
                if stored.is_recent {
                    let (compared, again) = mine.compare(new.to_owned(), theirs()).await?;
                    mine = again;
                    is_done = compared != Compared::Wrong;
                }
                if !is_done {
                    return Ok(Refused::Incorrect.into());
                }
            } else if current == new {
                return Ok(Refused::Unchanged.into());
            }
            turn = Some(mine);
        }
    }

    let id = match &stored {
        Some(stored) => stored.id.clone(),
        None => create_id("crd"),
    };
    if let Some(weak) = weakness(new).filter(|_| !is_done) {
        return Ok(Refused::Weak(weak).into());
    }
    let own = (asker.user, Some(session));
    let added = switched_off::added(changes, identity, own, "password").await?;
    if added == Added::Refused {
        return Ok(Refused::Recent.into());
    }
    if !is_done {
        let mine = match turn.take() {
            Some(mine) => mine,
            None => match passwords.turn().await? {
                Some(turn) => turn,
                None => return Ok(Answer::busy()),
            },
        };
        hash = Some(mine.hash(new.to_owned()).await?);
    }
    drop(turn);
    let stored = stored.as_ref().map(|stored| stored.hash.as_str());
    let hashes = (stored, hash.as_deref());
    match replace(changes, (asker, session), (&id, hashes), site).await {
        Err(Ended::Over) => return Ok(Refused::Conflict.into()),
        replaced => replaced?,
    }

    let ended = others::end(changes, asker.user, Which::But(session)).await?;
    let (trace, theirs) = (changes.context.trace.clone(), Commits::default());
    let known = ForAuth::new(identity, changes.marketplace, trace, &theirs);
    let turns_on = added == Added::TurnsOn;
    known.attach_password(asker.user, &id, turns_on).await?;
    changes.commits.put_first(&theirs);
    Ok(Answer::ok(json!({ "endedSessionCount": ended })))
}

/// `confirmPassword`: puts the password a first proof set aside back in use, for somebody who still knows it.
pub async fn confirm(
    passwords: &Passwords,
    changes: &Changes<'_>,
    asker: Asker<'_>,
    body: &Value,
) -> Result<Answer, Ended> {
    let Some(own) = asker.session else {
        return Ok(Refused::Session.into());
    };
    let stored = passwords::Stored::of(changes.db, asker.user).await?;
    let Some(turn) = passwords.turn().await? else {
        return Ok(Answer::busy());
    };
    let password = body["password"].as_str().unwrap_or_default();
    let hash = stored.as_ref().map(|stored| stored.hash.clone());
    let (compared, turn) = turn.compare(password.to_owned(), hash).await?;
    let (Some(stored), Compared::Right(_)) = (stored, compared) else {
        return Ok(Refused::Incorrect.into());
    };
    drop(turn);
    if stored.is_set_aside {
        let mut session = transaction::begin(changes.db).await?;
        let done = async {
            still_in(&mut session, asker.user, own).await?;
            evidence(asker).stands(&mut session).await?;
            let of = [
                (&asker.user as _, Type::TEXT),
                (&stored.hash as _, Type::TEXT),
            ];
            let confirmed = session.query(CONFIRM, &of).await.map_err(late)?;
            let is_there = !confirmed.is_empty();
            is_there.then_some(()).ok_or(Ended::Over)
        };
        let done = done.await;
        match transaction::finish(session, done).await {
            Err(Ended::Over) => return Ok(Refused::Session.into()),
            confirmed => confirmed?,
        }
    }
    Ok(Answer::ok(json!({ "status": "active" })))
}

/// `answerSetAsidePassword`: a proof that comes with a password answers for one that was set aside. The same is back in
/// use, and another takes its place unless it is too easy to guess, which is what this says then.
pub async fn answer(
    passwords: &Passwords,
    changes: &Changes<'_>,
    user: &str,
    password: &str,
) -> Result<Option<Weakness>, Ended> {
    let stored = passwords::Stored::of(changes.db, user).await?;
    let Some(stored) = stored.filter(|stored| stored.is_set_aside) else {
        return Ok(None);
    };
    let turn = passwords.turn().await?;
    let turn = turn.ok_or_else(|| Failed("others were compared for too long".into()))?;
    let hash = Some(stored.hash.clone());
    let (compared, turn) = turn.compare(password.to_owned(), hash).await?;
    if compared != Compared::Wrong {
        let of = [user, &stored.hash].map(Bind::Text);
        rows::all(changes.db, CONFIRM, &of).await?;
        return Ok(None);
    }
    if let Some(weak) = weakness(password) {
        return Ok(Some(weak));
    }
    let hash = turn.hash(password.to_owned()).await?;
    let mut session = transaction::begin(changes.db).await?;
    let done = async {
        changes::hold(&mut session, user).await?;
        let of = [user, &stored.hash, &hash];
        let of = of.each_ref().map(|it| (it as _, Type::TEXT));
        session.query(NEXT, &of).await.map_err(late)?;
        Ok::<_, Ended>(())
    };
    let done = done.await;
    transaction::finish(session, done).await?;
    Ok(None)
}

/// Stores the hash `new` of the password `id` in place of the one that was compared, if that is still there, and
/// that its owner is told, and lets nobody in any more by another sign-in than `own`. Without a new one, which is
/// stored already, only the last of these. `Over` where somebody else was first.
async fn replace(
    changes: &Changes<'_>,
    (asker, own): (Asker<'_>, &str),
    (id, (stored, new)): (&str, (Option<&str>, Option<&str>)),
    site: &str,
) -> Result<(), Ended> {
    let mut session = transaction::begin(changes.db).await?;
    let done = async {
        still_in(&mut session, asker.user, own).await?;
        let Some(new) = new else {
            return others::stop(&mut session, asker.user, own).await;
        };
        evidence(asker).stands(&mut session).await?;
        let (sql, of) = match stored {
            None => (FIRST, [id, asker.user, new]),
            Some(stored) => (NEXT, [asker.user, stored, new]),
        };
        let of = of.each_ref().map(|it| (it as _, Type::TEXT));
        if session.query(sql, &of).await.map_err(late)?.is_empty() {
            return Err(Ended::Over);
        }
        let notice = match stored {
            None => Notice::PasswordSet,
            Some(_) => Notice::PasswordChanged,
        };
        let trace = changes.context.trace.as_ref();
        notice::keep(&mut session, asker.user, notice, site, trace).await?;
        others::stop(&mut session, asker.user, own).await
    };
    let done = done.await;
    transaction::finish(session, done).await
}

fn evidence(asker: Asker<'_>) -> Evidence<'_> {
    Evidence {
        user: asker.user,
        since: asker.signed_in_at,
        selection: None,
        settles: false,
    }
}

/// `weakPassword`: to whoever chose one that is too easy to guess.
pub fn weak(weakness: Weakness) -> Answer {
    Refused::Weak(weakness).into()
}

/// To a page of another site, or to whoever names none.
pub fn cross_site() -> Answer {
    Answer::error(StatusCode::FORBIDDEN, "cross_site_request", CROSS_SITE)
}
