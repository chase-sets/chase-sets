//! What is done to a person without a key: `users/api/route.ts`, `users/api/contact-method-holder.ts` and
//! `decideUser`.

use crate::{
    commands::{Commands, Ended, refused, text, text_or},
    owners::{User, event},
    some,
};
use chase_sets_api_mounts::{
    Answer,
    rows::{self, Bind},
};
use chase_sets_event_store::NewEvent;
use chase_sets_projection_runner::{js, time};
use http::StatusCode;
use serde_json::{Value, json};

pub const CREATED: &str = "identity.user.created";
const REACHED: &str = "identity.user.contact-method-added";
pub const VERIFIED: &str = "identity.user.contact-method-verified";
pub const ENABLED: &str = "identity.user.auth-method-enabled";
const DISABLED: &str = "identity.user.auth-method-disabled";
const SUSPENDED: &str = "identity.user.suspended";
const REACTIVATED: &str = "identity.user.reactivated";

/// `AuthMethodKey`
pub const WAYS: [&str; 5] = [
    "password",
    "magic-link",
    "passkey",
    "sms-code",
    "social-login",
];
/// Of which one is a code to a phone.
pub const BY_CODE: &str = "sms-code";
const PASSKEY: &str = "passkey";
pub const UNMADE: &str = "User must be created first.";
pub const IN_USE: &str = "Another user already has this contact method.";
pub const NO_SUCH_WAY: &str = "Auth method is invalid.";
pub const LAST: &str = "Nothing was changed. This is the only way left to sign in to this account. Set up another one first.";

/// `MAX_ATTEMPTS`
const MOST_TRIES: usize = 5;

/// `getUserByEmail` and `getUserByPhone`, as far as who it is.
const BY_EMAIL: &str = "SELECT users.user_id FROM identity_user_emails AS emails \
    INNER JOIN identity_users AS users ON users.user_id = emails.user_id WHERE emails.email = $1";
const BY_PHONE: &str = "SELECT users.user_id FROM identity_user_phones AS phones \
    INNER JOIN identity_users AS users ON users.user_id = phones.user_id WHERE phones.phone = $1";

/// `isPlatformAdminUser`: in any account, suspended or not.
const PLATFORM_ADMIN: &str = "SELECT user_id FROM identity_memberships \
    WHERE user_id = $1 AND role_key = 'platform-admin' AND status = 'active' LIMIT 1";

/// `POST /users`
pub async fn create(commands: &Commands<'_>, body: &Value) -> Result<Answer, Ended> {
    let given = body["userId"].as_str().unwrap_or_default();
    let id = crate::id(given, "usr", "userId")?;
    if let Some(email) = body["primaryEmail"].as_str() {
        is_free(commands, id, Sort::Email, email).await?;
    }
    let created = commands.carry_out(id, |user: &User| {
        if user.is_made {
            return Err(refused("User has already been created."));
        }
        let email = Sort::Email.told(text_or(body, "primaryEmail", "")?);
        if email.is_empty() {
            return Err(refused("Primary contact method is required."));
        }
        let created = json!({
            "userId": id,
            "displayName": js::trim(text(body, "displayName")?),
            "givenName": js::trim(text_or(body, "givenName", "")?),
            "familyName": js::trim(text_or(body, "familyName", "")?),
            "primaryEmail": email,
            "primaryContactMethod": {
                "contactMethodId": format!("{id}-primary-email"),
                "type": Sort::Email.name(),
                "value": email,
                "verifiedAt": null,
            },
        });
        Ok(Some(event(CREATED, created)))
    });
    Ok(Answer::new(StatusCode::CREATED, created.await?.told(id)))
}

/// `PUT /users/:id` without a key. Names there are already are stored once more.
pub async fn rename(commands: &Commands<'_>, id: &str, body: &Value) -> Result<Answer, Ended> {
    let done = commands.carry_out(id, |user: &User| {
        if !user.is_made {
            return Err(refused(UNMADE));
        }
        let names = [
            text(body, "displayName")?,
            text_or(body, "givenName", "")?,
            text_or(body, "familyName", "")?,
        ];
        Ok(Some(User::named(names.map(js::trim))?))
    });
    Ok(Answer::ok(done.await?.told(id)))
}

