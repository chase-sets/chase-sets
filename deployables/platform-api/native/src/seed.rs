//! `chase-sets-platform-api seed`: makes sure of the policies that three contexts begin with, of how this release's
//! Catalog reads its providers, of the sizes its products begin with, of what a worker has to find when it starts and
//! of the platform's own administrator, as the TypeScript bootstrap does. That one runs it after itself where a
//! setting asks for it, and then nothing should be missing (deployables/platform-api/src/native-seed.ts).
//!
//! Whoever runs it holds the bootstrap's lock. The log can be public, so a line never holds what a setting says.

use crate::config::database_setting;
use chase_sets_api_mounts::Failed;
use chase_sets_auth_api::platform_admin::set_password;
use chase_sets_catalog_api::{
    first_contents as contents, first_profiles as providers, first_records as records,
    measures::first as measures,
};
use chase_sets_commercial_terms_api::first_policies as terms;
use chase_sets_event_store::{Limits, Pool};
use chase_sets_identity_api::platform_admin::{self, Named};
use chase_sets_marketplace_api::consumer;
use chase_sets_projection_runner::js;
use chase_sets_public_presence_api::first_policies as waves;
use chase_sets_settlement_api::{first_policies as payouts, label_postage};
use std::time::Duration;

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "seed";
/// `native-seed.ts` has the same, and the deployment script finds the lines by it.
const MARK: &str = "[native-seed]";

const EMAIL: &str = "PLATFORM_ADMIN_EMAIL";
const PASSWORD: &str = "PLATFORM_ADMIN_PASSWORD";
const NAME: &str = "PLATFORM_ADMIN_DISPLAY_NAME";
const ACCOUNT: &str = "PLATFORM_ADMIN_ACCOUNT_NAME";
const PROFILE: &str = "CHASE_SETS_RUNTIME_PROFILE";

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

/// Whether a worker looks for its two rows: `loadRuntimeProfile`, and not with the profile `landing`.
fn has_workers(profile: Option<&str>) -> Result<bool, String> {
    match profile.map(js::trim).unwrap_or_default() {
        "" | "public" | "proof" => Ok(true),
        "landing" => Ok(false),
        _ => Err(format!("{PROFILE} must be landing, proof, or public")),
    }
}

/// Whether all of it is done.
pub async fn run(setting: impl Fn(&str) -> Option<String>, say: impl Fn(String)) -> bool {
    match ensure(setting, |line| say(format!("{MARK} {line}"))).await {
        Ok(0) => {
            say(format!("{MARK} done: nothing was missing."));
            true
        }
        Ok(missing) => {
            say(format!("{MARK} done: {missing} missing, there now."));
            true
        }
        Err(why) => {
            say(format!("{MARK} problem: {why}."));
            false
        }
    }
}

/// How much of it was not there. What every run stores again, such as the password, does not count.
async fn ensure(
    setting: impl Fn(&str) -> Option<String>,
    say: impl Fn(&str),
) -> Result<usize, String> {
    let admin = Admin::of(&setting)?;
    let has_workers = has_workers(setting(PROFILE).as_deref())?;
    let pool = |context: &str| {
        let name = database_setting(context);
        let url = setting(&name).filter(|url| !url.trim().is_empty());
        let url = url.ok_or_else(|| format!("{name} is not set"))?;
        Ok::<_, String>(Pool::new(&url, LIMITS))
    };
    // Before anything is changed, so that a missing address does not leave half of it done.
    let [identity, auth, marketplace] = [pool("identity")?, pool("auth")?, pool("marketplace")?];
    let [commercial_terms, catalog] = [pool("commercial-terms")?, pool("catalog")?];
    let [settlement, public_presence] = [pool("settlement")?, pool("public-presence")?];

    let policies = [
        (
            "Commercial Terms",
            terms::make_sure(&commercial_terms).await,
        ),
        ("Settlement", payouts::make_sure(&settlement).await),
        ("Public Presence", waves::make_sure(&public_presence).await),
    ];
    let mut missing = 0;
    let mut is_failed = false;
    for (context, made) in policies {
        match made {
            Ok(made) => {
                missing += made;
                say(&format!("{made} first policies of {context} made"));
            }
            Err(Failed(why)) => {
                is_failed = true;
                say(&format!("the first policies of {context}: {why}"));
            }
        }
    }
    if is_failed {
        return Err("not every first policy is there".into());
    }

    let loaded = providers::make_sure(&catalog).await;
    let loaded =
        loaded.map_err(|Failed(why)| format!("how the Catalog reads its providers: {why}"))?;
    for version in &loaded.not_active {
        say(&version.to_string());
    }
    say(&format!(
        "{} provider profiles of this release stored",
        loaded.stored
    ));
    let changed = records::make_sure(&catalog).await;
    let changed = changed.map_err(|Failed(why)| format!("the Catalog's first records: {why}"))?;
    missing += changed;
    say(&format!(
        "{changed} of the Catalog's first records made or changed"
    ));
    let stored = contents::make_sure(&catalog).await;
    let stored = stored.map_err(|Failed(why)| format!("what can be in a product: {why}"))?;
    say(&format!(
        "{stored} content types and inclusion policies of this release stored"
    ));
    let made = measures::make_sure(&catalog).await;
    let made = made.map_err(|Failed(why)| format!("the first product measures: {why}"))?;
    missing += made;
    say(&format!("{made} first product measures made"));

    if has_workers {
        let known = consumer::make_sure(&marketplace).await;
        let known =
            known.map_err(|Failed(why)| format!("who Marketplace is as a consumer: {why}"))?;
        let counts = label_postage::make_sure(&settlement).await;
        let counts =
            counts.map_err(|Failed(why)| format!("when label postage counts from: {why}"))?;
        let made = usize::from(known) + usize::from(counts);
        missing += made;
        say(&format!("{made} of the two rows a worker starts with made"));
    }

    let Some(admin) = admin else {
        say("the settings name no administrator");
        return Ok(missing);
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
    missing += parts.len();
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
    Ok(missing)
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

    #[test]
    fn a_profile_nobody_knows_is_refused() {
        for (profile, looks) in [
            (None, true),
            (Some(" "), true),
            (Some("public"), true),
            (Some("proof"), true),
            (Some(" landing "), false),
        ] {
            assert_eq!(has_workers(profile), Ok(looks));
        }
        let refused = has_workers(Some("Landing")).unwrap_err();
        assert!(refused.contains(PROFILE) && !refused.contains("Landing"));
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
            ["[native-seed] problem: DATABASE_URL_AUTH is not set."]
        );
    }
}
