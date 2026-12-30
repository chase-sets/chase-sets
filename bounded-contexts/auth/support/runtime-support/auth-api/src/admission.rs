//! Who may become somebody new: `requireRegistrationAdmission` of `support/api-support/registration-gates.ts`.

use chase_sets_api_mounts::{
    Answer, Failed, Hosted,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::json;

/// Where the waitlist is.
pub const WAITLIST: &str = "public-presence";

pub const MODE: &str = "REGISTRATION_ADMISSION_MODE";
pub const SCREEN: &str = "REGISTRATION_DISPOSABLE_EMAIL_MODE";
pub const MORE_DOMAINS: &str = "REGISTRATION_DISPOSABLE_EMAIL_DOMAINS";
pub const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";

pub const NEEDS_INVITATION: &str = "Registration requires an invitation.";
pub const DISPOSABLE: &str = "Disposable email domains are not allowed.";
const FORM: &str = "/#waitlist-form";

/// `DEFAULT_DISPOSABLE_EMAIL_DOMAINS`
pub const DOMAINS: [&str; 5] = [
    "10minutemail.com",
    "guerrillamail.com",
    "mailinator.com",
    "tempmail.com",
    "yopmail.com",
];
/// Where anybody may register, unless [`MODE`] says otherwise.
const SHORT_LIVED: [&str; 5] = ["preview", "test", "dev", "local", "remote-dev"];

/// `findAdmittedWaitlistSignupByEmail`
const ADMITTED: &str = "SELECT admitted_wave FROM public_presence_waitlist_signups \
    WHERE LOWER(email) = LOWER($1) AND admitted_wave IS NOT NULL AND beta_invitation_id IS NOT NULL \
    LIMIT 1";
/// `getPendingAuthIdentityInvitationByEmail`
const INVITED: &str = "SELECT invitation_id FROM auth_identity_invitations \
    WHERE email = $1 AND status = 'pending' AND expires_at > now() LIMIT 1";

pub struct Admission {
    waitlist: Pool,
    config: Config,
}

#[derive(Debug, Eq, PartialEq)]
struct Config {
    is_open: bool,
    refuses_disposable: bool,
    domains: Vec<String>,
}

impl Config {
    /// The TypeScript API does not start with a mode it does not know, so here such a one admits fewer.
    fn of<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Self {
        let is_short_lived =
            || setting(ENVIRONMENT).is_some_and(|name| SHORT_LIVED.contains(&name));
        let more = setting(MORE_DOMAINS).unwrap_or_default().split(',');
        let domains = DOMAINS.into_iter().chain(more);
        let domains = domains.map(|domain| js::trim(domain).to_lowercase());
        Self {
            is_open: match setting(MODE) {
                Some(mode) => mode == "open",
                None => is_short_lived(),
            },
            refuses_disposable: setting(SCREEN).is_some_and(|mode| mode != "log-only"),
            domains: domains.filter(|domain| !domain.is_empty()).collect(),
        }
    }

    /// The domain of an address that is refused for it.
    fn refused<'a>(&self, email: &'a str) -> Option<&'a str> {
        let (_, domain) = email.rsplit_once('@')?;
        let is_refused = self.refuses_disposable && self.domains.iter().any(|it| it == domain);
        is_refused.then_some(domain)
    }
}

impl Admission {
    pub fn of(hosted: &Hosted) -> Self {
        Self {
            waitlist: hosted.database(WAITLIST),
            config: Config::of(|name| hosted.setting(name)),
        }
    }

    /// `screenRegistrationEmailDomain`: what an address is refused with whose domain gives them away for a while.
    pub fn screened(&self, email: &str) -> Option<Answer> {
        let domain = self.config.refused(email)?;
        Some(forbidden(json!({
            "code": "disposable_email_domain",
            "message": DISPOSABLE,
            "domain": domain,
            "mode": "enforce",
            "waitlistPath": FORM,
        })))
    }

    /// `qualifiesForFoundersWindow`: whether a wave of the waitlist let somebody in with this address.
    pub async fn is_founder(&self, email: &str) -> Result<bool, Failed> {
        if self.config.is_open || email.is_empty() {
            return Ok(false);
        }
        let admitted = rows::all(&self.waitlist, ADMITTED, &[Bind::Text(email)]).await?;
        Ok(!admitted.is_empty())
    }

    /// Whether somebody Auth does not know becomes a founder, as a wave of the waitlist let them in, or what they
    /// are answered if they may not register. `email` is trimmed and in small letters, and empty for whoever gave a
    /// phone number.
    pub async fn admitted(&self, db: &Pool, email: &str) -> Result<Result<bool, Answer>, Failed> {
        if let Some(refused) = self.screened(email) {
            return Ok(Err(refused));
        }
        if self.config.is_open {
            return Ok(Ok(false));
        }
        if self.is_founder(email).await? {
            return Ok(Ok(true));
        }
        let of = [Bind::Text(email)];
        if !email.is_empty() && !rows::all(db, INVITED, &of).await?.is_empty() {
            return Ok(Ok(false));
        }
        Ok(Err(forbidden(json!({
            "code": "registration_admission_required",
            "message": NEEDS_INVITATION,
            "waitlistPath": FORM,
        }))))
    }
}

fn forbidden(error: serde_json::Value) -> Answer {
    Answer::new(StatusCode::FORBIDDEN, json!({ "error": error }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(set: &'static [(&'static str, &'static str)]) -> Config {
        Config::of(|name| {
            set.iter()
                .find(|(is, _)| *is == name)
                .map(|(_, value)| *value)
        })
    }

    #[test]
    fn only_an_environment_of_no_consequence_is_open_unless_it_is_said() {
        for (set, is_open) in [
            (&[][..], false),
            (&[(ENVIRONMENT, "production")], false),
            (&[(ENVIRONMENT, "staging")], false),
            (&[(ENVIRONMENT, "anything")], false),
            (&[(ENVIRONMENT, "preview")], true),
            (&[(ENVIRONMENT, "dev"), (MODE, "invitation")], false),
            (&[(ENVIRONMENT, "production"), (MODE, "open")], true),
            (&[(ENVIRONMENT, "dev"), (MODE, "Open")], false),
        ] {
            assert_eq!(config(set).is_open, is_open, "{set:?}");
        }
    }

    #[test]
    fn a_disposable_address_is_refused_where_that_is_said() {
        assert_eq!(config(&[]).refused("a@yopmail.com"), None);
        assert_eq!(
            config(&[(SCREEN, "log-only")]).refused("a@yopmail.com"),
            None
        );
        for mode in ["enforce", "Log-only"] {
            let config = Config::of(|name| match name {
                SCREEN => Some(mode),
                MORE_DOMAINS => Some(" Throwaway.example ,,"),
                _ => None,
            });
            for (email, domain) in [
                ("a@yopmail.com", Some("yopmail.com")),
                ("a@b@throwaway.example", Some("throwaway.example")),
                ("a@mail.yopmail.com", None),
                ("yopmail.com", None),
                ("a@", None),
                ("", None),
            ] {
                assert_eq!(config.refused(email), domain, "{email}");
            }
        }
    }
}
