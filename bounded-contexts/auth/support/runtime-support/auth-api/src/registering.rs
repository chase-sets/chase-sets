//! Registering by a page, with a password or without one: `POST /register` of `support/api-support/register-routes.ts`
//! and `GET /registration-consent` beside it. Identity says what has to be agreed to and whether it was.

use crate::{
    admission::{self, Admission},
    attempts::{Attempts, Surface, Try},
    changes::{Changes, Ended, Evidence},
    first_proof, guests, is_said, member, passkey_making, password_change,
    passwords::{self, Stored},
    reached,
    secrets::{Compared, Passwords},
    starting::{Lifetimes, Proven},
    strength::weakness,
    switched_off,
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed, Hosted, Limit,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::of_role;
use chase_sets_event_store::{Pool, create_id};
use chase_sets_identity_api::for_auth::{Agreed, ForAuth, Keys, Named, Registered, Required, Sort};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

/// What Identity signs with. Where the first is not set, it signs with a key made of [`guests::SECRET`].
pub const KEY: &str = "REGISTRATION_CONSENT_SIGNING_SECRET";
pub const OLDER_KEYS: &str = "REGISTRATION_CONSENT_PREVIOUS_SIGNING_SECRETS";
/// `DEFAULT_DEV_INTERNAL_AUTH_SECRET`. Everybody can read it, so it makes no key but where we develop.
pub const KNOWN: &str = "dev-platform-internal-auth-secret";
const DEVELOPING: [&str; 4] = ["test", "dev", "local", "remote-dev"];
/// What says that a host is for the pages before the launch, where nobody registers unless the second says so.
pub const PROFILE: &str = "CHASE_SETS_RUNTIME_PROFILE";
pub const OPENED: &str = "ADMIN_REGISTRATION_ENABLED";

/// `BOOLEAN_TRUE_VALUES`
pub const YES: [&str; 4] = ["1", "true", "yes", "on"];

pub const CLOSED: &str = "Admin registration is disabled.";

/// `registrationIpRateLimiter`
pub const MOST: Limit = Limit {
    max: 3,
    window_ms: 60 * 60 * 1000,
    disabled: false,
};
pub const BY_PLACE: Surface = Surface {
    name: "auth.register.ip",
    key: "AUTH_REGISTER_IP",
};

/// `getAuthIdentityUserByEmail`, as far as it says that somebody has it.
const HAS: &str = "SELECT users.user_id FROM auth_identity_user_emails AS emails \
    INNER JOIN auth_identity_users AS users ON users.user_id = emails.user_id \
    WHERE emails.email = $1";
/// `upsertRegisteredAuthIdentityUserMirror`
const USER: &str = "INSERT INTO auth_identity_users \
        (user_id, display_name, given_name, family_name, primary_email, status, contact_methods, \
            auth_methods, password_credential_id, passkey_credential_ids, social_login_links, updated_at) \
    VALUES ($1, $2, $3, $4, $5, 'active', $6::text::jsonb, $7::text::jsonb, $8, '[]', '[]', now()) \
    ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name, \
        given_name = EXCLUDED.given_name, family_name = EXCLUDED.family_name, \
        primary_email = EXCLUDED.primary_email, status = EXCLUDED.status, \
        contact_methods = EXCLUDED.contact_methods, auth_methods = EXCLUDED.auth_methods, \
        password_credential_id = EXCLUDED.password_credential_id, updated_at = EXCLUDED.updated_at";
/// `syncUserEmailLookups`, for an address nobody has proved.
const ADDRESS: &str = "INSERT INTO auth_identity_user_emails \
        (email, user_id, contact_method_id, is_verified, updated_at) \
    VALUES ($1, $2, $3, false, now()) \
    ON CONFLICT (email) DO UPDATE SET contact_method_id = EXCLUDED.contact_method_id, \
        is_verified = EXCLUDED.is_verified, updated_at = EXCLUDED.updated_at \
        WHERE auth_identity_user_emails.user_id = EXCLUDED.user_id";
/// `upsertActiveAuthIdentityMembershipMirror`
const MEMBERSHIP: &str = "INSERT INTO auth_identity_user_memberships \
        (membership_id, user_id, account_id, role_key, role_permissions, status, updated_at) \
    VALUES ($1, $2, $3, 'owner', $4::text::jsonb, 'active', now()) \
    ON CONFLICT (membership_id) DO UPDATE SET user_id = EXCLUDED.user_id, \
        account_id = EXCLUDED.account_id, role_key = EXCLUDED.role_key, \
        role_permissions = EXCLUDED.role_permissions, status = EXCLUDED.status, \
        updated_at = EXCLUDED.updated_at";

pub fn keys<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Option<Keys> {
    let is_developed = setting(admission::ENVIRONMENT).is_some_and(|it| DEVELOPING.contains(&it));
    let internal = setting(guests::SECRET);
    let internal = internal.filter(|secret| js::trim(secret) != KNOWN || is_developed);
    Keys::of(setting(KEY), setting(OLDER_KEYS), internal)
}

pub struct Registering {
    tries: Attempts,
    keys: Option<Keys>,
    is_closed: bool,
}

/// Who else has a part in it.
#[derive(Clone, Copy)]
pub struct With<'a> {
    pub identity: &'a Pool,
    pub admission: &'a Admission,
    pub passwords: &'a Passwords,
}