/// `POST /users/:id/contact-methods`
pub async fn reach(commands: &Commands<'_>, id: &str, body: &Value) -> Result<Answer, Ended> {
    let sort = body["contactMethodType"].as_str().and_then(Sort::read);
    let value = body["value"].as_str();
    if let (Some(sort), Some(value)) = (sort, value) {
        is_free(commands, id, sort, value).await?;
    }
    let contact = body["contactMethodId"].as_str().unwrap_or_default();
    let contact = crate::id(contact, "ctm", "contactMethodId")?;
    let done = commands.carry_out(id, |user: &User| {
        if !user.is_made {
            return Err(refused(UNMADE));
        }
        let sort = sort.ok_or_else(|| refused("contactMethodType must be email or phone."))?;
        let value = sort.told(text(body, "value")?);
        let mut contacts = user.contacts.iter();
        if contacts.any(|it| it.sort == sort.name() && it.value == value) {
            return Err(refused("Contact method already exists."));
        }
        let reached = json!({
            "contactMethodId": contact,
            "contactMethodType": sort.name(),
            "value": value,
        });
        Ok(Some(event(REACHED, reached)))
    });
    Ok(Answer::ok(done.await?.told(id)))
}

/// `parseContactMethodId`: the e-mail address a person was made with is named after the person, and every other
/// contact has an id of its own.
pub fn contact<'a>(given: &'a str, person: &str) -> Result<&'a str, Answer> {
    let is_first = js::trim(given).strip_prefix(person) == Some("-primary-email");
    if is_first {
        return Ok(js::trim(given));
    }
    crate::id(given, "ctm", "contactMethodId")
}

/// `POST /users/:id/contact-methods/:contactMethodId/verify`
pub async fn verify(
    commands: &Commands<'_>,
    id: &str,
    contact: &str,
    now: i64,
) -> Result<Answer, Ended> {
    let done = commands.carry_out(id, |user: &User| {
        if !user.is_made {
            return Err(refused(UNMADE));
        }
        if user.contacts.iter().all(|it| it.id != contact) {
            return Err(refused("Contact method does not exist."));
        }
        let verified = json!({ "contactMethodId": contact, "verifiedAt": time::iso(now) });
        Ok(Some(event(VERIFIED, verified)))
    });
    Ok(Answer::ok(done.await?.told(id)))
}

/// `POST /users/:id/auth-methods`. What somebody else switched off, only an administrator turns on again.
pub async fn sign_in_by(
    commands: &Commands<'_>,
    id: &str,
    way: Option<&str>,
    is_admin: bool,
) -> Result<Answer, Ended> {
    let way = known(way)?;
    let tries = if is_admin { 1 } else { MOST_TRIES };
    let decide = |user: &User| {
        let is_anothers = user.switched_off.by(way).is_some_and(|by| by != id);
        if !is_admin && is_anothers {
            return Err(crate::forbidden().into());
        }
        if !user.is_made {
            return Err(refused(UNMADE));
        }
        let is_new = !user.ways.contains(way);
        Ok(Vec::from_iter(is_new.then(|| about(ENABLED, way))))
    };
    changed(commands, id, tries, decide).await
}

/// `enableAuthMethodForAuth`: that they sign in this way, unless somebody switched it off. Then it stays off, but for
/// somebody who `turns_on` one by adding it anew while they are signed in by another.
pub async fn let_in_by(
    commands: &Commands<'_>,
    id: &str,
    way: &'static str,
    turns_on: bool,
) -> Result<(), Ended> {
    let decide = |user: &User| {
        if user.switched_off.has(way) && !turns_on {
            return Ok(vec![]);
        }
        if !user.is_made {
            return Err(refused(UNMADE));
        }
        let is_new = !user.ways.contains(way);
        Ok(Vec::from_iter(is_new.then(|| about(ENABLED, way))))
    };
    changed(commands, id, MOST_TRIES, decide).await.map(drop)
}

