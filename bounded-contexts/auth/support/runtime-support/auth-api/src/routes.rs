//! The routes themselves: who may call each, and what is behind it.
//! `session-routes.ts`, `passkey-routes.ts`, `password-routes.ts`, `account-selection-routes.ts` and
//! `social-login-routes.ts` in `support/api-support`.

use crate::{
    FORBIDDEN, NAME, SIGNED_OUT,
    accepting::{self, Accepting},
    admission,
    attempts::{Attempts, Surface, Try},
    changes::{self, Changes, Command, Ended, Refused},
    choosing, claiming, companies, current,
    destinations::Site,
    guests::{self, Guests, Token},
    invitations::{self, After, Invitations},
    links::Links,
    member,
    passkey_making::{self, Adding, Sent},
    passkey_removal, passkey_sign_in, passkeys,
    password_change::{self, Asker, PasswordChange},
    passwords::{self, SignIn},
    persona::{self, Personas},
    phone_codes::PhoneCodes,
    providers::{self, Providers},
    reached::With,
    registering::{self, Registering},
    requests::Requests,
    secrets::Passwords,
    sessions,
    sites::{self, Sites},
    social::{self, Social},
    starting::{self, Lifetimes},
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Body, Call, Commits, Context, Failed, Hosted,
    LARGEST_BODY, Limit, Mount, Projection, Refusals, Rule, Setting, Subscription, Waits, coerce,
};
use chase_sets_auth_request_actor::{Actors, Credentials};
use chase_sets_event_store::{Context as EventContext, Pool};
use chase_sets_identity_api::for_auth::ForAuth;
use chase_sets_projection_runner::js;
use http::{HeaderValue, Method, StatusCode, header};
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

pub const CURRENT: &str = "/api/auth/session";
pub const CURRENT_STAFF: &str = "/api/auth/admin/session";
pub const SESSIONS: &str = "/api/auth/sessions";
pub const SESSION: &str = "/api/auth/sessions/{id}";
pub const REVOKE: &str = "/api/auth/sessions/{id}/revoke";
pub const SWITCH: &str = "/api/auth/sessions/{id}/switch-account";
pub const SIGN_OUT: &str = "/api/auth/sign-out";
pub const PASSWORD_SIGN_IN: &str = "/api/auth/password-sign-in";
pub const CHOICES: &str = "/api/auth/account-selection/resolve";
pub const CHOOSE: &str = "/api/auth/account-selection/complete";
pub const START: &str = "/api/auth/guest-checkout/start";
const CONTACT: &str = "/api/auth/guest-checkout/contact";
const CLAIM: &str = "/api/auth/guest-checkout/claim-context";
pub const CLAIM_LINK: &str = "/api/auth/guest-checkout/claim-link/request";
pub const CLAIM_BY_TOKEN: &str = "/api/auth/guest-checkout/claim-with-magic-link";
pub const CLAIM_BY_LINK: &str = "/api/auth/guest-checkout/claim-with-continuation";
pub const CLAIM_BY_PASSKEY: &str = "/api/auth/guest-checkout/claim-with-passkey";
const EXIT: &str = "/api/auth/guest-checkout/exit";
const PASSKEYS: &str = "/api/auth/passkeys";
const REMOVE: &str = "/api/auth/passkeys/{id}/remove";
const PASSWORD: &str = "/api/auth/password";
const CONFIRM: &str = "/api/auth/password/confirm";
pub const CHALLENGE: &str = "/api/auth/passkeys/challenge";
pub const PASSKEY_SIGN_IN: &str = "/api/auth/passkeys/sign-in";
pub const REGISTER_PASSKEY: &str = "/api/auth/passkeys/register";
pub const LINK: &str = "/api/auth/magic-link/request";
pub const CODE: &str = "/api/auth/phone-code/request";
pub const USE_CODE: &str = "/api/auth/phone-code/consume";
pub const USE_LINK: &str = "/api/auth/magic-link/consume";
pub const INSPECT: &str = "/api/auth/invitations/inspect";
pub const INVITED: &str = "/api/auth/invitations/acceptance-link/request";
pub const ACCEPT: &str = "/api/auth/invitations/accept";
pub const ACCEPTED: &str = "/api/auth/invitations/acceptance-status";
pub const PROVIDERS: &str = "/api/auth/social/providers";
/// The two of the admin site, the one that starts there and the one that its next pages have.
pub const COMPANY_STAFF: &str = "/api/auth/admin/social/google/start";
pub const COMPANY_PILOT: &str = "/api/auth/admin/pilot/social/google/start";
pub const COMPANY: &str = "/api/auth/social/{provider}/start";
pub const COMPANY_BACK: &str = "/api/auth/social/{provider}/callback";
/// Whose `GET` stores something.
pub const COMPANIES: [&str; 4] = [COMPANY_STAFF, COMPANY_PILOT, COMPANY, COMPANY_BACK];
pub const REGISTER: &str = "/api/auth/register";
pub const CONSENT: &str = "/api/auth/registration-consent";

/// More than any page sends to sign somebody in. What a passkey signed is a few kilobytes.
const MOST_PROOF: usize = 64 * 1024;
/// Where Auth looks for the grants of agents.
pub const IDENTITY: &str = "identity";
/// What says who somebody is.
const WHO: Waits = Waits::On(&[
    "auth-session-projection",
    "auth-identity-membership-projection",
    "auth-identity-user-projection",
]);