/// What somebody says of themselves.
struct Said {
    password: Option<String>,
    name: String,
    given: String,
    family: String,
}

impl Said {
    fn read(body: &Value) -> Result<Self, Failed> {
        let some = |name: &str| match is_said(&body[name]) {
            true => member(body, name).map(Some),
            false => Ok(None),
        };
        Ok(Self {
            password: some("password")?,
            name: member(body, "displayName")?,
            given: some("givenName")?.unwrap_or_default(),
            family: some("familyName")?.unwrap_or_default(),
        })
    }
}

impl Registering {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            tries: Attempts::by_place(hosted, MOST, BY_PLACE),
            keys: keys(|name| hosted.setting(name)),
            is_closed: is_closed(hosted.setting(PROFILE), hosted.setting(OPENED)),
        }
    }

    fn keys(&self) -> Result<&Keys, Failed> {
        let keys = self.keys.as_ref();
        keys.ok_or_else(|| Failed("no key signs what is agreed to".into()))
    }

    /// `registrationConsentFrom`: what somebody agreed to whom another way than `POST /register` registers. Who brought
    /// nothing was not asked, and is registered only while nothing has to be agreed to. What they brought counts as it
    /// is or not at all.
    pub fn brought(&self, sent: Option<&Value>) -> Result<Result<Agreed, Answer>, Failed> {
        match sent.filter(|sent| !sent.is_null()) {
            None => Ok(Ok(Agreed::NOTHING)),
            sent => Ok(self.keys()?.agreed(sent, now()?)),
        }
    }

    /// What has to be agreed to.
    pub async fn consent(&self, identity: &Pool) -> Result<Answer, Failed> {
        let required = Required::now(&mut identity.session().await?).await?;
        self.keys()?.mint(&required, now()?)
    }

    pub fn closed(&self) -> Option<Answer> {
        let refused = Answer::error(StatusCode::FORBIDDEN, "registration_disabled", CLOSED);
        self.is_closed.then_some(refused)
    }

    pub async fn register(
        &self,
        changes: &Changes<'_>,
        lifetimes: Lifetimes,
        with: With<'_>,
        body: &Value,
        from: &str,
    ) -> Result<Answer, Ended> {
        // Before anything is counted or stored: nobody can agree to what nobody signed.
        let keys = self.keys()?;
        let said = Said::read(body)?;
        // Three in an hour are few for somebody who is choosing a password.
        if let Some(weak) = said.password.as_deref().and_then(weakness) {
            return Ok(password_change::weak(weak));
        }
        let db = changes.db;
        if let Some(refused) = self.tries.one_more(db, Try { who: "", from }).await? {
            return Ok(refused);
        }
        let email = js::trim(&member(body, "email")?).to_lowercase();
        let is_founder = match with.admission.admitted(db, &email).await? {
            Ok(is_founder) => is_founder,
            Err(refused) => return Ok(refused),
        };
        if is_known(db, &email).await? {
            return Ok(taken());
        }
        let since = first_proof::clock(changes).await?;
        let agreed = match keys.agreed(body.get("registrationConsent"), now()?) {
            Ok(agreed) => agreed,
            Err(refused) => return Ok(refused),
        };
        // Made before anybody is, so that nobody is there without the password they chose because others were
        // compared for too long.
        let hash = match &said.password {
            None => None,
            Some(password) => {
                let Some(turn) = with.passwords.turn().await? else {
                    return Ok(Answer::busy());
                };
                Some(turn.hash(password.clone()).await?)
            }
        };

        let (trace, theirs) = (changes.context.trace.clone(), Commits::default());
        let identity = ForAuth::new(with.identity, changes.marketplace, trace, &theirs);
        let named = Named {
            name: &said.name,
            given: &said.given,
            family: &said.family,
            agreed,
        };
        let registered = identity.register((Sort::Email, &email), named, is_founder);
        let registered = match registered.await? {
            Ok(registered) => registered,
            Err(refused) if is_about_consent(&refused) => return Ok(refused),
            Err(refused) => return reached::refused_by_identity(refused).map_err(Ended::from),
        };
        let evidence = Evidence {
            user: &registered.user,
            since: Some(&since),
            settles: false,
            selection: None,
        };
        let password = if registered.was_there {
            match theirs_already(db, with, &registered.user, &said).await? {
                Ok(id) => Some(id),
                Err(refused) => return Ok(refused),
            }
        } else if let Some(hash) = hash {
            let id = create_id("crd");
            identity
                .attach_password(&registered.user, &id, false)
                .await?;
            passwords::keep(changes, evidence, (&id, &hash)).await?;
            Some(id)
        } else {
            None
        };
        mirror(db, &registered, &email, &said, password.as_deref()).await?;

        let memberships = [reached::owner_of(&registered)];
        let proven = Proven {
            evidence,
            method: match said.password {
                Some(_) => "password",
                None => "magic-link",
            },
            account: Some(&registered.account),
            destination: None,
            memberships: Some(&memberships),
        };
        let mut told = changes.sign_in(lifetimes, proven).await?.told();
        told["accountId"] = json!(registered.account);
        changes.commits.put_first(&theirs);
        Ok(Answer::new(StatusCode::CREATED, told))
    }
}

