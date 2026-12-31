//! The password of a person: whether they have one, and signing in with it. `GET /password` and
//! `POST /password-sign-in` of `support/api-support/password-routes.ts`.

use crate::{
    attempts::{Attempts, Try},
    changes::{Changes, Command, Ended, Evidence, late},
    choosing, member,
    secrets::{Compared, Passwords},
    starting::{Given, Lifetimes, Proven, is_unavailable},
    switched_off,
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Session, Type};
use chase_sets_owner_writes::transaction;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const OWN_SESSION: &str = "Only the person signed in can change their password.";
/// The same for a person nobody knows.
pub const WRONG: &str = "Invalid email or password.";
pub const UNAVAILABLE: &str = "This user cannot sign in right now.";
pub const SET_ASIDE: &str = "You confirmed your email or phone after you set this password. Sign in with a link or a code, then confirm the password or choose a new one.";

/// One that was set aside signs nobody in until its person confirms or replaces it.
const STANDS: &str = "SELECT CASE WHEN set_aside_at IS NULL THEN 'active' \
        ELSE 'needs-confirmation' END AS status \
    FROM identity_password_credentials WHERE user_id = $1";

const METHOD: &str = "password";

/// `readSignInClock`
const CLOCK: &str = "SELECT clock_timestamp()::text AS now";
/// `getAuthIdentityUserByEmail`
const BY_EMAIL: &str = "SELECT users.user_id, users.status FROM auth_identity_user_emails AS emails \
    INNER JOIN auth_identity_users AS users ON users.user_id = emails.user_id \
    WHERE emails.email = $1";
/// `getPasswordCredentialByUserId`
const STORED: &str = "SELECT credential_id, secret_hash, set_aside_at IS NOT NULL AS is_set_aside \
    FROM identity_password_credentials WHERE user_id = $1";
/// `upgradePasswordCredentialHash`: not where the password has changed since.
const BETTER: &str = "UPDATE identity_password_credentials SET secret_hash = $3, updated_at = now() \
    WHERE credential_id = $1 AND secret_hash = $2 RETURNING credential_id";

/// `upsertPasswordCredential`, under an id that nobody has yet.
const KEEP: &str = "INSERT INTO identity_password_credentials \
        (credential_id, user_id, secret_hash, created_at, updated_at) \
    VALUES ($1, $2, $3, now(), now())";

/// Keeps the first password of somebody new, if what it rests on still stands.
pub async fn keep(
    changes: &Changes<'_>,
    evidence: Evidence<'_>,
    (id, hash): (&str, &str),
) -> Result<(), Ended> {
    let mut session = transaction::begin(changes.db).await?;
    let done = async {
        evidence.stands(&mut session).await?;
        store(&mut session, evidence.user, (id, hash)).await
    };
    let done = done.await;
    transaction::finish(session, done).await
}

/// The same in a transaction that has looked at what it rests on.
pub async fn store(
    session: &mut Session,
    user: &str,
    (id, hash): (&str, &str),
) -> Result<(), Ended> {
    let of = [id, user, hash];
    let of = of.each_ref().map(|it| (it as _, Type::TEXT));
    session.execute(KEEP, &of).await.map_err(late)?;
    Ok(())
}

pub async fn stands(db: &Pool, user: &str) -> Result<Value, Failed> {
    let rows = rows::all(db, STANDS, &[Bind::Text(user)]).await?;
    let status = rows.first().and_then(|row| row.get("status"));
    Ok(json!({ "status": status.cloned().unwrap_or_else(|| "none".into()) }))
}

/// The password of a person as it is stored.
pub struct Stored {
    pub id: String,
    pub hash: String,
    pub is_set_aside: bool,
}

impl Stored {
    pub async fn of(db: &Pool, user: &str) -> Result<Option<Self>, Failed> {
        let row = rows::all(db, STORED, &[Bind::Text(user)]).await?;
        let row = row.into_iter().next();
        row.map(|row| {
            let text = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
            Some(Self {
                id: text("credential_id")?,
                hash: text("secret_hash")?,
                is_set_aside: row.get("is_set_aside")?.as_bool()?,
            })
        })
        .map(|stored| stored.ok_or_else(rows::unread))
        .transpose()
    }
}

/// What signing in with a password looks at.
pub struct SignIn {
    pub passwords: Passwords,
    pub attempts: Attempts,
    pub lifetimes: Lifetimes,
}