/// `disablePasskeySignInForAuth`: that no passkey is left. Nobody switches anything off by it.
pub async fn no_passkey_left(commands: &Commands<'_>, id: &str) -> Result<(), Ended> {
    let ended = commands.carry_out(id, |user: &User| {
        if !user.is_made {
            return Err(refused(UNMADE));
        }
        let is_listed = user.ways.contains(PASSKEY);
        Ok(is_listed.then(|| about(DISABLED, PASSKEY)))
    });
    ended.await.map(drop)
}

/// `DELETE /users/:id/auth-methods/:authMethod`. Nobody does it to their own last way to sign in, and nobody at
/// all to that of an administrator of the platform.
pub async fn sign_in_no_more_by(
    commands: &Commands<'_>,
    id: &str,
    way: Option<&str>,
) -> Result<Answer, Ended> {
    let way = known(way)?;
    let by = &commands.context.performed_by_user_id;
    let keeps_last = by == id
        || !rows::all(commands.db, PLATFORM_ADMIN, &[Bind::Text(id)])
            .await?
            .is_empty();
    let decide = |user: &User| switch_off(user, way, (id, by), keeps_last);
    changed(commands, id, MOST_TRIES, decide).await
}

/// `switchOffAuthMethod` and `SwitchOffAuthMethod`. `whose` is whose way it is, and who switches it off.
fn switch_off(
    user: &User,
    way: &'static str,
    (whose, by): (&str, &str),
    keeps_last: bool,
) -> Result<Vec<NewEvent>, Ended> {
    if !user.is_made {
        return Err(refused(UNMADE));
    }
    // What they switched off themselves they can undo, so somebody else's comes on top.
    let is_recorded = user
        .switched_off
        .by(way)
        .is_some_and(|before| before != whose || by == whose);
    let is_listed = user.ways.contains(way);
    if is_recorded {
        return Ok(Vec::from_iter(is_listed.then(|| about(DISABLED, way))));
    }
    if keeps_last && working(user).all(|other| other == way) {
        return Err(Answer::error(StatusCode::CONFLICT, "last_sign_in_method", LAST).into());
    }
    // Who reads the history refuses that one ends which never began.
    let begins = (!is_listed).then(|| about(ENABLED, way));
    Ok(begins.into_iter().chain([about(DISABLED, way)]).collect())
}

/// `workingAuthMethods`: the ways that get them in, as far as Identity knows.
fn working(user: &User) -> impl Iterator<Item = &'static str> {
    let proven = |sort: Sort| {
        let mut contacts = user.contacts.iter();
        contacts.any(|it| it.sort == sort.name() && it.is_verified)
    };
    WAYS.into_iter().filter(move |way| {
        let is_listed = user.ways.contains(*way);
        let works = match *way {
            "password" => is_listed && user.password.is_some(),
            "passkey" => is_listed && user.has_passkey,
            "social-login" => !user.logins.is_empty(),
            "sms-code" => is_listed && proven(Sort::Phone),
            // It works for whoever proved an address, and is not recorded as begun.
            _ => proven(Sort::Email),
        };
        works && !user.switched_off.has(way)
    })
}

fn known(way: Option<&str>) -> Result<&'static str, Ended> {
    let way = way.and_then(|way| WAYS.into_iter().find(|known| *known == way));
    let unknown = || Answer::error(StatusCode::BAD_REQUEST, "validation_error", NO_SUCH_WAY);
    way.ok_or_else(|| unknown().into())
}

fn about(kind: &'static str, way: &str) -> NewEvent {
    event(kind, json!({ "authMethod": way }))
}

/// Decides again, up to this many `tries`, when somebody else changed the person first.
async fn changed(
    commands: &Commands<'_>,
    id: &str,
    tries: usize,
    decide: impl Fn(&User) -> Result<Vec<NewEvent>, Ended>,
) -> Result<Answer, Ended> {
    let mut tried = 1;
    loop {
        match commands.carry_out_all(id, &decide).await {
            Err(ended) if ended.is_overtaken() && tried < tries => tried += 1,
            done => return Ok(Answer::ok(done?.told(id))),
        }
    }
}