/// Whether Auth knows who has this address, which is trimmed and in small letters.
pub async fn is_known(db: &Pool, email: &str) -> Result<bool, Failed> {
    Ok(!rows::all(db, HAS, &[Bind::Text(email)]).await?.is_empty())
}

/// Somebody registered this address a moment ago. Only the password they chose shows that it is the same person.
/// Without one that counts it takes as long. One that they may not sign in with shows nothing.
async fn theirs_already(
    db: &Pool,
    with: With<'_>,
    user: &str,
    said: &Said,
) -> Result<Result<String, Answer>, Ended> {
    let stored = Stored::of(db, user).await?;
    let Some(turn) = with.passwords.turn().await? else {
        return Ok(Err(Answer::busy()));
    };
    let password = said.password.clone().unwrap_or_default();
    let hash = stored.as_ref().map(|stored| stored.hash.clone());
    let (compared, _) = turn.compare(password, hash).await?;
    let stored = stored.filter(|stored| !stored.is_set_aside && compared != Compared::Wrong);
    let Some(stored) = stored else {
        return Ok(Err(taken()));
    };
    Ok(
        match switched_off::is_off(with.identity, user, "password").await? {
            true => Err(taken()),
            false => Ok(stored.id),
        },
    )
}

/// What Auth reads of them before its projections have.
async fn mirror(
    db: &Pool,
    registered: &Registered,
    email: &str,
    said: &Said,
    password: Option<&str>,
) -> Result<(), Failed> {
    let Registered {
        user,
        account,
        membership,
        ..
    } = registered;
    let name = match js::trim(&said.name) {
        "" => email,
        name => name,
    };
    let of = [Bind::Text(account), Bind::Text(name)];
    rows::all(db, reached::MIRROR, &of).await?;

    let first = format!("{user}-primary-email");
    let contacts = json!([{
        "contactMethodId": first,
        "type": "email",
        "value": email,
        "verifiedAt": null,
    }]);
    let ways = match said.password {
        Some(_) => json!(["password"]),
        None => json!([]),
    };
    let (contacts, ways) = (contacts.to_string(), ways.to_string());
    let texts = [
        user,
        &said.name,
        &said.given,
        &said.family,
        email,
        &contacts,
        &ways,
    ];
    let mut of: Vec<Bind<'_>> = texts.into_iter().map(Bind::Text).collect();
    of.push(Bind::Maybe(password));
    rows::all(db, USER, &of).await?;
    rows::all(db, ADDRESS, &[email, user, &first].map(Bind::Text)).await?;
    let may = json!(of_role(reached::OWNER)).to_string();
    let of = [membership, user, account, &may].map(|it| Bind::Text(it));
    rows::all(db, MEMBERSHIP, &of).await?;
    Ok(())
}