/// What the sign-ins need. It is looked at behind the wait, and refused without a code, so no rule
/// names it.
pub const NEEDED: &str = "security.manage";

const fn read(path: &'static str, waits: Waits) -> Rule {
    signed_in(Method::GET, path, waits)
}

const fn write(path: &'static str) -> Rule {
    signed_in(Method::POST, path, Waits::None)
}

const fn signed_in(method: Method, path: &'static str, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access: Access::SignedIn,
        refusals: Refusals {
            signed_out: Some(SIGNED_OUT),
            forbidden: None,
        },
        waits,
    }
}

/// For a guest at checkout, whom one of our own servers asks for.
const fn guest(path: &'static str, method: Method, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access: Access::SignedIn,
        refusals: Refusals {
            signed_out: Some(SIGNED_OUT),
            forbidden: None,
        },
        waits,
    }
}

/// For anybody. The answer itself says who it is that asks.
const fn open(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Open,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits,
    }
}

/// For whoever brings a secret that is no sign-in. Nobody is looked up by it.
const fn asked(path: &'static str) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access: Access::Open,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::None,
    }
}

/// For a browser on its way to another company or back from it. Whoever is somebody may link a login to themselves.
const fn company(path: &'static str) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Optional,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::All,
    }
}

/// For somebody who has yet to show who they are, or whom their own sign-in lets in no more. Whoever is somebody
/// already is named by the event.
const fn proof(path: &'static str) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access: Access::Optional,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::None,
    }
}

/// `passwordSignInFailureRateLimits`, by the address somebody signs in with and by where they come from.
pub const WRONG_PASSWORDS: Limit = Limit {
    max: 5,
    window_ms: 5 * 60 * 1000,
    disabled: false,
};
pub const BY_WHOM: Surface = Surface {
    name: "auth.sign-in.identifier-failures",
    key: "AUTH_SIGN_IN_IDENTIFIER_FAILURES",
};
pub const BY_PLACE: Surface = Surface {
    name: "auth.sign-in.ip-failures",
    key: "AUTH_SIGN_IN_IP_FAILURES",
};

/// `challengeIpRateLimit`. Whoever asks says nobody's name that could be counted.
pub const ASKED: Limit = Limit {
    max: 30,
    window_ms: 5 * 60 * 1000,
    disabled: false,
};
pub const ASKED_BY_PLACE: Surface = Surface {
    name: "auth.passkey.challenge.ip",
    key: "AUTH_PASSKEY_CHALLENGE_IP",
};

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

pub const SETTINGS: &[Setting] = &[
    optional(providers::KNOWN[0].1),
    optional(providers::KNOWN[1].1),
    optional(starting::SESSION_LIFETIME),
    optional(starting::CHOICE_LIFETIME),
    optional(starting::CHALLENGE_LIFETIME),
    optional(starting::LINK_LIFETIME),
    optional(admission::ENVIRONMENT),
    optional(admission::MODE),
    optional(admission::SCREEN),
    optional(admission::MORE_DOMAINS),
    optional(starting::COMPANY_LIFETIME),
    optional(starting::GUEST_LIFETIME),
    companies::SECRETS[0],
    companies::SECRETS[1],
    companies::SECRETS[2],
    optional(social::WORKSPACES),
    // Without it no guest could become somebody, so the host does not start.
    Setting {
        name: guests::SECRET,
        is_needed: true,
    },
    optional(sites::TRUSTS_PROXY),
    optional(sites::MARKETPLACE),
    optional(registering::KEY),
    optional(registering::OLDER_KEYS),
    optional(registering::PROFILE),
    optional(registering::OPENED),
    optional(persona::VERIFIER),
    optional("CHASE_SETS_RATE_LIMITS_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_SIGN_IN_IDENTIFIER_FAILURES_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_SIGN_IN_IDENTIFIER_FAILURES_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_SIGN_IN_IDENTIFIER_FAILURES_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_SIGN_IN_IP_FAILURES_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_SIGN_IN_IP_FAILURES_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_SIGN_IN_IP_FAILURES_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PASSWORD_CHANGE_USER_FAILURES_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PASSWORD_CHANGE_USER_FAILURES_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PASSWORD_CHANGE_USER_FAILURES_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PASSWORD_CHANGE_IP_FAILURES_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PASSWORD_CHANGE_IP_FAILURES_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PASSWORD_CHANGE_IP_FAILURES_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PASSKEY_CHALLENGE_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PASSKEY_CHALLENGE_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PASSKEY_CHALLENGE_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_REQUEST_IDENTIFIER_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_REQUEST_IDENTIFIER_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_REQUEST_IDENTIFIER_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_REQUEST_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_REQUEST_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_REQUEST_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_CONSUME_TOKEN_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_CONSUME_TOKEN_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_CONSUME_TOKEN_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_CONSUME_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_CONSUME_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_CONSUME_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_REQUEST_IDENTIFIER_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_REQUEST_IDENTIFIER_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_REQUEST_IDENTIFIER_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_REQUEST_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_REQUEST_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_REQUEST_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_CONSUME_IDENTIFIER_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_CONSUME_IDENTIFIER_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_CONSUME_IDENTIFIER_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_CONSUME_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_CONSUME_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_PHONE_CODE_CONSUME_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_REGISTER_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_REGISTER_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_REGISTER_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPTANCE_LINK_IDENTIFIER_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPTANCE_LINK_IDENTIFIER_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPTANCE_LINK_IDENTIFIER_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPTANCE_LINK_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPTANCE_LINK_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPTANCE_LINK_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPT_IDENTIFIER_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPT_IDENTIFIER_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPT_IDENTIFIER_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPT_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPT_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_INVITATION_ACCEPT_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_START_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_START_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_START_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CLAIM_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CLAIM_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CLAIM_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CLAIM_ACCOUNT_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CLAIM_ACCOUNT_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CLAIM_ACCOUNT_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_IP_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_STAGING_PERSONA_SIGN_IN_ALIAS_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_STAGING_PERSONA_SIGN_IN_ALIAS_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_STAGING_PERSONA_SIGN_IN_ALIAS_DISABLED"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_STAGING_PERSONA_SIGN_IN_IP_MAX"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_STAGING_PERSONA_SIGN_IN_IP_WINDOW_MS"),
    optional("CHASE_SETS_RATE_LIMIT_AUTH_STAGING_PERSONA_SIGN_IN_IP_DISABLED"),
];

