//! Signing in or registering with what was sent to somebody, once it is used up: what `POST /phone-code/consume` and
//! `POST /magic-link/consume` of `support/api-support` have in common.
//!
//! Whoever had the code or the link has shown that the number or the address is theirs. That is stored first, and
//! then it lets them in.

use crate::{
    admission::Admission,
    agent_grants::AgentGrants,
    changes::{Changes, Ended, Evidence},
    first_proof::{self, Proof, Stands},
    passwords,
    registering::{Registering, is_about_consent},
    starting::{Lifetimes, Membership, Proven, is_unavailable},
    switched_off,
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::of_role;
use chase_sets_event_store::Pool;
use chase_sets_identity_api::for_auth::{ForAuth, Named, Registered, Sort};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const OWNER: &str = "owner";
/// What signs somebody in with codes, as `auth_methods` has it.
const BY_CODE: &str = "sms-code";

/// `getAuthIdentityUser`
const BY_ID: &str = "SELECT user_id, status, contact_methods, auth_methods \
    FROM auth_identity_users WHERE user_id = $1";
/// `getAuthIdentityUserByPhone`
const BY_PHONE: &str = "SELECT users.user_id, users.status, users.contact_methods, users.auth_methods \
    FROM auth_identity_user_phones AS phones \
    INNER JOIN auth_identity_users AS users ON users.user_id = phones.user_id \
    WHERE phones.phone = $1";
/// `getAuthIdentityUserByEmail`
const BY_EMAIL: &str = "SELECT users.user_id, users.status, users.contact_methods, users.auth_methods \
    FROM auth_identity_user_emails AS emails \
    INNER JOIN auth_identity_users AS users ON users.user_id = emails.user_id \
    WHERE emails.email = $1";
/// `insertCreatedAuthIdentityAccountMirror`: what the projection has written already stays as it is.
pub const MIRROR: &str = "INSERT INTO auth_identity_accounts \
        (account_id, name, display_name, account_type, status, updated_at) \
    VALUES ($1, '', $2, 'personal', 'active', now()) ON CONFLICT (account_id) DO NOTHING";

/// Who else has a part in it: Identity, and where the grants of agents end.
#[derive(Clone, Copy)]
pub struct With<'a> {
    pub identity: &'a Pool,
    pub admission: &'a Admission,
    pub registering: &'a Registering,
    /// Whose sign-in the request comes from.
    pub own: Option<&'a str>,
}

/// What somebody has shown to be theirs, and what they ask for.
#[derive(Clone, Copy)]
pub struct Shown<'a> {
    /// A number, or an address that is trimmed and in small letters.
    pub contact: (Sort, &'a str),
    /// What the sign-in was made with.
    pub method: &'static str,
    /// The account they sign in for. Whoever is new has only their own.
    pub account: Option<&'a str>,
    /// What whoever is new wants to be called.
    pub name: Option<&'a str>,
    /// Why nobody is signed in by what is no good.
    pub refused: &'static str,
    /// What whoever is new agreed to, as the request holds it.
    pub brought: Option<&'a Value>,
    /// What makes the code or the link good again until it is over, and which one that is.
    pub again: (&'static str, &'a str),
}

impl Shown<'_> {
    /// To whoever may not sign in like this, as for a code or a link that is no good.
    async fn refused_to(&self, with: With<'_>, user: &str) -> Result<Option<Answer>, Failed> {
        let is_off = switched_off::is_off(with.identity, user, self.method).await?;
        let refused = || Answer::new(StatusCode::UNAUTHORIZED, json!({ "error": self.refused }));
        Ok(is_off.then(refused))
    }

    /// To whoever did not agree to what is asked now. Nothing was made, so the same code or link lets them in once they
    /// have.
    async fn unagreed(&self, db: &Pool, refused: Answer) -> Result<Answer, Ended> {
        let (sql, id) = self.again;
        rows::all(db, sql, &[Bind::Text(id)]).await?;
        Ok(refused)
    }
}

/// Somebody who is there already, as Auth knows them.
pub struct Known {
    pub id: String,
    pub status: String,
    /// Whether that is how they are reached, and whether they have shown it to be theirs.
    pub is_reached: bool,
    pub is_verified: bool,
    has_codes: bool,
}

impl Known {
    fn read(row: &Map<String, Value>, (sort, wanted): (Sort, &str)) -> Option<Self> {
        let text = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
        let is_it = |it: &Value| {
            let value = it["value"].as_str();
            match sort {
                Sort::Phone => it["type"] == "phone" && value == Some(wanted),
                Sort::Email => {
                    let is_wanted = |value: &str| js::trim(value).to_lowercase() == wanted;
                    it["type"] == "email" && value.is_some_and(is_wanted)
                }
            }
        };
        let mut contacts = row.get("contact_methods")?.as_array()?.iter();
        let own = contacts.find(|it| is_it(it));
        let ways = row.get("auth_methods")?.as_array()?;
        Some(Self {
            id: text("user_id")?,
            status: text("status")?,
            is_reached: own.is_some(),
            is_verified: own
                .and_then(|own| own["verifiedAt"].as_str())
                .is_some_and(|at| !at.is_empty()),
            has_codes: ways.iter().any(|way| way == BY_CODE),
        })
    }
}