impl SignIn {
    pub async fn with(
        &self,
        changes: &Changes<'_>,
        identity: &Pool,
        body: &Value,
        from: &str,
    ) -> Result<Answer, Ended> {
        let email = js::trim(&member(body, "email")?).to_lowercase();
        let who = match email.as_str() {
            "" => "email:unknown".to_owned(),
            email => format!("email:{email}"),
        };
        let db = changes.db;
        let one = Try { who: &who, from };
        // Counted before it is looked at, so that no two at once are the last one.
        if let Some(refused) = self.attempts.one_more(db, one).await? {
            return Ok(refused);
        }
        let look = self.look((db, identity), &email, body);
        let is_wrong = |looked: &Looked| matches!(looked, Looked::Wrong);
        let known = match self.attempts.judge(db, one, look, is_wrong).await? {
            Looked::Wrong => return Ok(wrong()),
            Looked::Busy => return Ok(Answer::busy()),
            Looked::Right(known) => known,
        };
        let Known {
            since,
            user,
            status,
            stored,
            password,
            better,
        } = &*known;
        if is_unavailable(status.as_deref()) {
            return Ok(unavailable());
        }
        // Only somebody who knows the password is told.
        if stored.is_set_aside {
            return Ok(Answer::error(
                StatusCode::FORBIDDEN,
                "password_needs_confirmation",
                SET_ASIDE,
            ));
        }
        if let Some(better) = better {
            let binds = [&stored.id, &stored.hash, better].map(|text| Bind::Text(text));
            rows::all(db, BETTER, &binds).await?;
        }
        let proven = Proven {
            evidence: Evidence {
                user,
                since: Some(since.as_str()),
                selection: None,
                settles: false,
            },
            method: METHOD,
            account: body["accountId"].as_str(),
            destination: None,
            memberships: None,
        };
        let given = changes.sign_in(self.lifetimes, proven).await?;

        // Whoever changes a password ends the sign-ins they can see. If that was while this one began, it ends
        // itself.
        let still = Stored::of(db, user).await?.filter(|now| !now.is_set_aside);
        let holds = match still {
            None => Some(false),
            Some(now) if now.hash == stored.hash || Some(&now.hash) == better.as_ref() => {
                Some(true)
            }
            Some(now) => {
                let turn = self.passwords.turn().await?;
                let compared = match turn {
                    Some(turn) => Some(turn.compare(password.clone(), Some(now.hash)).await?.0),
                    None => None,
                };
                compared.map(|compared| compared != Compared::Wrong)
            }
        };
        if holds == Some(true) {
            return Ok(Answer::ok(given.told()));
        }
        match given {
            Given::Session { id, .. } => {
                changes.carry_out(&id, Command::Revoke).await?;
            }
            Given::Choice { token, .. } => choosing::take_back(changes, &token).await?,
        }
        Ok(holds.map_or_else(Answer::busy, |_| wrong()))
    }

    async fn look(
        &self,
        (db, identity): (&Pool, &Pool),
        email: &str,
        body: &Value,
    ) -> Result<Looked, Ended> {
        let since = rows::all(db, CLOCK, &[]).await?;
        let since = since.first().and_then(|row| row["now"].as_str());
        let since = since.ok_or_else(rows::unread)?.to_owned();
        let person = rows::all(db, BY_EMAIL, &[Bind::Text(email)]).await?;
        let column = |name: &str| {
            let text = person.first().map(|row| row[name].as_str());
            let text = text.map(|text| text.map(str::to_owned).ok_or_else(rows::unread));
            text.transpose()
        };
        let (user, status) = (column("user_id")?, column("status")?);
        // Asked and compared as well where nobody has the address, so that the answer takes as long.
        let stored = Stored::of(db, user.as_deref().unwrap_or_default()).await?;
        let password = member(body, "password")?;
        let hash = stored.as_ref().map(|stored| stored.hash.clone());
        let Some(turn) = self.passwords.turn().await? else {
            return Ok(Looked::Busy);
        };
        let (compared, _) = turn.compare(password.clone(), hash).await?;
        let (Some(user), Some(stored), Compared::Right(better)) = (user, stored, compared) else {
            return Ok(Looked::Wrong);
        };
        // The right one counts as a wrong one where passwords were switched off, so the limit does not tell them apart.
        if switched_off::is_off(identity, &user, METHOD).await? {
            return Ok(Looked::Wrong);
        }
        Ok(Looked::Right(Box::new(Known {
            since,
            user,
            status,
            stored,
            password,
            better,
        })))
    }
}

/// What came of looking at a password.
enum Looked {
    Wrong,
    /// Others were compared for too long.
    Busy,
    Right(Box<Known>),
}

/// Somebody who knows their password.
struct Known {
    /// The database's clock before anything was read.
    since: String,
    user: String,
    status: Option<String>,
    stored: Stored,
    password: String,
    /// What to store instead.
    better: Option<String>,
}

fn wrong() -> Answer {
    Answer::new(StatusCode::UNAUTHORIZED, json!({ "error": WRONG }))
}

pub fn unavailable() -> Answer {
    Answer::error(StatusCode::FORBIDDEN, "user_unavailable", UNAVAILABLE)
}
