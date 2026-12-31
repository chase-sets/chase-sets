//! A guest at checkout, who has an account before they are anybody, and whoever makes it theirs later:
//! `createGuestAccountForAuth`, `createUserForAuth` and `grantGuestAccountForAuth` of `api.ts`.
//!
//! These are changes of their own, as in the TypeScript. What was stored before one that fails stays, and lets
//! nobody in.

use crate::{
    NAME,
    accepting::ONBOARDED,
    commands::{Commands, Ended, refused},
    members::{self, Member, OWNER},
    owners::{Account, User, event},
    registering,
    user_commands::{self, Sort},
};
use chase_sets_event_store::create_id;
use chase_sets_projection_runner::js;
use serde_json::json;

/// What everybody sees of a guest.
pub const GUEST: &str = "Guest";

/// An account of nobody yet.
pub async fn open(commands: &Commands<'_>) -> Result<String, Ended> {
    let id = create_id("acc");
    let opened = commands.carry_out(&id, |_: &Account| {
        let created = json!({
            "accountId": id,
            "name": "",
            "accountType": "personal",
            "displayName": GUEST,
        });
        Ok(Some(event("identity.account.created", created)))
    });
    opened.await?;
    Ok(id)
}

/// Somebody new at this address, which they have not shown to be theirs.
pub async fn make(commands: &Commands<'_>, email: &str, name: &str) -> Result<String, Ended> {
    let email = Sort::Email.told(email);
    let name = match js::trim(name) {
        "" => email.as_str(),
        name => name,
    };
    let id = create_id("usr");
    let made = commands.carry_out(&id, |_: &User| {
        if email.is_empty() {
            return Err(refused("Primary contact method is required."));
        }
        let created = json!({
            "userId": id,
            "displayName": name,
            "givenName": "",
            "familyName": "",
            "primaryEmail": email,
            "primaryContactMethod": {
                "contactMethodId": format!("{id}-primary-email"),
                "type": Sort::Email.name(),
                "value": email,
                "verifiedAt": null,
            },
        });
        Ok(Some(event(user_commands::CREATED, created)))
    });
    made.await?;
    Ok(id)
}

/// Makes the account of a guest theirs, and is the id of their membership. Whoever has it already keeps it.
pub async fn give(commands: &Commands<'_>, account: &str, user: &str) -> Result<String, Ended> {
    let id = create_id("mbr");
    let given = commands.carry_out(&id, |_: &Member| {
        let granted = json!({
            "membershipId": id,
            "userId": user,
            "accountId": account,
            "roleKey": OWNER,
        });
        Ok(Some(event(members::GRANTED, granted)))
    });
    given.await?;
    let key = format!("{NAME}:onboarding:guest-account:{account}:{user}");
    let told = json!({
        "accountId": account,
        "userId": user,
        "onboardingPath": "guest-account",
    });
    let stream = format!("{NAME}.onboarding-{}", registering::digest(&key));
    registering::tell(commands, &stream, &key, event(ONBOARDED, told)).await;
    Ok(id)
}