/// `readRegistrationConsentRejection`, of what Identity says after it was agreed to.
pub fn is_about_consent(refused: &Answer) -> bool {
    let code = refused.body["error"]["code"].as_str().unwrap_or_default();
    refused.status == StatusCode::BAD_REQUEST && code.starts_with("registration_consent_")
}

fn is_closed(profile: Option<&str>, opened: Option<&str>) -> bool {
    let opened = js::trim(opened.unwrap_or_default()).to_lowercase();
    let is_landing = js::trim(profile.unwrap_or_default()) == "landing";
    is_landing && !YES.contains(&opened.as_str())
}

/// `emailAlreadyTaken`
fn taken() -> Answer {
    let (code, why) = ("email_already_taken", passkey_making::TAKEN);
    Answer::error(StatusCode::CONFLICT, code, why)
}

pub fn now() -> Result<i64, Failed> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok();
    let now = now.and_then(|now| i64::try_from(now.as_millis()).ok());
    now.ok_or_else(|| Failed("the clock is out of its range".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nobody_registers_before_the_launch_unless_it_is_said() {
        for (profile, opened, closed) in [
            (None, None, false),
            (Some("marketplace"), None, false),
            (Some("landing"), None, true),
            (Some("landing"), Some("false"), true),
            (Some("landing"), Some(" True "), false),
            (Some("landing"), Some("1"), false),
        ] {
            assert_eq!(is_closed(profile, opened), closed, "{profile:?} {opened:?}");
        }
    }

    #[test]
    fn what_is_empty_is_not_said() {
        let said = Said::read(&json!({ "password": "", "givenName": 0, "familyName": null }));
        let said = said.unwrap();
        assert_eq!(said.password, None);
        assert_eq!([said.name, said.given, said.family], [""; 3]);
        let said =
            Said::read(&json!({ "password": 123, "displayName": " Ada ", "givenName": " A " }));
        let said = said.unwrap();
        assert_eq!(said.password.as_deref(), Some("123"));
        assert_eq!([said.name, said.given], [" Ada ", " A "]);
    }

    #[test]
    fn only_a_refusal_about_what_was_agreed_to_is_told_as_it_is() {
        let of = |status, code: &str| is_about_consent(&Answer::error(status, code, "why"));
        assert!(of(StatusCode::BAD_REQUEST, "registration_consent_expired"));
        assert!(!of(StatusCode::CONFLICT, "registration_consent_expired"));
        assert!(!of(
            StatusCode::BAD_REQUEST,
            "registration_operation_contact_required"
        ));
    }
}
