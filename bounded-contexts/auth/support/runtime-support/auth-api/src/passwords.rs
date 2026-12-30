//! The password of a person: whether they have one, and signing in with it. `GET /password` and
//! `POST /password-sign-in` of `support/api-support/password-routes.ts`.

use crate::{
    attempts::Attempts,
    changes::{Changes, Command, Ended, Evidence},
    choosing,
    secrets::{Compared, Passwords},
    starting::{Given, Lifetimes, Proven, is_unavailable},
};
use chase_sets_api_mounts::{
    Answer, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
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

pub async fn stands(db: &Pool, user: &str) -> Result<Value, Failed> {
    let rows = rows::all(db, STANDS, &[Bind::Text(user)]).await?;
    let status = rows.first().and_then(|row| row.get("status"));
    Ok(json!({ "status": status.cloned().unwrap_or_else(|| "none".into()) }))
}

struct Stored {
    id: String,
    hash: String,
    is_set_aside: bool,
}

impl Stored {
    async fn of(db: &Pool, user: &str) -> Result<Option<Self>, Failed> {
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
        body: &Value,
        from: &str,
    ) -> Result<Answer, Ended> {
        let text = |name: &str| {
            let text = coerce::text(body.get(name));
            text.ok_or_else(|| Failed("a member that is no text".into()))
        };
        let email = js::trim(&text("email")?).to_lowercase();
        let who = match email.as_str() {
            "" => "email:unknown".to_owned(),
            email => format!("email:{email}"),
        };
        if let Some(refused) = self.attempts.refused(&who, from).await {
            return Ok(refused);
        }
        let db = changes.db;
        let since = rows::all(db, CLOCK, &[]).await?;
        let since = since.first().and_then(|row| row["now"].as_str());
        let since = since.ok_or_else(rows::unread)?;
        let person = rows::all(db, BY_EMAIL, &[Bind::Text(&email)]).await?;
        let person = person.first();
        let column = |name: &str| person.map(|row| row[name].as_str().ok_or_else(rows::unread));
        let user = column("user_id").transpose()?;
        let status = column("status").transpose()?;
        // Asked and compared as well where nobody has the address, so that the answer takes as long.
        let stored = Stored::of(db, user.unwrap_or_default()).await?;
        let password = text("password")?;
        let hash = stored.as_ref().map(|stored| stored.hash.clone());
        let Some(turn) = self.passwords.turn().await? else {
            return Ok(Answer::busy());
        };
        // Others whose turn came first may have used up what was left.
        if let Some(refused) = self.attempts.refused(&who, from).await {
            return Ok(refused);
        }
        let (compared, turn) = turn.compare(password.clone(), hash).await?;
        let (Some(user), Some(stored), Compared::Right(better)) = (user, stored, compared) else {
            self.attempts.count(&who, from).await;
            return Ok(wrong());
        };
        drop(turn);
        if is_unavailable(status) {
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
        if let Some(better) = &better {
            let binds = [&stored.id, &stored.hash, better].map(|text| Bind::Text(text));
            rows::all(db, BETTER, &binds).await?;
        }
        let proven = Proven {
            evidence: Evidence {
                user,
                since: Some(since),
            },
            method: "password",
            account: body["accountId"].as_str(),
            destination: None,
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
                    Some(turn) => Some(turn.compare(password, Some(now.hash)).await?.0),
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
}

fn wrong() -> Answer {
    Answer::new(StatusCode::UNAUTHORIZED, json!({ "error": WRONG }))
}

pub fn unavailable() -> Answer {
    Answer::error(StatusCode::FORBIDDEN, "user_unavailable", UNAVAILABLE)
}