const fn projection(name: &'static str, subscriptions: &'static [Subscription]) -> Projection {
    Projection {
        context: NAME,
        name,
        subscriptions,
    }
}

const fn from(source: &'static str, checkpoint: &'static str) -> Subscription {
    Subscription { source, checkpoint }
}

/// In the order the TypeScript API runs them, which is how it names those that are behind.
const PROJECTIONS: &[Projection] = &[
    projection(
        "auth-session-projection",
        &[from(NAME, "auth-session-projection:auth:v1")],
    ),
    projection(
        "auth-session-transactional-email-projection",
        &[from(
            NAME,
            "auth-session-transactional-email-projection:auth:v1",
        )],
    ),
    projection(
        "auth-identity-account-projection",
        &[from(
            "identity",
            "auth-identity-account-projection:identity:v1",
        )],
    ),
    projection(
        "auth-identity-user-projection",
        &[from(
            "identity",
            "auth-identity-user-projection:identity:v1",
        )],
    ),
    projection(
        "auth-identity-membership-projection",
        &[from(
            "identity",
            "auth-identity-membership-projection:identity:v1",
        )],
    ),
    projection(
        "auth-identity-invitation-projection",
        &[from(
            "identity",
            "auth-identity-invitation-projection:identity:v1",
        )],
    ),
    projection(
        "auth-identity-account-capability-projection",
        &[from(
            "identity",
            "auth-identity-account-capability-projection:identity:v1",
        )],
    ),
    projection(
        "auth-agent-order-webhook-projection",
        &[
            from(
                "ordering",
                "auth-agent-order-webhook-projection:ordering:v1",
            ),
            from(
                "fulfillment",
                "auth-agent-order-webhook-projection:fulfillment:v1",
            ),
            from(
                "payments",
                "auth-agent-order-webhook-projection:payments:v1",
            ),
        ],
    ),
];

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(SESSIONS, Waits::All),
            read(SESSION, Waits::On(&["auth-session-projection"])),
            write(REVOKE),
            write(SWITCH),
            proof(SIGN_OUT),
            proof(PASSWORD_SIGN_IN),
            proof(CHOICES),
            proof(CHOOSE),
            proof(CHALLENGE),
            proof(PASSKEY_SIGN_IN),
            proof(REGISTER_PASSKEY),
            proof(REGISTER),
            proof(LINK),
            proof(CODE),
            proof(USE_CODE),
            proof(USE_LINK),
            proof(INSPECT),
            proof(INVITED),
            proof(ACCEPT),
            proof(ACCEPTED),
            proof(START),
            asked(persona::PERSONA),
            guest(CONTACT, Method::GET, Waits::All),
            guest(CONTACT, Method::POST, Waits::None),
            guest(CLAIM, Method::POST, Waits::None),
            proof(CLAIM_LINK),
            proof(CLAIM_BY_TOKEN),
            proof(CLAIM_BY_LINK),
            proof(CLAIM_BY_PASSKEY),
            write(EXIT),
            read(PASSKEYS, Waits::On(&["auth-identity-user-projection"])),
            read(PASSWORD, Waits::All),
            write(PASSWORD),
            write(CONFIRM),
            write(REMOVE),
            open(CURRENT, WHO),
            open(CURRENT_STAFF, WHO),
            open(PROVIDERS, Waits::All),
            open(CONSENT, Waits::All),
            company(COMPANY_STAFF),
            company(COMPANY_PILOT),
            company(COMPANY),
            company(COMPANY_BACK),
        ],
        relayed: &[],
        projections: PROJECTIONS,
    },
    reads: &[IDENTITY, changes::MARKETPLACE, admission::WAITLIST],
    settings: SETTINGS,
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    identity: Pool,
    actors: Actors,
    marketplace: Pool,
    providers: Providers,
    password: SignIn,
    password_change: PasswordChange,
    asked: Attempts,
    requests: Requests,
    phone_codes: PhoneCodes,
    links: Links,
    registering: Registering,
    invitations: Invitations,
    accepting: Accepting,
    guests: Guests,
    social: Social,
    sites: Sites,
    /// Staging's alone.
    personas: Option<Personas>,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            identity: hosted.database(IDENTITY),
            actors: Actors::new(hosted.database(NAME), hosted.database(IDENTITY)),
            marketplace: hosted.database(changes::MARKETPLACE),
            providers: Providers::of(hosted),
            password: SignIn {
                passwords: Passwords::new(),
                attempts: Attempts::new(hosted, [WRONG_PASSWORDS; 2], [BY_WHOM, BY_PLACE]),
                lifetimes: Lifetimes::of(hosted),
            },
            password_change: PasswordChange::new(hosted),
            asked: Attempts::by_place(hosted, ASKED, ASKED_BY_PLACE),
            requests: Requests::new(hosted),
            phone_codes: PhoneCodes::new(hosted),
            links: Links::new(hosted),
            registering: Registering::new(hosted),
            invitations: Invitations::new(hosted),
            accepting: Accepting::new(hosted),
            guests: Guests::new(hosted),
            social: Social::new(hosted),
            sites: Sites::of(hosted),
            personas: Personas::of(hosted),
        }
    }
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    /// What a browser comes back from another company with is kept, and then used up.
    fn stores(&self, rule: &Rule) -> bool {
        COMPANIES.contains(&rule.path)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move { self.handle(rule, call, acting).await })
    }
}