/// `POST /users/:id/suspend`, and `/reactivate`
pub async fn suspend(
    commands: &Commands<'_>,
    id: &str,
    is_suspension: bool,
) -> Result<Answer, Ended> {
    let done = commands.carry_out(id, |user: &User| {
        if !user.is_made {
            return Err(refused(UNMADE));
        }
        let (kind, why) = if is_suspension {
            (SUSPENDED, "Only active users can be suspended.")
        } else {
            (REACTIVATED, "Only suspended users can be reactivated.")
        };
        if user.is_suspended == is_suspension {
            return Err(refused(why));
        }
        Ok(Some(event(kind, json!({}))))
    });
    Ok(Answer::ok(done.await?.told(id)))
}

/// `ContactMethodType`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Sort {
    Email,
    Phone,
}

impl Sort {
    fn read(given: &str) -> Option<Self> {
        let mut known = [Self::Email, Self::Phone].into_iter();
        known.find(|sort| sort.name() == given)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Email => "email",
            Self::Phone => "phone",
        }
    }

    /// `normalizeContactValue`
    pub fn told(self, value: &str) -> String {
        match self {
            Self::Email => email(value),
            Self::Phone => phone(value),
        }
    }
}

/// `normalizeEmail`
pub fn email(value: &str) -> String {
    js::trim(value).to_lowercase()
}

/// `normalizePhoneNumber`, with JavaScript's `\s` and `\D`.
fn phone(value: &str) -> String {
    let trimmed = js::trim(value);
    let is_kept = |c: &char| !"()-.".contains(*c) && !js::is_whitespace(*c);
    let joined: String = trimmed.chars().filter(is_kept).collect();
    let digits: String = joined.chars().filter(char::is_ascii_digit).collect();
    if trimmed.is_empty() {
        String::new()
    } else if !joined.starts_with('+') && digits.len() == 10 {
        format!("+1{digits}")
    } else if !joined.starts_with('+') && digits.is_empty() {
        trimmed.to_owned()
    } else {
        format!("+{digits}")
    }
}