/// Who has this number or address, as Auth knows them.
pub async fn known(db: &Pool, contact: (Sort, &str)) -> Result<Option<Known>, Failed> {
    find(db, None, contact).await
}

/// The same of this person where one is named, however they are reached by now.
pub async fn find(
    db: &Pool,
    user: Option<&str>,
    contact: (Sort, &str),
) -> Result<Option<Known>, Failed> {
    let (sql, by) = match (user, contact) {
        (Some(user), _) => (BY_ID, user),
        (None, (Sort::Phone, phone)) => (BY_PHONE, phone),
        (None, (Sort::Email, email)) => (BY_EMAIL, email),
    };
    let known = rows::all(db, sql, &[Bind::Text(by)]).await?.pop();
    let known = known.map(|row| Known::read(&row, contact).ok_or_else(rows::unread));
    known.transpose()
}

/// `user` is who it was sent to, if somebody had the address or the number by then.
pub async fn sign_in(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    with: With<'_>,
    user: Option<&str>,
    shown: Shown<'_>,
) -> Result<Answer, Ended> {
    match find(changes.db, user, shown.contact).await? {
        Some(known) => known_one(changes, lifetimes, with, &known, shown).await,
        None => new_one(changes, lifetimes, with, shown).await,
    }
}

/// Of a proof that it is theirs: None where it is refused.
pub async fn proved(
    changes: &Changes<'_>,
    with: With<'_>,
    (user, is_verified): (&str, bool),
    contact: (Sort, &str),
) -> Result<Option<Stands>, Ended> {
    // As in the TypeScript, the answer names nothing that Identity stored for it.
    let unsaid = Commits::default();
    let trace = changes.context.trace.clone();
    let identity = ForAuth::new(with.identity, changes.marketplace, trace.clone(), &unsaid);
    let grants = AgentGrants {
        db: with.identity,
        marketplace: changes.marketplace,
        trace,
    };
    let proof = Proof {
        user,
        contact,
        is_verified,
        is_own: with.own == Some(user),
    };
    first_proof::apply(changes, &identity, &grants, proof).await
}

async fn known_one(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    with: With<'_>,
    known: &Known,
    shown: Shown<'_>,
) -> Result<Answer, Ended> {
    if is_unavailable(Some(&known.status)) {
        return Ok(passwords::unavailable());
    }
    if let Some(refused) = shown.refused_to(with, &known.id).await? {
        return Ok(refused);
    }
    let proof = (known.id.as_str(), known.is_verified);
    let Some(stands) = proved(changes, with, proof, shown.contact).await? else {
        return Ok(passwords::unavailable());
    };
    let theirs = Commits::default();
    let trace = changes.context.trace.clone();
    let identity = ForAuth::new(with.identity, changes.marketplace, trace, &theirs);
    let is_address = shown.contact.0 == Sort::Email;
    // Of an address Identity is asked whatever Auth knows, which may be behind.
    if is_address || !known.is_verified {
        identity.verify(&known.id, shown.contact).await?;
    }
    if !is_address && !known.has_codes {
        identity.sign_in_by_code(&known.id).await?;
    }
    let proven = Proven {
        evidence: Evidence {
            user: &known.id,
            since: Some(&stands.since),
            settles: stands.has_ended,
            selection: None,
        },
        method: shown.method,
        account: shown.account,
        destination: None,
        memberships: None,
    };
    let given = changes.sign_in(lifetimes, proven).await?;
    // As in the TypeScript, only a link tells what Identity stored for it.
    if is_address {
        changes.commits.put_first(&theirs);
    }
    Ok(Answer::ok(stands.told(given.told())))
}

async fn new_one(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    with: With<'_>,
    shown: Shown<'_>,
) -> Result<Answer, Ended> {
    let began = Stands {
        since: first_proof::clock(changes).await?,
        has_ended: false,
    };
    let (sort, value) = shown.contact;
    let is_address = sort == Sort::Email;
    let email = if is_address { value } else { "" };
    let is_founder = match with.admission.admitted(changes.db, email).await? {
        Ok(is_founder) => is_founder,
        Err(refused) => return Ok(refused),
    };
    let name = shown.name.map(js::trim);
    let name = name.filter(|name| !name.is_empty());
    let name = name.unwrap_or_else(|| called(value));
    let agreed = match with.registering.brought(shown.brought)? {
        Ok(agreed) => agreed,
        Err(refused) => return shown.unagreed(changes.db, refused).await,
    };

    let theirs = Commits::default();
    let trace = changes.context.trace.clone();
    let identity = ForAuth::new(with.identity, changes.marketplace, trace, &theirs);
    let named = Named {
        agreed,
        ..Named::only(name)
    };
    let registered = identity.register(shown.contact, named, is_founder);
    let registered = match registered.await? {
        Ok(registered) => registered,
        Err(refused) if is_about_consent(&refused) => {
            return shown.unagreed(changes.db, refused).await;
        }
        Err(refused) => return refused_by_identity(refused).map_err(Ended::from),
    };
    if registered.was_there
        && let Some(refused) = shown.refused_to(with, &registered.user).await?
    {
        return Ok(refused);
    }
    let stands = match registered.was_there {
        true => proved(changes, with, (&registered.user, false), shown.contact).await?,
        false => Some(began),
    };
    let Some(stands) = stands else {
        return Ok(passwords::unavailable());
    };
    // A number is registered as one that is theirs, and an address is not.
    if is_address {
        identity.verify(&registered.user, shown.contact).await?;
    }
    let mirror = [Bind::Text(&registered.account), Bind::Text(name)];
    rows::all(changes.db, MIRROR, &mirror).await?;
    let memberships = [owner_of(&registered)];
    let proven = Proven {
        evidence: Evidence {
            user: &registered.user,
            since: Some(&stands.since),
            settles: stands.has_ended,
            selection: None,
        },
        method: shown.method,
        account: Some(&registered.account),
        destination: None,
        memberships: Some(&memberships),
    };
    let given = changes.sign_in(lifetimes, proven).await?;
    changes.commits.put_first(&theirs);
    Ok(Answer::ok(stands.told(given.told())))
}

