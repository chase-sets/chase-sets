//! Signing in or registering with a code that was sent to a phone: `POST /phone-code/consume` of
//! `support/api-support/phone-code-routes.ts`.

use crate::{
    admission::Admission,
    agent_grants::AgentGrants,
    attempts::{Attempts, Surface, Try},
    changes::{Changes, Ended, Evidence},
    first_proof::{self, Proof, Stands},
    member, passwords, requests, secrets,
    starting::{Lifetimes, Membership, Proven, is_unavailable},
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed, Hosted, Limit,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::role_permissions;
use chase_sets_event_store::Pool;
use chase_sets_identity_api::for_auth::{ForAuth, Registered, Sort};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const NO_CODE: &str = "Phone and code are required.";
pub const REFUSED: &str = "Phone code is invalid or has expired.";
const METHOD: &str = "sms-code";
const OWNER: &str = "owner";
/// `PHONE_CODE_MAX_FAILED_ATTEMPTS`: a code is worth nothing after so many wrong tries.
const MOST_WRONG: i64 = 5;

const fn ten_minutes(max: u32) -> Limit {
    Limit {
        max,
        window_ms: 10 * 60 * 1000,
        disabled: false,
    }
}
pub const BY_WHOM: Limit = ten_minutes(MOST_WRONG as u32);
pub const BY_PLACE: Limit = ten_minutes(10);
pub const TRIES: [Surface; 2] = [
    Surface {
        name: "auth.phone-code.consume.identifier",
        key: "AUTH_PHONE_CODE_CONSUME_IDENTIFIER",
    },
    Surface {
        name: "auth.phone-code.consume.ip",
        key: "AUTH_PHONE_CODE_CONSUME_IP",
    },
];

/// `verifyPhoneCodeToken`: the right code uses it up, and a wrong one counts.
const VERIFY: &str = "WITH active_phone_code AS ( \
        SELECT token_id, code_hash = $3 AS code_matches FROM identity_phone_code_tokens \
        WHERE token_id = $1 AND phone = $2 AND consumed_at IS NULL AND invalidated_at IS NULL \
            AND expires_at > now() \
        FOR UPDATE \
    ) \
    UPDATE identity_phone_code_tokens AS token \
    SET consumed_at = CASE WHEN active.code_matches THEN now() ELSE token.consumed_at END, \
        invalidated_at = CASE \
            WHEN NOT active.code_matches AND token.failed_attempt_count + 1 >= $4 THEN now() \
            ELSE token.invalidated_at END, \
        failed_attempt_count = CASE WHEN active.code_matches THEN token.failed_attempt_count \
            ELSE token.failed_attempt_count + 1 END, \
        delivery_code = CASE \
            WHEN active.code_matches OR token.failed_attempt_count + 1 >= $4 THEN NULL \
            ELSE token.delivery_code END \
    FROM active_phone_code AS active WHERE token.token_id = active.token_id \
    RETURNING token.user_id, active.code_matches";
/// `getAuthIdentityUser`
const BY_ID: &str = "SELECT user_id, status, contact_methods, auth_methods \
    FROM auth_identity_users WHERE user_id = $1";
/// `getAuthIdentityUserByPhone`
const BY_PHONE: &str = "SELECT users.user_id, users.status, users.contact_methods, users.auth_methods \
    FROM auth_identity_user_phones AS phones \
    INNER JOIN auth_identity_users AS users ON users.user_id = phones.user_id \
    WHERE phones.phone = $1";
/// `insertCreatedAuthIdentityAccountMirror`: what the projection has written already stays as it is.
pub const MIRROR: &str = "INSERT INTO auth_identity_accounts \
        (account_id, name, display_name, account_type, status, updated_at) \
    VALUES ($1, '', $2, 'personal', 'active', now()) ON CONFLICT (account_id) DO NOTHING";

pub struct PhoneCodes {
    tries: Attempts,
}

/// Who else has a part in it: Identity, and where the grants of agents end.
pub struct With<'a> {
    pub identity: &'a Pool,
    pub admission: &'a Admission,
    /// Whose sign-in the request comes from.
    pub own: Option<&'a str>,
}

/// Somebody who is there already, as Auth knows them.
struct Known {
    id: String,
    status: String,
    is_verified: bool,
    has_codes: bool,
}

impl Known {
    fn read(row: &Map<String, Value>, phone: &str) -> Option<Self> {
        let text = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
        let mut contacts = row.get("contact_methods")?.as_array()?.iter();
        let own = contacts.find(|it| it["type"] == "phone" && it["value"] == phone);
        let ways = row.get("auth_methods")?.as_array()?;
        Some(Self {
            id: text("user_id")?,
            status: text("status")?,
            is_verified: own
                .and_then(|own| own["verifiedAt"].as_str())
                .is_some_and(|at| !at.is_empty()),
            has_codes: ways.iter().any(|way| way == METHOD),
        })
    }
}