/// `isHeldByAnotherUser`: nobody else is reached that way, as far as the rows say.
async fn is_free(commands: &Commands<'_>, id: &str, sort: Sort, value: &str) -> Result<(), Ended> {
    let sql = match sort {
        Sort::Email => BY_EMAIL,
        Sort::Phone => BY_PHONE,
    };
    let value = sort.told(value);
    if value.contains('\0') {
        return Err(refused("The request holds the character NUL."));
    }
    let held = rows::all(commands.db, sql, &[Bind::Text(&value)]).await?;
    let holder = held.first().and_then(|row| some(row.get("user_id")));
    if holder.is_none_or(|holder| holder == id) {
        return Ok(());
    }
    Err(Answer::error(StatusCode::CONFLICT, "contact_method_in_use", IN_USE).into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::owners::{Kind, Owner};

    #[test]
    fn a_number_is_told_with_its_country() {
        for (given, told) in [
            ("", ""),
            (" \u{a0} ", ""),
            ("(555) 010-9999", "+15550109999"),
            ("1 555.010.9999", "+15550109999"),
            ("+44 20 7946 0000", "+442079460000"),
            ("+(0)", "+0"),
            ("+", "+"),
            ("442079460000", "+442079460000"),
            ("55501", "+55501"),
            (" ext ", "ext"),
        ] {
            assert_eq!(phone(given), told, "{given:?}");
        }
    }

    const PASSWORD: &str = "password-credential-attached";
    const REGISTERED: &str = "passkey-registered";

    /// Somebody whose address is proved or is not, and what happened to them since, and by whom.
    fn person(is_proven: bool, steps: &[(&str, &str, &str)]) -> User {
        let first = json!({
            "userId": "usr_1",
            "displayName": "Nobody",
            "givenName": "",
            "familyName": "",
            "primaryEmail": "a@example.test",
            "primaryContactMethod": {
                "contactMethodId": "ctm_1",
                "type": "email",
                "value": "a@example.test",
                "verifiedAt": is_proven.then_some("2026-12-28T00:00:00.000Z"),
            },
        });
        let mut owner = Owner::of(Kind::User, "usr_1", [].iter()).unwrap();
        owner.take("usr_1", CREATED, &first, "usr_1").unwrap();
        for (step, way, by) in steps {
            let kind = match *step {
                "on" => ENABLED.to_owned(),
                "off" => DISABLED.to_owned(),
                other => format!("identity.user.{other}"),
            };
            let payload = match *step {
                "on" | "off" => json!({ "authMethod": way }),
                _ => json!({ "credentialId": "crd_1" }),
            };
            owner.take("usr_1", &kind, &payload, by).unwrap();
        }
        match owner {
            Owner::User(user) => user,
            _ => unreachable!(),
        }
    }

    fn kinds(done: Result<Vec<NewEvent>, Ended>) -> Option<Vec<&'static str>> {
        Some(done.ok()?.iter().map(|event| event.kind).collect())
    }

    #[test]
    fn nobody_is_left_without_a_way_in() {
        let by_mail = "magic-link";
        let with_password = [("on", "password", "usr_1"), (PASSWORD, "", "usr_1")];
        let drop = |user: &User, way, by, keeps| kinds(switch_off(user, way, ("usr_1", by), keeps));
        let all = Some(vec![ENABLED, DISABLED]);

        assert_eq!(drop(&person(true, &[]), by_mail, "usr_1", true), None);
        assert_eq!(drop(&person(true, &[]), by_mail, "usr_2", false), all);
        assert_eq!(
            drop(&person(true, &with_password), by_mail, "usr_1", true),
            all
        );
        let begun = drop(&person(true, &with_password), "password", "usr_1", true);
        assert_eq!(begun, Some(vec![DISABLED]));
        let unproven = person(false, &with_password);
        assert_eq!(drop(&unproven, "password", "usr_1", true), None);
        // Whoever has no way at all is not left with fewer.
        assert_eq!(drop(&person(false, &[]), "password", "usr_1", true), None);
    }

    #[test]
    fn a_passkey_counts_until_the_last_is_gone() {
        let system = "usr_identity_system";
        let mut steps = vec![("on", "passkey", "usr_1"), (REGISTERED, "", "usr_1")];
        let ways = |steps: &[_]| working(&person(false, steps)).collect::<Vec<_>>();
        assert_eq!(ways(&steps), ["passkey"]);
        steps.extend([("off", "passkey", system), ("on", "passkey", "usr_1")]);
        assert_eq!(ways(&steps), [""; 0]);
        steps.push((REGISTERED, "", "usr_1"));
        assert_eq!(ways(&steps), ["passkey"]);
        steps.push(("off", "passkey", "usr_2"));
        assert_eq!(ways(&steps), [""; 0]);
    }

    #[test]
    fn what_somebody_else_switches_off_comes_on_top_of_their_own() {
        let steps = |by| {
            [
                ("on", "password", "usr_1"),
                (PASSWORD, "", "usr_1"),
                ("off", "password", by),
            ]
        };
        let drop = |before, by| {
            let user = person(true, &steps(before));
            kinds(switch_off(&user, "password", ("usr_1", by), true))
        };
        let nothing = Some(vec![]);
        assert_eq!(drop("usr_1", "usr_1"), nothing);
        assert_eq!(drop("usr_1", "usr_2"), Some(vec![ENABLED, DISABLED]));
        assert_eq!(drop("usr_2", "usr_1"), nothing);
        assert_eq!(drop("usr_2", "usr_3"), nothing);
    }

    #[test]
    fn a_person_is_reached_by_mail_or_phone() {
        assert_eq!(Sort::read("email"), Some(Sort::Email));
        assert_eq!(Sort::read("phone"), Some(Sort::Phone));
        assert_eq!(Sort::read("Email"), None);
        assert_eq!(Sort::Email.told(" A@Example.test "), "a@example.test");
    }
}