/// `createOwnedUserDisplayName`
pub fn called(contact: &str) -> &str {
    contact.split('@').next().unwrap_or(contact)
}

/// What Identity refuses a registration with that whoever asked is told: a name it does not take, or that
/// somebody else was first.
pub fn refused_by_identity(refused: Answer) -> Result<Answer, Failed> {
    let code = refused.body["error"]["code"].as_str().unwrap_or_default();
    let is_name = NAMES_REFUSED.contains(&code);
    match refused.status {
        StatusCode::BAD_REQUEST if is_name => {
            let body = json!({ "error": { "code": code } });
            Ok(Answer::new(StatusCode::BAD_REQUEST, body))
        }
        StatusCode::CONFLICT => Ok(refused),
        status => Err(Failed(format!(
            "Identity answered a registration with {status}"
        ))),
    }
}

/// `isDisplayNameRejectionCode`
pub const NAMES_REFUSED: [&str; 4] = [
    "text_control_character",
    "text_direction_override",
    "text_unsafe_link",
    "text_duplicate_link",
];

/// What `membershipsOverride` holds of somebody new.
pub fn owner_of(registered: &Registered) -> Membership {
    member_of([&registered.membership, &registered.account], OWNER)
}

/// The same of somebody with this role in an account.
pub fn member_of([id, account]: [&str; 2], role: &str) -> Membership {
    let membership = json!({
        "membershipId": id,
        "accountId": account,
        "roleKey": role,
        "status": "active",
        "rolePermissions": of_role(role),
    });
    match membership {
        Value::Object(membership) => membership,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn somebody_is_called_as_they_are_reached() {
        assert_eq!(called("+15550100199"), "+15550100199");
        assert_eq!(called("ada@example.test"), "ada");
    }

    #[test]
    fn what_is_known_of_somebody_is_read_from_their_row() {
        let row = |contacts: Value| {
            let row = json!({ "user_id": "usr_1", "status": "active", "contact_methods": contacts,
                "auth_methods": ["password", "sms-code"] });
            row.as_object().unwrap().clone()
        };
        let known = |contacts| Known::read(&row(contacts), (Sort::Phone, "+1555")).unwrap();
        let phone = |at: Value| json!([{ "type": "phone", "value": "+1555", "verifiedAt": at }]);
        assert!(known(phone(json!("2026-01-02T03:04:05.678Z"))).is_verified);
        assert!(known(json!([])).has_codes);
        for other in [
            phone(Value::Null),
            json!([{ "type": "email", "value": "+1555", "verifiedAt": "2026" }]),
            json!([{ "type": "phone", "value": "+1666", "verifiedAt": "2026" }]),
        ] {
            assert!(!known(other).is_verified);
        }
        let known = |contacts| Known::read(&row(contacts), (Sort::Email, "a@example.test"));
        let address = |value: &str| {
            json!([{ "type": "phone", "value": "a@example.test", "verifiedAt": "2026" },
            { "type": "email", "value": value, "verifiedAt": "2026" }])
        };
        for (value, is_verified) in [(" A@Example.test ", true), ("b@example.test", false)] {
            assert_eq!(known(address(value)).unwrap().is_verified, is_verified);
        }
    }

    #[test]
    fn only_a_name_and_a_conflict_are_told() {
        let answer = |status, code: &str| Answer::error(status, code, "why");
        for code in NAMES_REFUSED {
            let told = refused_by_identity(answer(StatusCode::BAD_REQUEST, code)).unwrap();
            assert_eq!(told.body, json!({ "error": { "code": code } }));
        }
        let taken = answer(StatusCode::CONFLICT, "display_name_already_taken");
        assert_eq!(refused_by_identity(taken.clone()), Ok(taken));
        assert!(refused_by_identity(answer(StatusCode::BAD_REQUEST, "validation_failed")).is_err());
    }
}