impl Routes {
    async fn handle(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        match rule.path {
            PROVIDERS => return Ok(self.providers.told()),
            CONSENT => return self.registering.consent(&self.identity).await,
            CURRENT => return current::anybody(&self.actors, &call.headers).await,
            CURRENT_STAFF => {
                let told = current::staff(&self.actors, &call.headers).await;
                return told.map(unkept);
            }
            SIGN_OUT => return self.sign_out(call, acting).await,
            persona::PERSONA => {
                let Some(personas) = &self.personas else {
                    return Ok(persona::missing());
                };
                return personas.sign_in(&self.db, &self.actors, call).await;
            }
            COMPANY_STAFF | COMPANY_PILOT | COMPANY | COMPANY_BACK => {
                return answered(self.with_company(rule.path, call, acting).await);
            }
            EXIT => return guests::exit(&self.db, &call.headers).await,
            START | CONTACT | CLAIM | CLAIM_LINK | CLAIM_BY_TOKEN | CLAIM_BY_LINK
            | CLAIM_BY_PASSKEY => {
                return answered(self.check_out(rule, call, acting).await);
            }
            PASSWORD_SIGN_IN | CHOICES | CHOOSE | CHALLENGE | PASSKEY_SIGN_IN
            | REGISTER_PASSKEY | REGISTER | LINK | CODE | USE_CODE | USE_LINK => {
                return answered(self.prove(rule.path, call, acting).await);
            }
            INSPECT | INVITED => return answered(self.invited(rule.path, call).await),
            ACCEPT | ACCEPTED => return answered(self.accept(rule.path, call, acting).await),
            _ => {}
        }
        let caller = call.signed_in()?;
        let acting = acting.ok_or_else(|| Failed("a caller acts in no role".into()))?;
        let (db, user) = (&self.db, &caller.user_id);
        let is_own = acting.session_id.is_some();
        if rule.method == Method::POST && [PASSWORD, CONFIRM, REMOVE].contains(&rule.path) {
            return self.change_way(rule.path, call, &acting).await;
        }
        match rule.path {
            PASSKEYS if !is_own => return Ok(not_theirs(passkeys::OWN_SESSION)),
            PASSKEYS => {
                let listed = passkeys::listed(db, &self.identity, &self.providers, user);
                return Ok(theirs(listed.await?));
            }
            PASSWORD if !is_own => return Ok(not_theirs(passwords::OWN_SESSION)),
            PASSWORD => return Ok(theirs(passwords::stands(db, user).await?)),
            _ => {}
        }
        if !caller.may(NEEDED) {
            let body = json!({ "error": FORBIDDEN });
            return Ok(Answer::new(StatusCode::FORBIDDEN, body));
        }
        let whose = sessions::whose(caller, &acting);
        match rule.path {
            SESSIONS => sessions::all(&self.db, whose, &call.query).await,
            SESSION => sessions::one(&self.db, whose, call.params.get("id")).await,
            REVOKE | SWITCH => {
                let id = call.params.get("id").to_owned();
                let Some(row) = sessions::found(&self.db, whose, &id).await? else {
                    return Ok(sessions::missing());
                };
                let of = row.get("user_id").and_then(Value::as_str);
                let of = of.ok_or_else(|| Failed("a sign-in of nobody".into()))?;
                answered(self.change(rule.path, (&id, of), call).await)
            }
            _ => Err(unhandled()),
        }
    }

    /// An agent and a guest at checkout act without a sign-in of their own. One whose person can no longer act lets
    /// nobody in, and still ends.
    async fn sign_out(&self, call: Call, acting: Option<Acting>) -> Result<Answer, Failed> {
        let is_agent = acting.as_ref().is_some_and(|it| it.grant_id.is_some());
        let (id, context) = if let Some(id) = acting.and_then(|it| it.session_id) {
            (id, changes::context(call.signed_in()?, call.trace.clone()))
        } else {
            let own = match is_agent {
                true => None,
                false => {
                    let held = Credentials::of(&call.headers);
                    let own = self.actors.own_session(&held).await;
                    own.map_err(|why| Failed(why.to_string()))?
                }
            };
            let Some(own) = own else {
                let body = json!({ "error": SIGNED_OUT });
                return Ok(Answer::new(StatusCode::UNAUTHORIZED, body));
            };
            (own.id.clone(), changes::context_of(own))
        };
        let changes = self.changes(&call, context);
        answered(changes.carry_out(&id, Command::Revoke).await)
    }

