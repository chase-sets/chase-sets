//! `chase-sets-platform-api seed`: makes sure of the policies that three contexts begin with and of the platform's own
//! administrator, and records who may give capabilities, as the TypeScript bootstrap and the start of the TypeScript
//! API do. Nothing runs it yet.
//!
//! Whoever runs it holds the bootstrap's lock. The log can be public, so a line never holds a setting.

use crate::config::database_setting;
use chase_sets_api_mounts::Failed;
use chase_sets_auth_api::platform_admin::set_password;
use chase_sets_commercial_terms_api::first_policies as terms;
use chase_sets_event_store::{Limits, Pool};
use chase_sets_identity_api::{
    Authority, Receipt,
    platform_admin::{self, Named},
    record_authority,
};
use chase_sets_projection_runner::js;
use chase_sets_public_presence_api::first_policies as waves;
use chase_sets_settlement_api::first_policies as payouts;
use std::time::Duration;

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "seed";
const MARK: &str = "[seed]";

const EMAIL: &str = "PLATFORM_ADMIN_EMAIL";
const PASSWORD: &str = "PLATFORM_ADMIN_PASSWORD";
const NAME: &str = "PLATFORM_ADMIN_DISPLAY_NAME";
const ACCOUNT: &str = "PLATFORM_ADMIN_ACCOUNT_NAME";

const LIMITS: Limits = Limits {
    connections: 1,
    idle: Duration::from_secs(30),
    wait: Duration::from_secs(10),
    idle_transaction: Some(Duration::from_secs(15)),
};

/// The administrator the settings name.
#[derive(Debug, Eq, PartialEq)]
struct Admin {
    email: String,
    password: String,
    name: String,
    account: String,
}

impl Admin {
    /// `loadPlatformAdminConfig`. None where the settings name nobody.
    fn of(setting: impl Fn(&str) -> Option<String>) -> Result<Option<Self>, String> {
        let text = |name: &str| {
            let text = setting(name)?;
            let text = js::trim(&text);
            (!text.is_empty()).then(|| text.to_owned())
        };
        match (text(EMAIL), text(PASSWORD)) {
            (None, None) => Ok(None),
            (Some(email), Some(password)) => Ok(Some(Self {
                email,
                password,
                name: text(NAME).unwrap_or_else(|| "Platform Admin".into()),
                account: text(ACCOUNT).unwrap_or_else(|| "Chase Sets Platform".into()),
            })),
            _ => Err(format!(
                "{EMAIL} and {PASSWORD} must be configured together"
            )),
        }
    }
}

/// Whether all of it is done.
pub async fn run(setting: impl Fn(&str) -> Option<String>, say: impl Fn(String)) -> bool {
    match ensure(setting, |line| say(format!("{MARK} {line}"))).await {
        Ok(()) => true,
        Err(why) => {
            say(format!("{MARK} failed: {why}."));
            false
        }
    }
}

