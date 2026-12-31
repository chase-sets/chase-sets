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
pub const UNMADE: &str = "User must be created first.";
pub const IN_USE: &str = "Another user already has this contact method.";
pub const NO_SUCH_WAY: &str = "Auth method is invalid.";

/// `getUserByEmail` and `getUserByPhone`, as far as who it is.
const BY_EMAIL: &str = "SELECT users.user_id FROM identity_user_emails AS emails \
    INNER JOIN identity_users AS users ON users.user_id = emails.user_id WHERE emails.email = $1";
const BY_PHONE: &str = "SELECT users.user_id FROM identity_user_phones AS phones \
    INNER JOIN identity_users AS users ON users.user_id = phones.user_id WHERE phones.phone = $1";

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

/// `POST /users/:id/auth-methods`, and `DELETE /users/:id/auth-methods/:authMethod`
pub async fn sign_in_by(
    commands: &Commands<'_>,
    id: &str,
    way: Option<&str>,
    is_wanted: bool,
) -> Result<Answer, Ended> {
    let way = way.and_then(|way| WAYS.into_iter().find(|known| *known == way));
    let way =
        way.ok_or_else(|| Answer::error(StatusCode::BAD_REQUEST, "validation_error", NO_SUCH_WAY))?;
    let done = commands.carry_out(id, |user: &User| {
        if !user.is_made {
            return Err(refused(UNMADE));
        }
        let kind = if is_wanted { ENABLED } else { DISABLED };
        let changed = || event(kind, json!({ "authMethod": way }));
        Ok((user.ways.contains(way) != is_wanted).then(changed))
    });
    Ok(Answer::ok(done.await?.told(id)))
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

    #[test]
    fn a_person_is_reached_by_mail_or_phone() {
        assert_eq!(Sort::read("email"), Some(Sort::Email));
        assert_eq!(Sort::read("phone"), Some(Sort::Phone));
        assert_eq!(Sort::read("Email"), None);
        assert_eq!(Sort::Email.told(" A@Example.test "), "a@example.test");
    }
}