impl PhoneCodes {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            tries: Attempts::new(hosted, [BY_WHOM, BY_PLACE], TRIES),
        }
    }

    pub async fn sign_in(
        &self,
        changes: &Changes<'_>,
        lifetimes: Lifetimes,
        with: With<'_>,
        body: &Value,
        from: &str,
    ) -> Result<Answer, Ended> {
        let db = changes.db;
        let token = member(body, "tokenId")?;
        let phone = requests::phone(&member(body, "phone")?);
        let code = digits(&member(body, "code")?);
        if phone.is_empty() {
            return Ok(requests::no_phone());
        }
        if code.is_empty() {
            return Ok(told(StatusCode::BAD_REQUEST, NO_CODE));
        }
        let who = format!("phone:{phone}");
        if let Some(refused) = self.tries.one_more(db, Try { who: &who, from }).await? {
            return Ok(refused);
        }
        let hash = secrets::hashed(&format!("{phone}:{code}"));
        let verify = [
            Bind::Text(js::trim(&token)),
            Bind::Text(&phone),
            Bind::Text(&hash),
            Bind::Whole(MOST_WRONG),
        ];
        let used = rows::all(db, VERIFY, &verify).await?.pop();
        let Some(used) = used.filter(|used| used["code_matches"] == true) else {
            return Ok(told(StatusCode::UNAUTHORIZED, REFUSED));
        };

        let (sql, by) = match used["user_id"].as_str() {
            Some(user) => (BY_ID, user),
            None => (BY_PHONE, phone.as_str()),
        };
        let known = rows::all(db, sql, &[Bind::Text(by)]).await?.pop();
        let known = known.map(|row| Known::read(&row, &phone).ok_or_else(rows::unread));
        match known.transpose()? {
            Some(known) => known_one(changes, lifetimes, with, &known, &phone, body).await,
            None => new_one(changes, lifetimes, with, &phone, body).await,
        }
    }
}

/// `normalizePhoneCode`
fn digits(code: &str) -> String {
    let is_kept = |it: &char| *it != '-' && !js::is_whitespace(*it);
    js::trim(code).chars().filter(is_kept).collect()
}

fn told(status: StatusCode, why: &str) -> Answer {
    Answer::new(status, json!({ "error": why }))
}

/// Of a proof of this number: None where it is refused.
async fn proved(
    changes: &Changes<'_>,
    with: &With<'_>,
    (user, is_verified): (&str, bool),
    phone: &str,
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
        contact: (Sort::Phone, phone),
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
    phone: &str,
    body: &Value,
) -> Result<Answer, Ended> {
    if is_unavailable(Some(&known.status)) {
        return Ok(passwords::unavailable());
    }
    let proof = (known.id.as_str(), known.is_verified);
    let Some(stands) = proved(changes, &with, proof, phone).await? else {
        return Ok(passwords::unavailable());
    };
    let unsaid = Commits::default();
    let trace = changes.context.trace.clone();
    let identity = ForAuth::new(with.identity, changes.marketplace, trace, &unsaid);
    if !known.is_verified {
        identity.verify(&known.id, (Sort::Phone, phone)).await?;
    }
    if !known.has_codes {
        identity.sign_in_by_code(&known.id).await?;
    }
    let proven = Proven {
        evidence: Evidence {
            user: &known.id,
            since: Some(&stands.since),
            settles: stands.has_ended,
            selection: None,
        },
        method: METHOD,
        account: body["accountId"].as_str(),
        destination: None,
        memberships: None,
    };
    let given = changes.sign_in(lifetimes, proven).await?;
    Ok(Answer::ok(stands.told(given.told())))
}

async fn new_one(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    with: With<'_>,
    phone: &str,
    body: &Value,
) -> Result<Answer, Ended> {
    let began = Stands {
        since: first_proof::clock(changes).await?,
        has_ended: false,
    };
    if let Some(refused) = with.admission.refused(changes.db, "").await? {
        return Ok(refused);
    }
    let name = body["displayName"].as_str().map(js::trim);
    let name = name
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| called(phone));

    let theirs = Commits::default();
    let trace = changes.context.trace.clone();
    let identity = ForAuth::new(with.identity, changes.marketplace, trace, &theirs);
    let registered = match identity.register((Sort::Phone, phone), name).await? {
        Ok(registered) => registered,
        Err(refused) => return refused_by_identity(refused).map_err(Ended::from),
    };
    let stands = match registered.was_there {
        true => proved(changes, &with, (&registered.user, false), phone).await?,
        false => Some(began),
    };
    let Some(stands) = stands else {
        return Ok(passwords::unavailable());
    };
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
        method: METHOD,
        account: Some(&registered.account),
        destination: None,
        memberships: Some(&memberships),
    };
    let given = changes.sign_in(lifetimes, proven).await?;
    changes.commits.put_first(&theirs);
    Ok(Answer::ok(stands.told(given.told())))
}

/// `createOwnedUserDisplayName`
fn called(contact: &str) -> &str {
    contact.split('@').next().unwrap_or(contact)
}

/// What Identity refuses a registration with that whoever asked is told: a name it does not take, or that
/// somebody else was first.
fn refused_by_identity(refused: Answer) -> Result<Answer, Failed> {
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
fn owner_of(registered: &Registered) -> Membership {
    let membership = json!({
        "membershipId": registered.membership,
        "accountId": registered.account,
        "roleKey": OWNER,
        "status": "active",
        "rolePermissions": role_permissions(OWNER),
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
    fn a_code_is_the_same_however_it_is_written() {
        for (written, code) in [
            ("123456", "123456"),
            (" 123 456 ", "123456"),
            ("123-456", "123456"),
            ("12\u{a0}34\t- 56", "123456"),
            (" - ", ""),
            ("abc", "abc"),
        ] {
            assert_eq!(digits(written), code, "{written:?}");
        }
    }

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
        let known = |contacts| Known::read(&row(contacts), "+1555").unwrap();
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