async fn ensure(
    setting: impl Fn(&str) -> Option<String>,
    say: impl Fn(&str),
) -> Result<(), String> {
    let admin = Admin::of(&setting)?;
    let pool = |context: &str| {
        let name = database_setting(context);
        let url = setting(&name).filter(|url| !url.trim().is_empty());
        let url = url.ok_or_else(|| format!("{name} is not set"))?;
        Ok::<_, String>(Pool::new(&url, LIMITS))
    };
    // Before anything is changed, so that a missing address does not leave half of it done.
    let [identity, auth, marketplace] = [pool("identity")?, pool("auth")?, pool("marketplace")?];
    let commercial_terms = pool("commercial-terms")?;
    let [settlement, public_presence] = [pool("settlement")?, pool("public-presence")?];

    let policies = [
        (
            "Commercial Terms",
            terms::make_sure(&commercial_terms).await,
        ),
        ("Settlement", payouts::make_sure(&settlement).await),
        ("Public Presence", waves::make_sure(&public_presence).await),
    ];
    for (context, made) in policies {
        match made {
            Ok(made) => say(&format!("{made} first policies of {context} made")),
            Err(Failed(why)) => return Err(format!("the first policies of {context}: {why}")),
        }
    }

    let settings = [
        "SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON",
        "CHASE_SETS_DEPLOYMENT_INSTANCE",
        "CHASE_SETS_IMPLEMENTATION_SHA",
        "DEPLOYMENT_ENVIRONMENT",
        "NODE_ENV",
    ]
    .map(|name| (name, setting(name)));
    let set = |name: &str| {
        let found = settings.iter().find(|(known, _)| *known == name)?;
        found.1.as_deref()
    };
    let told = match Authority::of(set) {
        None => "nobody may give capabilities",
        Some(authority) => match record_authority(&identity, &authority).await {
            Ok(Receipt::New) => "recorded who may give capabilities",
            Ok(Receipt::Known) => "who may give capabilities was recorded already",
            Ok(Receipt::Later) => "a later release said who may give capabilities",
            Err(Failed(why)) => return Err(format!("who may give capabilities: {why}")),
        },
    };
    say(told);

    let Some(admin) = admin else {
        say("the settings name no administrator");
        return Ok(());
    };
    let named = Named {
        email: &admin.email,
        name: &admin.name,
        account: &admin.account,
    };
    let made = platform_admin::ensure(&identity, &marketplace, named).await;
    let made = made.map_err(|Failed(why)| format!("the administrator: {why}"))?;
    let parts = [
        (made.account, "account made"),
        (made.user, "user made"),
        (made.membership, "membership made"),
        (made.role, "role given back"),
    ];
    let parts: Vec<_> = parts
        .iter()
        .filter(|(is_new, _)| *is_new)
        .map(|(_, part)| *part)
        .collect();
    let (user, credential) = (platform_admin::USER, platform_admin::CREDENTIAL);
    let password = set_password(&auth, user, credential, &admin.password).await;
    password.map_err(|Failed(why)| format!("their password: {why}"))?;
    match parts.as_slice() {
        [] => say("the administrator was there, and has the password of the settings"),
        parts => say(&format!(
            "the administrator is there ({}), and has the password of the settings",
            parts.join(", ")
        )),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn of(settings: &[(&str, &str)]) -> Result<Option<Admin>, String> {
        Admin::of(|name| {
            let found = settings.iter().find(|(known, _)| *known == name);
            found.map(|(_, value)| (*value).to_owned())
        })
    }

    #[test]
    fn an_administrator_has_an_address_and_a_password_or_there_is_none() {
        assert_eq!(of(&[]), Ok(None));
        assert_eq!(of(&[(EMAIL, " "), (NAME, "Ada")]), Ok(None));
        for one in [(EMAIL, "a@example.test"), (PASSWORD, "hidden")] {
            let refused = of(&[one]).unwrap_err();
            assert!(refused.contains("together") && !refused.contains(one.1));
        }
        let admin = of(&[(EMAIL, " a@example.test "), (PASSWORD, "p"), (NAME, " ")]);
        let admin = admin.unwrap().unwrap();
        assert_eq!(admin.email, "a@example.test");
        assert_eq!(
            (admin.name.as_str(), admin.account.as_str()),
            ("Platform Admin", "Chase Sets Platform")
        );
    }

    #[tokio::test]
    async fn it_begins_nothing_without_every_database_and_tells_no_setting() {
        let lines = RefCell::new(Vec::new());
        let setting = |name: &str| match name {
            EMAIL => Some("a@example.test".to_owned()),
            PASSWORD => Some("hidden".to_owned()),
            "DATABASE_URL_IDENTITY" => Some("postgresql://nowhere.invalid/none".to_owned()),
            _ => None,
        };
        assert!(!run(setting, |line| lines.borrow_mut().push(line)).await);
        assert_eq!(
            lines.take(),
            ["[seed] failed: DATABASE_URL_AUTH is not set."]
        );
    }
}