    async fn prove(
        &self,
        path: &str,
        mut call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Ended> {
        if path == REGISTER
            && let Some(closed) = self.registering.closed()
        {
            return Ok(closed);
        }
        if path == CHALLENGE {
            let one = Try {
                who: "",
                from: &call.address(),
            };
            if let Some(refused) = self.asked.one_more(&self.db, one).await? {
                return Ok(refused);
            }
        }
        let most = match path {
            // A page to go to may be named at any length.
            LINK | CODE => LARGEST_BODY,
            _ => MOST_PROOF,
        };
        let body = match said(&mut call, most).await? {
            Ok(body) => body,
            Err(unread) => return Ok(unread),
        };
        let context = match &call.caller {
            Some(caller) => changes::context(caller, call.trace.clone()),
            None => changes::nobody(call.trace.clone()),
        };
        let changes = self.changes(&call, context);
        let lifetimes = self.password.lifetimes;
        match path {
            CHOICES => choosing::choices(&changes, &body).await,
            CHOOSE => choosing::complete(&changes, lifetimes, &self.identity, &body).await,
            CHALLENGE => passkey_sign_in::ask(&changes, lifetimes, &body).await,
            PASSKEY_SIGN_IN => {
                let site = self.sites.asked(&call);
                let of = (&self.identity, site);
                passkey_sign_in::sign_in(&changes, lifetimes, of, &body).await
            }
            REGISTER_PASSKEY => {
                let from = call.address();
                let asker = match (&call.caller, &acting) {
                    _ if !passkey_making::adds(&body) => None,
                    (Some(caller), Some(acting)) => Some(asker(&caller.user_id, acting, &from)),
                    _ => return Ok(passkey_making::sign_in_first()),
                };
                let pages = match asker {
                    Some(_) => self.page(&call)?,
                    None => String::new(),
                };
                let adding = asker.map(|asker| Adding {
                    asker,
                    is_elsewhere: self.sites.is_elsewhere(&call),
                    pages: &pages,
                });
                let site = self.sites.asked(&call);
                let (body, site) = (&body, site.as_ref());
                let with = self.reached(&call, acting.as_ref());
                let sent = Sent { body, site };
                passkey_making::make(&changes, lifetimes, with, adding, sent).await
            }
            REGISTER => {
                let with = registering::With {
                    identity: &self.identity,
                    admission: &self.requests.admission,
                    passwords: &self.password.passwords,
                };
                let (registering, from) = (&self.registering, call.address());
                let registered = registering.register(&changes, lifetimes, with, &body, &from);
                registered.await
            }
            LINK => {
                let asked = (&*self.sites.public(&call), &*call.address());
                self.requests.link(&changes, lifetimes, &body, asked).await
            }
            CODE => {
                let from = call.address();
                self.requests.code(&changes, lifetimes, &body, &from).await
            }
            USE_CODE | USE_LINK => {
                let with = self.reached(&call, acting.as_ref());
                let from = call.address();
                if path == USE_LINK {
                    let links = &self.links;
                    return links.sign_in(&changes, lifetimes, with, &body, &from).await;
                }
                let codes = &self.phone_codes;
                codes.sign_in(&changes, lifetimes, with, &body, &from).await
            }
            _ => {
                let (identity, from) = (&self.identity, call.address());
                self.password.with(&changes, identity, &body, &from).await
            }
        }
    }

    /// Whoever is asked to join an account may be nobody yet.
    async fn invited(&self, path: &str, mut call: Call) -> Result<Answer, Ended> {
        let body = match said(&mut call, LARGEST_BODY).await? {
            Ok(body) => body,
            Err(unread) => return Ok(unread),
        };
        // As in the TypeScript, the answer names nothing that Identity stored for it.
        let (trace, theirs) = (call.trace.as_ref(), Commits::default());
        let identity = ForAuth::new(&self.identity, &self.marketplace, trace.cloned(), &theirs);
        if path == INSPECT {
            return Ok(invitations::inspect(&self.db, &identity, &body).await?);
        }
        let asked = (&*self.page(&call)?, &*call.address());
        let by = (&self.requests.admission, self.password.lifetimes);
        let of = (After::Named(&call.headers), trace);
        let link = self
            .invitations
            .link((&self.db, &identity), by, of, &body, asked);
        link.await
    }

    /// Whoever follows the link to an invitation, as somebody who is there or as somebody new.
    async fn accept(
        &self,
        path: &str,
        mut call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Ended> {
        let body = std::mem::replace(&mut call.body, Body::empty());
        let body = match body.read_up_to(MOST_PROOF).await {
            Ok(body) => coerce::parse(&body),
            Err(unread) => return Ok(unread),
        };
        let key = call.headers.get("idempotency-key");
        let key = key.map(|key| String::from_utf8_lossy(key.as_bytes()).into_owned());
        let sent = body.as_ref().map(|body| accepting::Sent {
            body,
            key: key.as_deref(),
        });
        let context = match &call.caller {
            Some(caller) => changes::context(caller, call.trace.clone()),
            None => changes::nobody(call.trace.clone()),
        };
        let (changes, from) = (self.changes(&call, context), call.address());
        if path == ACCEPTED {
            let told = self.accepting.status(&changes, &self.identity, sent, &from);
            return Ok(told.await);
        }
        let sent = sent.ok_or_else(|| Failed("a body that says nothing".into()))?;
        let (site, pages) = (self.sites.asked(&call), self.sites.pages(&call));
        let with = accepting::With {
            reached: self.reached(&call, acting.as_ref()),
            passwords: &self.password.passwords,
            site: site.as_ref(),
            pages: pages.as_deref(),
            from: &from,
        };
        let lifetimes = self.password.lifetimes;
        self.accepting.accept(&changes, lifetimes, with, sent).await
    }

    /// Of a checkout as a guest, up to where they become somebody.
    async fn check_out(
        &self,
        rule: &Rule,
        mut call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Ended> {
        let (db, from) = (&self.db, call.address());
        let context = match &call.caller {
            Some(caller) => changes::context(caller, call.trace.clone()),
            None => changes::nobody(call.trace.clone()),
        };
        let lifetimes = self.password.lifetimes;
        if rule.path == START {
            let changes = self.changes(&call, context);
            let started = self
                .guests
                .start(&changes, &self.identity, lifetimes, &from);
            return started.await;
        }
        if !self.guests.is_ours(&call) {
            return Ok(guests::unknown());
        }
        if rule.method == Method::GET {
            let token = Token::of(&call, acting.as_ref());
            return Ok(self.guests.contact(db, &from, token).await?);
        }
        if let Some(refused) = self.guests.claims(db, &from).await? {
            return Ok(refused);
        }
        // Of the two that a page of the checkout itself asks for, what they say counts only once a guest said it.
        let step = match rule.path {
            CONTACT => "contact",
            CLAIM => "context",
            path => return self.become_somebody(path, call, context, acting).await,
        };
        let token = Token::of(&call, acting.as_ref());
        let guest = match self.guests.stepping(db, token, step).await? {
            Ok(guest) => guest,
            Err(refused) => return Ok(refused),
        };
        if rule.path == CONTACT {
            return Ok(match said(&mut call, MOST_PROOF).await? {
                Ok(body) => guest.say(db, &body).await?,
                Err(unread) => unread,
            });
        }
        let body = std::mem::replace(&mut call.body, Body::empty());
        let body = match body.read_up_to(MOST_PROOF).await {
            Ok(body) => coerce::parse(&body).unwrap_or_else(|| json!({})),
            Err(unread) => return Ok(unread),
        };
        if body.is_null() {
            return Err(Failed("a body that says nothing".into()).into());
        }
        Ok(guest.context(&body)?)
    }

    async fn become_somebody(
        &self,
        path: &str,
        mut call: Call,
        context: EventContext,
        acting: Option<Acting>,
    ) -> Result<Answer, Ended> {
        let body = match said(&mut call, MOST_PROOF).await? {
            Ok(body) => body,
            Err(unread) => return Ok(unread),
        };
        let (db, lifetimes) = (&self.db, self.password.lifetimes);
        let changes = self.changes(&call, context);
        if path == CLAIM_BY_LINK {
            let [payment, held] = [member(&body, "paymentId")?, member(&body, "continuation")?];
            let of = [js::trim(&payment), js::trim(&held)];
            let link = of.join(":");
            if let Some(refused) = self.guests.steps(db, "continuation", &link).await? {
                return Ok(refused);
            }
            let with = self.reached(&call, acting.as_ref());
            return claiming::by_link(&changes, lifetimes, with, of).await;
        }
        let step = match path {
            CLAIM_LINK => "link",
            CLAIM_BY_TOKEN => "magic-link",
            _ => "passkey",
        };
        let token = Token::of(&call, acting.as_ref());
        let guest = match self.guests.stepping(db, token, step).await? {
            Ok(guest) => guest,
            Err(refused) => return Ok(refused),
        };
        let identity = &self.identity;
        match path {
            CLAIM_LINK => claiming::link(&changes, lifetimes, &guest, &body).await,
            CLAIM_BY_TOKEN => {
                claiming::by_token(&changes, lifetimes, identity, &guest, &body).await
            }
            _ => {
                let site = self.sites.asked(&call);
                let sent = (&body, site.as_ref());
                claiming::by_passkey(&changes, lifetimes, identity, &guest, sent).await
            }
        }
    }

    /// Of a sign-in with the login of another company.
    async fn with_company(
        &self,
        path: &str,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Ended> {
        let context = match &call.caller {
            Some(caller) => changes::context(caller, call.trace.clone()),
            None => changes::nobody(call.trace.clone()),
        };
        let site = self.sites.public(&call);
        let kept = Credentials::of(&call.headers).kept(social::CONSENT);
        let with = social::With {
            reached: self.reached(&call, acting.as_ref()),
            caller: call.caller.as_ref(),
            since: acting.as_ref().and_then(|it| it.signed_in_at.as_deref()),
            session: acting.as_ref().and_then(|it| it.session_id.as_deref()),
            site: &site,
            query: call.query.raw(),
            browser: social::Browser {
                is_secure: site.starts_with("https:"),
                kept: kept.as_deref(),
            },
        };
        let lifetimes = self.password.lifetimes;
        let (provider, from) = match path {
            COMPANY_STAFF => ("google", Some(Site::Web)),
            COMPANY_PILOT => ("google", Some(Site::Pilot)),
            _ => (call.params.get("provider"), None),
        };
        if path == COMPANY_BACK {
            // A browser that is sent on is not told what was stored for it.
            let changes = Changes {
                commits: &Commits::default(),
                ..self.changes(&call, context)
            };
            return self
                .social
                .finish(&changes, lifetimes, with, provider)
                .await;
        }
        let started = self.social.start(&self.db, lifetimes, with, provider, from);
        Ok(started.await?)
    }

    /// Only a sign-in of their own shows that whoever has the number or the address set them up.
    fn reached<'a>(&'a self, call: &'a Call, acting: Option<&Acting>) -> With<'a> {
        let own = acting.filter(|it| it.session_id.is_some() && it.grant_id.is_none());
        let own = own.and(call.caller.as_ref());
        With {
            identity: &self.identity,
            admission: &self.requests.admission,
            registering: &self.registering,
            own: own.map(|caller| caller.user_id.as_str()),
        }
    }

    /// Of a change to how somebody signs in. Only a page of ours may ask for it. No cache keeps an answer, but for the
    /// one to somebody without a try left.
    async fn change_way(
        &self,
        path: &str,
        mut call: Call,
        acting: &Acting,
    ) -> Result<Answer, Failed> {
        if !self.sites.is_ours(&call) {
            return Ok(unkept(password_change::cross_site()));
        }
        let from = call.address();
        let user = call.signed_in()?.user_id.clone();
        let asker = asker(&user, acting, &from);
        if path == REMOVE {
            let context = changes::context(call.signed_in()?, call.trace.clone());
            let (changes, site) = (self.changes(&call, context), self.page(&call)?);
            let (identity, providers) = (&self.identity, &self.providers);
            let of = (call.params.get("id"), site.as_str());
            let removed = passkey_removal::remove(&changes, identity, providers, asker, of).await;
            return answered(removed).map(unkept);
        }
        let work = async {
            let body = std::mem::replace(&mut call.body, Body::empty());
            let body = match body.read_up_to(MOST_PROOF).await {
                Ok(body) => coerce::parse(&body).unwrap_or_default(),
                Err(unread) => return Ok(unread),
            };
            let context = changes::context(call.signed_in()?, call.trace.clone());
            let changes = self.changes(&call, context);
            let passwords = &self.password.passwords;
            if path == CONFIRM {
                return password_change::confirm(passwords, &changes, asker, &body).await;
            }
            let site = self.page(&call)?;
            let asked = (&body, site.as_str());
            password_change::change(passwords, &changes, &self.identity, asker, asked).await
        };
        let done = self.password_change.tried(&self.db, asker, work).await;
        let answer = answered(done)?;
        Ok(match answer.status {
            StatusCode::TOO_MANY_REQUESTS => answer,
            _ => unkept(answer),
        })
    }

    /// Where a link in an email leads.
    fn page(&self, call: &Call) -> Result<String, Failed> {
        let page = self.sites.pages(call);
        page.ok_or_else(|| Failed("a request for no site".into()))
    }

    /// The body is read after whose sign-in it is.
    async fn change(
        &self,
        path: &str,
        (id, of): (&str, &str),
        mut call: Call,
    ) -> Result<Answer, Ended> {
        let context = changes::context(call.signed_in()?, call.trace.clone());
        if path == REVOKE {
            let changes = self.changes(&call, context);
            return changes.carry_out(id, Command::Revoke).await;
        }
        let body = match said(&mut call, LARGEST_BODY).await? {
            Ok(body) => body,
            Err(unread) => return Ok(unread),
        };
        let account = &body["accountId"];
        // The list a sign-in began with may name an account they have left since.
        if let Some(asked) = account.as_str().filter(|asked| !asked.is_empty()) {
            let is_member = self.actors.is_member(of, asked).await;
            if !is_member.map_err(|why| Failed(why.to_string()))? {
                return Err(Ended::Refused(Refused::AccountUnavailable));
            }
        }
        let changes = self.changes(&call, context);
        changes.carry_out(id, Command::Switch(account)).await
    }

    fn changes<'a>(&'a self, call: &'a Call, context: EventContext) -> Changes<'a> {
        Changes {
            db: &self.db,
            marketplace: &self.marketplace,
            context,
            commits: &call.commits,
        }
    }
}

/// Whoever changes how they sign in, as the request names them.
fn asker<'a>(user: &'a str, acting: &'a Acting, from: &'a str) -> Asker<'a> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = now.map_or(0, |since| since.as_millis() as i64);
    let own = acting.session_id.as_deref();
    Asker {
        user,
        // An agent's grant is no sign-in, whatever it names.
        session: own.filter(|_| acting.grant_id.is_none()),
        signed_in_at: acting.signed_in_at.as_deref(),
        is_recent: acting.signed_in_within(password_change::RECENT_MINUTES, now),
        from,
    }
}

/// What a body says, or the answer to whoever sent one that could not be read. One that is no JSON, or null, is a
/// failure, as it is to the TypeScript.
async fn said(call: &mut Call, most: usize) -> Result<Result<Value, Answer>, Failed> {
    let body = std::mem::replace(&mut call.body, Body::empty());
    let body = match body.read_up_to(most).await {
        Ok(body) => body,
        Err(unread) => return Ok(Err(unread)),
    };
    let body = coerce::parse(&body).filter(|body| !body.is_null());
    body.map(Ok)
        .ok_or_else(|| Failed("a body that says nothing".into()))
}

fn answered(ended: Result<Answer, Ended>) -> Result<Answer, Failed> {
    ended.or_else(Ended::answer)
}

/// What is told to a person's own session alone. No cache keeps it.
fn theirs(told: Value) -> Answer {
    unkept(Answer::ok(told))
}

/// To a guest or an agent, who have no session of a person's own.
fn not_theirs(why: &'static str) -> Answer {
    unkept(Answer::error(
        StatusCode::FORBIDDEN,
        "session_required",
        why,
    ))
}

fn unkept(mut answer: Answer) -> Answer {
    let no_store = HeaderValue::from_static("no-store");
    answer.headers.push((header::CACHE_CONTROL, no_store));
    answer
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Caller, Limits, Query};
    use http::HeaderMap;
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(
        rule: &'static Rule,
        permissions: &[&'static str],
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let databases = [NAME, IDENTITY, changes::MARKETPLACE, admission::WAITLIST];
        let databases = databases.map(|name| (name, pool.clone()));
        let databases = HashMap::from(databases);
        let signed_in = HeaderValue::from_static("chase_sets_session=somebody");
        let hosted = Hosted::new(databases, HashMap::new(), Arc::new(Limits::new(pool)));
        let call = Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: permissions.to_vec(),
            }),
            params: rule.params(rule.path),
            query: Query::parse(None),
            headers: HeaderMap::from_iter([(header::COOKIE, signed_in)]),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted)
            .answer_acting(rule, call, acting)
            .await
    }

    /// What our own servers ask for alone.
    const OURS: [&str; 6] = [
        CONTACT,
        CLAIM,
        CLAIM_LINK,
        CLAIM_BY_TOKEN,
        CLAIM_BY_LINK,
        CLAIM_BY_PASSKEY,
    ];

    fn owner() -> Option<Acting> {
        Some(Acting {
            membership_id: "mbr_1".into(),
            role_key: "owner".into(),
            session_id: Some("ses_1".into()),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        })
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let told = answered(rule, &["accounts.view", NEEDED], owner()).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            // Which providers there are is no secret and in no table, and an owner is no guest.
            // A question after a try that names none is told that nobody knows.
            // Nor does a company that is not set up need the database.
            // Only staging has the drill's sign-in.
            let is_told = [PROVIDERS, EXIT, ACCEPTED, persona::PERSONA].contains(&rule.path)
                || [COMPANY_STAFF, COMPANY_PILOT, COMPANY, COMPANY_BACK].contains(&rule.path);
            // Nothing says that these come from a page of ours, or from one of our own servers.
            let ways = [PASSWORD, CONFIRM, REMOVE];
            let is_change = rule.method == Method::POST && ways.contains(&rule.path);
            let is_ours = OURS.contains(&rule.path);
            let is_refused = is_change || is_ours;
            assert_eq!(told.is_ok(), is_told || is_refused, "{}", rule.path);
            if is_ours {
                let told = told.unwrap();
                assert_eq!(told.status, StatusCode::UNAUTHORIZED, "{}", rule.path);
                let code = &told.body["error"]["code"];
                assert_eq!(code, "authentication_required", "{}", rule.path);
            }
        }
    }

    #[tokio::test]
    async fn a_caller_without_the_permission_is_refused_before_anything_is_read() {
        for path in [SESSIONS, SESSION, REVOKE, SWITCH] {
            let mut rules = CONTEXT.mount.rules.iter();
            let rule = rules.find(|rule| rule.path == path).unwrap();
            for permissions in [&[][..], &["accounts.manage"]] {
                let told = answered(rule, permissions, owner()).await.unwrap();
                assert_eq!(told.status, StatusCode::FORBIDDEN);
                assert_eq!(told.body.to_string(), r#"{"error":"Forbidden."}"#);
            }
            assert!(answered(rule, &[NEEDED], None).await.is_err());
        }
    }

    #[tokio::test]
    async fn whoever_has_a_sign_in_may_sign_out() {
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.path == SIGN_OUT).unwrap();
        let acting = |grant: Option<&str>| {
            owner().map(|acting| Acting {
                session_id: None,
                grant_id: grant.map(str::to_owned),
                ..acting
            })
        };
        let agent = answered(rule, &[], acting(Some("upa_1"))).await.unwrap();
        assert_eq!(agent.status, StatusCode::UNAUTHORIZED);
        let told = r#"{"error":"Authentication required."}"#;
        assert_eq!(agent.body.to_string(), told);
        // The others got as far as the database, which is not there: a guest and nobody may hold a token.
        for acting in [owner(), acting(None), None] {
            assert!(answered(rule, &[], acting).await.is_err());
        }
    }

    #[tokio::test]
    async fn only_a_session_of_one_s_own_asks_for_passkeys_or_a_password() {
        for path in [PASSKEYS, PASSWORD] {
            let mut rules = CONTEXT.mount.rules.iter();
            let rule = rules.find(|rule| rule.path == path).unwrap();
            let without = owner().map(|acting| Acting {
                session_id: None,
                ..acting
            });
            let told = answered(rule, &[NEEDED], without).await.unwrap();
            assert_eq!(told.status, StatusCode::FORBIDDEN);
            assert_eq!(told.body["error"]["code"], "session_required");
            assert_eq!(told.headers.len(), 1);
            assert_eq!(told.headers[0].1, "no-store");
            assert!(answered(rule, &[], owner()).await.is_err());
            assert!(answered(rule, &[], None).await.is_err());
        }
    }
}
