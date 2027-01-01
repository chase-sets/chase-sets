//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files it
//! mounts.

use crate::{
    FORBIDDEN, NAME, SIGNED_OUT, account_commands, accounts,
    activation::{self, Activation},
    addresses, agreements, api_key_changes, api_keys,
    attempts::{Action, Key},
    capabilities::{AUTHORITY, Administration, Authority, DEPLOYMENT, INSTANCE, NODE, RELEASE},
    changes::{self, Changes, Outcome},
    closing::MARKETPLACE,
    cohort,
    commands::{Commands, Ended, json_of},
    consents, display, hub, invitations, memberships,
    owners::Kind,
    preference_changes, preferences, reports, user_commands, users,
    wallet::SETTLEMENT,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Beginning, Call, Caller, Commits, Context, Failed,
    Hosted, Mount, Projection, Refusals, Rule, Setting, Subscription, Waits, coerce,
    origin::{TRUST_FORWARDED, trusts_forwarded},
};
use chase_sets_easypost::{EasyPost, Mode};
use chase_sets_event_store::{Pool, Trace, room::changes_only_databases};
use http::{Method, StatusCode};
use serde_json::json;
use std::sync::Arc;

const DISPLAY: &str = "/api/identity/current-actor-display";
const PREFERENCES: &str = "/api/identity/preferences";
const CONSENTS: &str = "/api/identity/consents";
const WITHDRAW: &str = "/api/identity/consents/{id}/withdraw";
pub(crate) const ACCOUNTS: &str = "/api/identity/accounts";
pub(crate) const ACCOUNT: &str = "/api/identity/accounts/{id}";
pub(crate) const SUSPEND: &str = "/api/identity/accounts/{id}/suspend";
pub(crate) const REACTIVATE: &str = "/api/identity/accounts/{id}/reactivate";
pub(crate) const CLOSE: &str = "/api/identity/accounts/{id}/close";
pub(crate) const BADGES: &str = "/api/identity/accounts/{id}/badges";
pub(crate) const BADGE: &str = "/api/identity/accounts/{id}/badges/{badgeKey}";
const REPORTS: &str = "/api/identity/accounts/{accountId}/profile-reports";
const ADDRESSES: &str = "/api/identity/accounts/{accountId}/shipping-addresses";
const PLACE: &str = "/api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}";
const USE: &str =
    "/api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}/default";
const ARCHIVE: &str =
    "/api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}/archive";
pub(crate) const USERS: &str = "/api/identity/users";
pub(crate) const USER: &str = "/api/identity/users/{id}";
pub(crate) const CONTACTS: &str = "/api/identity/users/{id}/contact-methods";
pub(crate) const VERIFY: &str = "/api/identity/users/{id}/contact-methods/{contactMethodId}/verify";
pub(crate) const WAYS: &str = "/api/identity/users/{id}/auth-methods";
pub(crate) const WAY: &str = "/api/identity/users/{id}/auth-methods/{authMethod}";
pub(crate) const SUSPEND_USER: &str = "/api/identity/users/{id}/suspend";
pub(crate) const REACTIVATE_USER: &str = "/api/identity/users/{id}/reactivate";
pub(crate) const MEMBERSHIPS: &str = "/api/identity/memberships";
pub(crate) const MEMBERSHIP: &str = "/api/identity/memberships/{id}";
pub(crate) const ROLE: &str = "/api/identity/memberships/{id}/role";
pub(crate) const REVOKE: &str = "/api/identity/memberships/{id}/revoke";
pub(crate) const REINSTATE: &str = "/api/identity/memberships/{id}/reinstate";
pub(crate) const INVITATIONS: &str = "/api/identity/invitations";
pub(crate) const INVITATION: &str = "/api/identity/invitations/{id}";
pub(crate) const RESEND: &str = "/api/identity/invitations/{id}/resend";
pub(crate) const CANCEL: &str = "/api/identity/invitations/{id}/cancel";
pub(crate) const DECLINE: &str = "/api/identity/invitations/{id}/decline";
pub(crate) const KEYS: &str = "/api/identity/api-keys";
pub(crate) const KEY: &str = "/api/identity/api-keys/{id}";
const ROTATE_KEY: &str = "/api/identity/api-keys/{id}/rotate";
pub(crate) const REVOKE_KEY: &str = "/api/identity/api-keys/{id}/revoke";
const HUB: &str = "/api/identity/access-hub";
pub(crate) const HUB_ACCOUNT: &str = "/api/identity/access-hub/accounts/{accountId}";
pub(crate) const HUB_USER: &str = "/api/identity/access-hub/users/{userId}/account";
const COHORT: &str = "/api/public/identity/founders-cohort";
const ATTEMPTS: &str = "/api/identity/account-management/attempts";
const AGREEMENTS: &str = "/api/identity/consents/agreements";
const AGREE: &str = "/api/identity/consents/agreements/accept";
const TERMS: &str = "/api/identity/consents/terms-of-service";
const ACCEPT: &str = "/api/identity/consents/terms-of-service/accept";
const ACTIVATE: &str = "/api/identity/admin/consents/{policyKey}/activate";
const DEACTIVATE: &str = "/api/identity/admin/consents/{policyKey}/deactivate";
const CAPABILITY: &str = "/api/identity/account-capabilities/{accountId}/{capabilityKey}";
const GRANT: &str = "/api/identity/account-capabilities/grant";
const TAKE_AWAY: &str = "/api/identity/account-capabilities/revoke";

/// The header that makes a change one that can be asked after. Without it the same change is a command.
const KEYED: &str = "idempotency-key";

const fn read(path: &'static str, access: Access, waits: Waits) -> Rule {
    rule(Method::GET, path, access, waits)
}

/// A change: `Routes::change` where it takes a key and has one, and otherwise `Routes::command`.
const fn command(method: Method, path: &'static str, access: Access) -> Rule {
    rule(method, path, access, Waits::None)
}

const fn rule(method: Method, path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access,
        refusals: Refusals {
            signed_out: Some(SIGNED_OUT),
            forbidden: Some(FORBIDDEN),
        },
        waits,
    }
}

/// Without one of them nothing is given, or the site is taken for the one the host names.
const fn setting(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

const VIEW: Access = Access::Permission("accounts.view");
const MANAGE: Access = Access::Permission("accounts.manage");
const SECURITY: Access = Access::Permission("security.manage");
const MEMBERS: Access = Access::Permission("memberships.view");
const INVITE: Access = Access::Permission("memberships.manage");

const ON_MEMBERSHIPS: Waits = Waits::On(&["identity-membership-projection"]);
const ON_INVITATIONS: Waits = Waits::On(&["identity-invitation-projection"]);
const ON_KEYS: Waits = Waits::On(&["identity-api-key-projection"]);

/// Each source a projection reads, with the version its checkpoint carries.
macro_rules! projections {
    ($($name:literal: $source:literal $version:literal;)+) => {
        &[$(Projection {
            context: NAME,
            name: $name,
            subscriptions: &[Subscription {
                source: $source,
                checkpoint: concat!($name, ":", $source, ":", $version),
            }],
        }),+]
    };
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(
                DISPLAY,
                Access::SignedIn,
                Waits::On(&[
                    "identity-account-projection",
                    "identity-user-projection",
                    "identity-membership-projection",
                ]),
            ),
            read(PREFERENCES, Access::SignedIn, Waits::All),
            read(
                CONSENTS,
                Access::SignedIn,
                Waits::On(&[
                    "identity-consent-projection",
                    "identity-consent-current-state-projection",
                ]),
            ),
            read(ACCOUNTS, VIEW, Waits::All),
            read(ACCOUNT, VIEW, Waits::On(&["identity-account-projection"])),
            read(
                ADDRESSES,
                VIEW,
                Waits::On(&["identity-shipping-address-projection"]),
            ),
            read(USERS, SECURITY, Waits::All),
            read(USER, SECURITY, Waits::On(&["identity-user-projection"])),
            read(MEMBERSHIPS, MEMBERS, ON_MEMBERSHIPS),
            read(MEMBERSHIP, MEMBERS, ON_MEMBERSHIPS),
            read(INVITATIONS, INVITE, ON_INVITATIONS),
            read(INVITATION, INVITE, ON_INVITATIONS),
            read(KEYS, SECURITY, ON_KEYS),
            read(KEY, SECURITY, ON_KEYS),
            read(HUB, VIEW, Waits::All),
            read(
                HUB_ACCOUNT,
                VIEW,
                Waits::On(&[
                    "identity-account-projection",
                    "identity-user-projection",
                    "identity-membership-projection",
                    "identity-invitation-projection",
                    "identity-api-key-projection",
                ]),
            ),
            read(HUB_USER, VIEW, Waits::All),
            read(COHORT, Access::SignedIn, Waits::All),
            read(ATTEMPTS, Access::SignedIn, Waits::All),
            read(
                AGREEMENTS,
                Access::Optional,
                Waits::On(&[
                    "identity-consent-projection",
                    "identity-consent-current-state-projection",
                ]),
            ),
            read(
                TERMS,
                Access::SignedIn,
                Waits::On(&["identity-consent-projection"]),
            ),
            read(CAPABILITY, Access::SignedIn, Waits::All),
            command(Method::PUT, USER, SECURITY),
            command(Method::POST, INVITATIONS, INVITE),
            command(Method::POST, RESEND, INVITE),
            command(Method::POST, CANCEL, INVITE),
            command(Method::PUT, ROLE, INVITE),
            command(Method::POST, REVOKE, INVITE),
            command(Method::POST, REINSTATE, INVITE),
            command(Method::PUT, ACCOUNT, MANAGE),
            command(Method::POST, ADDRESSES, MANAGE),
            command(Method::PUT, PLACE, MANAGE),
            command(Method::POST, USE, MANAGE),
            command(Method::POST, ARCHIVE, MANAGE),
            command(Method::POST, WITHDRAW, Access::SignedIn),
            rule(Method::POST, REPORTS, Access::SignedIn, Waits::None),
            command(Method::POST, ACCOUNTS, MANAGE),
            command(Method::POST, SUSPEND, MANAGE),
            command(Method::POST, REACTIVATE, MANAGE),
            command(Method::POST, CLOSE, MANAGE),
            command(Method::POST, BADGES, MANAGE),
            command(Method::DELETE, BADGE, MANAGE),
            command(Method::POST, USERS, SECURITY),
            command(Method::POST, CONTACTS, SECURITY),
            command(Method::POST, VERIFY, SECURITY),
            command(Method::POST, WAYS, SECURITY),
            command(Method::DELETE, WAY, SECURITY),
            command(Method::POST, SUSPEND_USER, SECURITY),
            command(Method::POST, REACTIVATE_USER, SECURITY),
            command(Method::POST, MEMBERSHIPS, INVITE),
            command(Method::POST, DECLINE, INVITE),
            command(Method::POST, KEYS, SECURITY),
            command(Method::POST, ROTATE_KEY, SECURITY),
            command(Method::POST, REVOKE_KEY, SECURITY),
            command(Method::PUT, PREFERENCES, Access::SignedIn),
            command(Method::POST, AGREE, Access::Optional),
            command(Method::POST, ACCEPT, Access::SignedIn),
            command(Method::POST, ACTIVATE, Access::SignedIn),
            command(Method::POST, DEACTIVATE, Access::SignedIn),
            command(Method::POST, GRANT, Access::SignedIn),
            command(Method::POST, TAKE_AWAY, Access::SignedIn),
        ],
        relayed: &[],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "identity-account-projection": "identity" "v1";
            "identity-user-projection": "identity" "v1";
            "identity-membership-projection": "identity" "v1";
            "identity-invitation-projection": "identity" "v1";
            "identity-founders-cohort-projection": "identity" "v1";
            "identity-api-key-projection": "identity" "v1";
            "identity-consent-projection": "identity" "v1";
            "identity-consent-current-state-projection": "identity" "v1";
            "identity-user-preferences-projection": "identity" "v1";
            "identity-shipping-address-projection": "identity" "v1";
            "identity-founder-claim-reaction": "marketplace" "v1";
            "platform-policy-document-projection": "identity" "v1";
            "identity-profile-redaction-reaction": "platform-operations" "v1";
        },
    },
    reads: &[MARKETPLACE, SETTLEMENT],
    settings: &[
        setting(AUTHORITY),
        setting(INSTANCE),
        setting(RELEASE),
        setting(DEPLOYMENT),
        setting(NODE),
        setting(TRUST_FORWARDED),
        EASYPOST_KEY,
        EASYPOST_MODE,
        EASYPOST_BASE,
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

/// The secret key of the account that addresses are checked with. Nothing says it, in an answer or a log.
const EASYPOST_KEY: Setting = optional("EASYPOST_API_KEY");
const EASYPOST_MODE: Setting = optional("EASYPOST_MODE");
const EASYPOST_BASE: Setting = optional("EASYPOST_API_BASE_URL");

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

/// The account the environment names, or None where it names none that can be used.
fn account<'a>(setting: impl Fn(Setting) -> Option<&'a str>) -> Option<EasyPost> {
    let mode = Mode::named(setting(EASYPOST_MODE).unwrap_or("test"))?;
    EasyPost::new(setting(EASYPOST_KEY)?, setting(EASYPOST_BASE), mode)
}

struct Routes {
    db: Pool,
    marketplace: Pool,
    settlement: Pool,
    /// Who knows whether mail can be delivered to an address, where this host may ask.
    easypost: Option<EasyPost>,
    /// Who may say what an account may do beyond its role. None where nobody may.
    authority: Option<Authority>,
    trusts_forwarded: bool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            marketplace: hosted.database(MARKETPLACE),
            settlement: hosted.database(SETTLEMENT),
            easypost: account(|setting| hosted.setting(setting.name)),
            authority: Authority::of(|name| hosted.setting(name)),
            trusts_forwarded: trusts_forwarded(|name| hosted.setting(name)),
        }
    }
}

impl Answers for Routes {
    fn begin(self: Arc<Self>) -> Beginning {
        Box::pin(async move {
            let Some(authority) = &self.authority else {
                return Ok(());
            };
            let recorded = authority.record(&self.db).await;
            recorded
                .map_err(|why| Failed(format!("who may give a capability is not recorded: {why}")))
        })
    }

    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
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
            ATTEMPTS => return self.look(call, acting.as_ref()).await,
            WITHDRAW => return self.withdraw(call, acting.as_ref()).await,
            REPORTS => return reports::submit(&self.db, call).await,
            TERMS => return activation::terms(&self.db, call.signed_in()?).await,
            AGREEMENTS => return agreements::all(&self.db, call, acting.as_ref()).await,
            AGREE => return agreements::agree(&self.db, call, acting.as_ref()).await,
            ACCEPT => {
                let caller = call.signed_in()?.clone();
                let is_agent = acting.is_some_and(|acting| acting.grant_id.is_some());
                let context = changes::context(&caller, call.trace);
                let caller = (&caller, is_agent);
                let commits = &call.commits;
                let done = activation::accept_terms(&self.db, caller, call.body, &context, commits);
                return done.await.or_else(Ended::answer);
            }
            PREFERENCES if rule.method == Method::PUT => {
                let context = changes::context(call.signed_in()?, call.trace.clone());
                let trusts_forwarded = self.trusts_forwarded;
                return preference_changes::change(&self.db, call, &context, trusts_forwarded)
                    .await;
            }
            _ => {}
        }
        let acting = acting.ok_or_else(|| Failed("a caller acts in no role".into()))?;
        if let ACTIVATE | DEACTIVATE | CAPABILITY | GRANT | TAKE_AWAY = rule.path {
            return self.administer(rule.path, call, &acting).await;
        }
        if rule.method != Method::GET {
            // The TypeScript API may take the request as long as nothing is stored. That it then asks about the
            // address again does no harm.
            if [ADDRESSES, PLACE].contains(&rule.path) {
                changes_only_databases();
            }
            let action = takes_a_key(rule.path).filter(|_| call.headers.contains_key(KEYED));
            if let Some(action) = action {
                return self.change(action, call, &acting).await;
            }
            let done = self.command(rule.path, call, &acting).await;
            return done.or_else(Ended::answer);
        }
        let (db, query) = (&self.db, &call.query);
        let caller = call.signed_in()?;
        let is_admin = acting.is_platform_admin();
        match rule.path {
            DISPLAY => display::current(db, caller, &acting).await,
            PREFERENCES => preferences::own(db, &caller.user_id).await,
            CONSENTS => consents::all(db, caller, query).await,
            ACCOUNTS => accounts::all(db, caller, is_admin, query).await,
            ACCOUNT => accounts::one(db, caller, is_admin, call.params.get("id")).await,
            ADDRESSES => {
                let account = call.params.get("accountId");
                addresses::all(db, caller, is_admin, account, query).await
            }
            USERS => users::all(db, caller, is_admin, query).await,
            USER => users::one(db, caller, is_admin, call.params.get("id")).await,
            MEMBERSHIPS => memberships::all(db, caller, is_admin, query).await,
            MEMBERSHIP => memberships::one(db, caller, is_admin, call.params.get("id")).await,
            INVITATIONS => invitations::all(db, caller, is_admin, query).await,
            INVITATION => invitations::one(db, caller, is_admin, call.params.get("id")).await,
            KEYS => api_keys::all(db, caller, is_admin, query).await,
            KEY => api_keys::one(db, caller, is_admin, call.params.get("id")).await,
            HUB => hub::home(db, caller, is_admin, query).await,
            HUB_ACCOUNT => {
                let account = call.params.get("accountId");
                hub::account(db, caller, is_admin, account, query).await
            }
            HUB_USER => hub::account_of(db, caller, is_admin, call.params.get("userId")).await,
            COHORT => cohort::count(db).await,
            _ => Err(unhandled()),
        }
    }

    /// What an administrator says for everybody, or of what an account may do.
    async fn administer(
        &self,
        path: &'static str,
        call: Call,
        acting: &Acting,
    ) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        let context = &changes::context(&caller, call.trace);
        let (db, params, body) = (&self.db, &call.params, call.body);
        let administration = Administration {
            db,
            authority: self.authority.as_ref(),
            context,
        };
        Ok(match path {
            CAPABILITY => {
                let (account, key) = (params.get("accountId"), params.get("capabilityKey"));
                administration.told(acting, account, key).await
            }
            GRANT | TAKE_AWAY => administration.change(acting, path == GRANT, body).await,
            _ => {
                let commits = &call.commits;
                let activation = Activation {
                    db,
                    context,
                    commits,
                };
                let text = params.get("policyKey");
                let is_put_in_force = path == ACTIVATE;
                activation
                    .change(&caller, acting, text, body, is_put_in_force)
                    .await
            }
        })
    }

    /// `submitAccountManagement`, behind what each route looks at before it.
    async fn change(&self, action: Action, call: Call, acting: &Acting) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        let target = match target(action, &call.params, &caller) {
            // That body is looked at first.
            Err(refused) if action != Action::UpdateProfile => return Ok(refused),
            target => target,
        };
        let key = call.header(KEYED);
        // A body nothing is taken from is not looked at.
        let body = if action.fields().is_empty() {
            json!({})
        } else {
            let body = match call.body.read().await {
                Ok(body) => body,
                Err(refused) => return Ok(refused),
            };
            // Where nobody can be asked about an address, the TypeScript API takes the request.
            if action.says_where() && self.easypost.is_none() {
                return Ok(Answer::relayed());
            }
            coerce::parse(&body).ok_or_else(|| Failed("a body that is not JSON".into()))?
        };
        let target = match target {
            Ok(target) => target,
            Err(refused) => return Ok(refused),
        };
        let Some(key) = key.as_deref().and_then(Key::read) else {
            return Ok(keyless());
        };
        let changes = self.changes(&caller, Some(acting), call.trace);
        let outcome = changes.make(action, target, &body, &key, &call.commits);
        Ok(outcome.await.of_a_change())
    }

    /// What is done without a key. Each looks at its request in the order the TypeScript does, and the body
    /// comes after whose it is.
    async fn command(
        &self,
        path: &'static str,
        call: Call,
        acting: &Acting,
    ) -> Result<Answer, Ended> {
        let caller = call.signed_in()?.clone();
        let Call {
            params,
            body,
            commits,
            trace,
            ..
        } = call;
        let commands = self.commands(&caller, trace, &commits);
        let is_admin = acting.is_platform_admin();
        let for_admin = || allowed(is_admin);
        let account = || crate::id(params.get("id"), "acc", "accountId");
        let user = || crate::id(params.get("id"), "usr", "userId");
        let invitation = || crate::id(params.get("id"), "ivt", "invitationId");
        match path {
            ACCOUNTS => {
                for_admin()?;
                account_commands::create(&commands, &json_of(body).await?).await
            }
            SUSPEND | REACTIVATE | CLOSE => {
                let id = account()?;
                allowed(is_admin || caller.account_id == id)?;
                let body = body.read().await?;
                match path {
                    SUSPEND => account_commands::suspend(&commands, id, &body).await,
                    REACTIVATE => account_commands::reactivate(&commands, id, &body).await,
                    _ => {
                        let settlement = &self.settlement;
                        account_commands::close(&commands, settlement, id, is_admin, &body).await
                    }
                }
            }
            BADGES => {
                let id = account()?;
                for_admin()?;
                account_commands::assign(&commands, id, &json_of(body).await?).await
            }
            BADGE => {
                let id = account()?;
                for_admin()?;
                account_commands::remove(&commands, id, params.get("badgeKey")).await
            }
            USERS => {
                allowed(caller.may("security.platform.manage"))?;
                user_commands::create(&commands, &json_of(body).await?).await
            }
            USER => {
                let id = user()?;
                allowed(is_admin || caller.user_id == id)?;
                user_commands::rename(&commands, id, &json_of(body).await?).await
            }
            ACCOUNT => {
                let body = json_of(body).await?;
                let id = account()?;
                allowed(is_admin || caller.account_id == id)?;
                account_commands::rename(&commands, id, &body).await
            }
            ADDRESSES | PLACE => {
                let id = crate::id(params.get("accountId"), "acc", "accountId")?;
                allowed(is_admin || caller.account_id == id)?;
                let body = body.read().await?;
                let Some(easypost) = &self.easypost else {
                    return Ok(Answer::relayed());
                };
                let body = coerce::parse(&body);
                let body = body.ok_or_else(|| Failed("a body that is not JSON".into()))?;
                let address = (path == PLACE).then(|| params.get("shippingAddressId"));
                let address = address.map(|address| crate::id(address, "adr", "shippingAddressId"));
                addresses::keep(&commands, easypost, id, address.transpose()?, &body).await
            }
            USE | ARCHIVE => {
                let id = crate::id(params.get("accountId"), "acc", "accountId")?;
                allowed(is_admin || caller.account_id == id)?;
                let address = params.get("shippingAddressId");
                let address = crate::id(address, "adr", "shippingAddressId")?;
                let now = changes::now() as i64;
                addresses::change(&commands, id, address, path == USE, now).await
            }
            CONTACTS => {
                let id = user()?;
                for_admin()?;
                user_commands::reach(&commands, id, &json_of(body).await?).await
            }
            VERIFY => {
                let id = user()?;
                let contact = params.get("contactMethodId");
                let contact = user_commands::contact(contact, id)?;
                for_admin()?;
                user_commands::verify(&commands, id, contact, changes::now() as i64).await
            }
            WAYS => {
                let id = user()?;
                allowed(is_admin || caller.user_id == id)?;
                let body = json_of(body).await?;
                let way = body["authMethod"].as_str();
                user_commands::sign_in_by(&commands, id, way, is_admin).await
            }
            WAY => {
                let id = user()?;
                allowed(is_admin || caller.user_id == id)?;
                let way = Some(params.get("authMethod"));
                user_commands::sign_in_no_more_by(&commands, id, way).await
            }
            SUSPEND_USER | REACTIVATE_USER => {
                let id = user()?;
                for_admin()?;
                user_commands::suspend(&commands, id, path == SUSPEND_USER).await
            }
            MEMBERSHIPS => {
                let body = json_of(body).await?;
                memberships::grant(&commands, &caller.account_id, acting, &body).await
            }
            ROLE | REVOKE | REINSTATE => {
                let id = crate::id(params.get("id"), "mbr", "membershipId")?;
                let action = takes_a_key(path).ok_or_else(unhandled)?;
                let account = &caller.account_id;
                memberships::change(&commands, account, acting, action, id, body).await
            }
            INVITATIONS => {
                let body = json_of(body).await?;
                invitations::create(&commands, &caller.account_id, acting, &body).await
            }
            RESEND => {
                let id = invitation()?;
                invitations::resend(&commands, &caller.account_id, is_admin, id, body).await
            }
            CANCEL => {
                let id = invitation()?;
                invitations::cancel(&commands, &caller.account_id, is_admin, id).await
            }
            DECLINE => {
                let id = invitation()?;
                invitations::decline(&commands, &caller.account_id, is_admin, id).await
            }
            KEYS => {
                let body = json_of(body).await?;
                api_key_changes::create(&commands, &caller.user_id, is_admin, &body).await
            }
            ROTATE_KEY | REVOKE_KEY => {
                let id = crate::id(params.get("id"), "key", "apiKeyId")?;
                let user = &caller.user_id;
                if path == ROTATE_KEY {
                    api_key_changes::rotate(&commands, user, is_admin, id).await
                } else {
                    api_key_changes::revoke(&commands, user, is_admin, id).await
                }
            }
            _ => Err(unhandled().into()),
        }
    }

    /// `POST /consents/:id/withdraw`. With a key the id is looked at with the rest of the request.
    async fn withdraw(&self, call: Call, acting: Option<&Acting>) -> Result<Answer, Failed> {
        if !call.headers.contains_key(KEYED) {
            return self.take_back(call, acting).await.or_else(Ended::answer);
        }
        let Some(key) = call.header(KEYED).as_deref().and_then(Key::read) else {
            return Ok(keyless());
        };
        let changes = self.changes(call.signed_in()?, acting, call.trace.clone());
        let (target, body) = (Some(call.params.get("id")), json!({}));
        let outcome = changes.make(Action::Withdraw, target, &body, &key, &call.commits);
        Ok(outcome.await.of_a_change())
    }

    async fn take_back(&self, call: Call, acting: Option<&Acting>) -> Result<Answer, Ended> {
        let caller = call.signed_in()?;
        let id = crate::id(call.params.get("id"), "cns", "consentId")?;
        let commands = self.commands(caller, call.trace.clone(), &call.commits);
        let is_admin = acting.is_some_and(Acting::is_platform_admin);
        consents::take_back(&commands, caller, is_admin, id, changes::now() as i64).await
    }

    /// What came of a change the caller has a key of.
    async fn look(&self, call: Call, acting: Option<&Acting>) -> Result<Answer, Failed> {
        let key = call.header(KEYED).as_deref().and_then(Key::read);
        let (caller, query) = (call.signed_in()?, &call.query);
        let is_known = |name| ["action", "target"].contains(&name) && query.all(name).count() == 1;
        let target = query.get("target").filter(|target| !target.is_empty());
        let action = Action::asked(query.get("action").unwrap_or_default(), target);
        let outcome = match (action, key) {
            (Some(action), Some(key)) if query.names().all(is_known) => {
                let changes = self.changes(caller, acting, None);
                changes.look(action, target, &key).await
            }
            _ => Outcome::NotRecorded,
        };
        Ok(outcome.of_a_look())
    }

    fn changes<'a>(
        &'a self,
        caller: &'a Caller,
        acting: Option<&'a Acting>,
        trace: Option<Trace>,
    ) -> Changes<'a> {
        let easypost = self.easypost.as_ref();
        Changes::by(&self.db, &self.marketplace, easypost, caller, acting, trace)
    }

    fn commands<'a>(
        &'a self,
        caller: &Caller,
        trace: Option<Trace>,
        commits: &'a Commits,
    ) -> Commands<'a> {
        Commands {
            db: &self.db,
            marketplace: &self.marketplace,
            context: changes::context(caller, trace),
            commits,
        }
    }
}

/// What is done at a path when the request has a key. None where a key is not looked at.
fn takes_a_key(path: &str) -> Option<Action> {
    Some(match path {
        USER => Action::UpdateUser,
        INVITATIONS => Action::CreateInvitation,
        RESEND => Action::ResendInvitation,
        CANCEL => Action::CancelInvitation,
        ROLE => Action::ChangeRole,
        REVOKE => Action::Revoke,
        REINSTATE => Action::Reinstate,
        ACCOUNT => Action::UpdateProfile,
        ADDRESSES => Action::CreateAddress,
        PLACE => Action::UpdateAddress,
        USE => Action::UseAddress,
        ARCHIVE => Action::ArchiveAddress,
        KEYS => Action::CreateApiKey,
        ROTATE_KEY => Action::RotateApiKey,
        REVOKE_KEY => Action::RevokeApiKey,
        _ => return None,
    })
}

/// To a key that is none.
fn keyless() -> Answer {
    let told = json!({ "outcome": "not-recorded", "code": "interruption-safe-client-required" });
    Answer::new(StatusCode::BAD_REQUEST, told)
}

/// What a change is asked for, by the path. Of an address only the account is looked at here.
fn target<'a>(
    action: Action,
    params: &'a chase_sets_api_mounts::Params,
    caller: &Caller,
) -> Result<Option<&'a str>, Answer> {
    if action.kind() == Kind::Book {
        let account = crate::id(params.get("accountId"), "acc", "accountId")?;
        return if account == caller.account_id {
            Ok(action.of().map(|_| params.get("shippingAddressId")))
        } else {
            Err(crate::forbidden())
        };
    }
    let named = action.of();
    named
        .map(|(prefix, field)| crate::id(params.get("id"), prefix, field))
        .transpose()
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

fn allowed(is_allowed: bool) -> Result<(), Answer> {
    is_allowed.then_some(()).ok_or_else(crate::forbidden)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Commits, Limits, PLATFORM_ADMIN, Query, Unread};
    use http::{HeaderMap, StatusCode};
    use std::{collections::HashMap, time::Duration};

    /// A reason for which an operator closes an account whatever its wallet holds.
    const ENFORCED: &str = r#"{"reason":"payment-risk","reference":null}"#;

    /// What a read answers over a database that never does.
    async fn answered(path: &str, acting: Option<Acting>) -> Result<Answer, Failed> {
        asked(Method::GET, path, acting, |_| {}).await
    }

    async fn asked(
        method: Method,
        uri: &str,
        acting: Option<Acting>,
        change: impl FnOnce(&mut Call),
    ) -> Result<Answer, Failed> {
        let (path, query) = uri
            .split_once('?')
            .map_or((uri, None), |(path, query)| (path, Some(query)));
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let databases =
            HashMap::from([NAME, MARKETPLACE, SETTLEMENT].map(|name| (name, pool.clone())));
        let hosted = Hosted::new(databases, HashMap::new(), Arc::new(Limits::new(pool)));
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec!["accounts.view", "security.manage"],
        };
        let mut rules = CONTEXT.mount.rules.iter();
        let is_of = |rule: &&Rule| {
            let (wanted, given) = (rule.path.split('/'), path.split('/'));
            rule.method == method
                && wanted.clone().count() == given.clone().count()
                && wanted
                    .zip(given)
                    .all(|(wanted, given)| wanted.starts_with('{') || wanted == given)
        };
        let rule = rules.find(is_of).unwrap();
        let mut call = Call {
            caller: Some(caller),
            params: rule.params(path),
            query: Query::parse(query),
            headers: HeaderMap::new(),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        };
        change(&mut call);
        (CONTEXT.answers)(&hosted)
            .answer_acting(rule, call, acting)
            .await
    }

    fn in_session(role: &str) -> Option<Acting> {
        Some(Acting {
            membership_id: "mbr_1".into(),
            role_key: role.into(),
            session_id: Some("ses_1".into()),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        })
    }

    fn of(one: &str, path: &str) -> String {
        ["{id}", "{accountId}", "{userId}"]
            .into_iter()
            .fold(path.to_owned(), |path, name| path.replace(name, one))
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            // What came of a change is told as unknown, which the tests of changes hold.
            if rule.method != Method::GET || [ATTEMPTS, CAPABILITY].contains(&rule.path) {
                continue;
            }
            let own = match rule.path {
                USER | HUB_USER => "usr_1",
                INVITATION => "ivt_1",
                _ => "acc_1",
            };
            let told = answered(&of(own, rule.path), in_session("owner")).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            assert!(told.is_err(), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn only_an_administrator_gets_to_another_account_or_user() {
        for (path, other, unlike) in [
            (ACCOUNT, "acc_2", "usr_1"),
            (ADDRESSES, "acc_2", "usr_1"),
            (USER, "usr_2", "acc_1"),
            (HUB_ACCOUNT, "acc_2", "usr_1"),
            (HUB_USER, "usr_2", "acc_1"),
        ] {
            let other = of(other, path);
            for role in ["owner", "Platform-Admin", ""] {
                let told = answered(&other, in_session(role)).await;
                assert_eq!(told, Ok(crate::forbidden()));
            }
            let administrator = in_session(PLATFORM_ADMIN);
            assert!(
                answered(&other, administrator.clone()).await.is_err(),
                "{path}"
            );
            let without_session = administrator.map(|acting| Acting {
                session_id: None,
                ..acting
            });
            let told = answered(&other, without_session).await;
            assert_eq!(told, Ok(crate::forbidden()));
            assert!(answered(&other, None).await.is_err(), "{path}");
            // An id of something else is refused before who asks is looked at, but for the hub's.
            for role in ["owner", PLATFORM_ADMIN] {
                let told = answered(&of(unlike, path), in_session(role)).await;
                let refused = told.map(|answer| answer.status).ok();
                let wanted = match (path, role) {
                    (HUB_ACCOUNT | HUB_USER, "owner") => Some(StatusCode::FORBIDDEN),
                    (HUB_ACCOUNT | HUB_USER, _) => None,
                    _ => Some(StatusCode::BAD_REQUEST),
                };
                assert_eq!(refused, wanted, "{path}");
            }
        }
    }

    const KEY: &str = "0f8fad5b-d9cb-4a3b-8c1d-7a9f2f6b1c2d";

    fn with_key(call: &mut Call, key: &str) {
        call.headers.insert(KEYED, key.parse().unwrap());
    }

    /// The status, whether a cache may not keep it, and the body.
    fn told(answer: Answer) -> (u16, bool, String) {
        let is_uncached = answer.headers.iter().any(|(_, value)| *value == "no-store");
        (answer.status.as_u16(), is_uncached, answer.body.to_string())
    }

    async fn changed(
        user: &str,
        key: &str,
        body: Result<&'static str, Unread>,
    ) -> Result<Answer, Failed> {
        let path = of(user, USER);
        asked(Method::PUT, &path, in_session("owner"), |call| {
            with_key(call, key);
            call.body = Body::new(async move { body.map(Into::into) });
        })
        .await
    }

    #[tokio::test]
    async fn a_change_is_refused_before_anything_is_asked_of_the_database() {
        for (user, key, body, status, is_uncached, text) in [
            (
                "acc_1",
                KEY,
                Err(Unread::Broken),
                400,
                false,
                "validation_failed",
            ),
            (
                "usr_1",
                "",
                Err(Unread::TooLarge),
                413,
                false,
                "payload_too_large",
            ),
            (
                "usr_1",
                "usr_1",
                Ok("[]"),
                400,
                false,
                r#"{"outcome":"not-recorded","code":"interruption-safe-client-required"}"#,
            ),
            (
                "usr_1",
                KEY,
                Ok("[]"),
                400,
                true,
                r#"{"outcome":"not-recorded","code":"validation-failed"}"#,
            ),
            (
                "usr_1",
                KEY,
                Ok(r#"{"displayName":"x"}"#),
                503,
                true,
                r#"{"outcome":"indeterminate","code":"INDETERMINATE"}"#,
            ),
        ] {
            let (found, kept, body) = told(changed(user, key, body).await.unwrap());
            assert_eq!((found, kept), (status, is_uncached), "{text}");
            assert!(body.contains(text), "{text}");
        }
        for key in ["", KEY] {
            assert!(changed("usr_1", key, Ok("{")).await.is_err());
        }
    }

    #[tokio::test]
    async fn each_change_of_an_invitation_looks_at_its_request_in_its_own_order() {
        const UNREAD: Result<&str, Unread> = Err(Unread::TooLarge);
        let good = r#"{"invitationId":"ivt_1","email":"a@example.test","roleKey":"viewer","expiresAt":"2027-12-28T00:00:00Z"}"#;
        for (path, key, body, status, text) in [
            (INVITATIONS, "", UNREAD, 413, "payload_too_large"),
            (
                INVITATIONS,
                "",
                Ok("[]"),
                400,
                "interruption-safe-client-required",
            ),
            (INVITATIONS, KEY, Ok("{}"), 400, "validation-failed"),
            (INVITATIONS, KEY, Ok(good), 503, "INDETERMINATE"),
            (
                "/api/identity/invitations/usr_1/resend",
                "",
                UNREAD,
                400,
                "invitationId must start",
            ),
            (
                "/api/identity/invitations/ivt_1/resend",
                "",
                UNREAD,
                413,
                "payload_too_large",
            ),
            (
                "/api/identity/invitations/ivt_1/resend",
                KEY,
                Ok(good),
                400,
                "validation-failed",
            ),
            (
                "/api/identity/invitations/usr_1/cancel",
                "",
                UNREAD,
                400,
                "invitationId must start",
            ),
            (
                "/api/identity/invitations/ivt_1/cancel",
                "",
                UNREAD,
                400,
                "interruption-safe-client-required",
            ),
            (
                "/api/identity/invitations/ivt_1/cancel",
                KEY,
                UNREAD,
                503,
                "INDETERMINATE",
            ),
        ] {
            let answer = asked(Method::POST, path, in_session("owner"), |call| {
                let mut caller = call.caller.take().unwrap();
                caller.permissions.push("memberships.manage");
                call.caller = Some(caller);
                with_key(call, key);
                call.body = Body::new(async move { body.map(Into::into) });
            });
            let (found, _, body) = told(answer.await.unwrap());
            assert_eq!(found, status, "{path} {text}");
            assert!(body.contains(text), "{path} {text}");
        }
    }

    #[tokio::test]
    async fn a_change_of_an_account_looks_at_its_request_in_its_own_order() {
        const UNREAD: Result<&str, Unread> = Err(Unread::TooLarge);
        let places = "/api/identity/accounts/acc_1/shipping-addresses";
        for (method, path, key, body, status, text) in [
            (
                Method::PUT,
                "/api/identity/accounts/usr_1",
                "",
                UNREAD,
                413,
                "payload_too_large",
            ),
            (
                Method::PUT,
                "/api/identity/accounts/usr_1",
                "",
                Ok("[]"),
                400,
                "accountId must",
            ),
            (
                Method::PUT,
                "/api/identity/accounts/acc_1",
                "",
                Ok("[]"),
                400,
                "interruption-safe",
            ),
            (
                Method::PUT,
                "/api/identity/accounts/acc_1",
                KEY,
                Ok("[]"),
                400,
                "validation-failed",
            ),
            (
                Method::PUT,
                "/api/identity/accounts/acc_2",
                KEY,
                Ok("{}"),
                503,
                "INDETERMINATE",
            ),
            (
                Method::POST,
                "usr_1/shipping-addresses/adr_1/default",
                "",
                UNREAD,
                400,
                "accountId must",
            ),
            (
                Method::POST,
                "acc_2/shipping-addresses/adr_1/default",
                "",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                Method::POST,
                "acc_2/shipping-addresses/adr_1/archive",
                KEY,
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                Method::POST,
                "usr_1/default",
                "",
                UNREAD,
                400,
                "interruption-safe",
            ),
            (
                Method::POST,
                "usr_1/archive",
                KEY,
                UNREAD,
                400,
                "validation-failed",
            ),
            (
                Method::POST,
                "adr_1/default",
                KEY,
                UNREAD,
                503,
                "INDETERMINATE",
            ),
        ] {
            let path = match path {
                path if path.starts_with('/') => path.to_owned(),
                path if path.contains("shipping") => format!("/api/identity/accounts/{path}"),
                path => format!("{places}/{path}"),
            };
            let answer = asked(method, &path, in_session("owner"), |call| {
                let mut caller = call.caller.take().unwrap();
                caller.permissions.push("accounts.manage");
                call.caller = Some(caller);
                with_key(call, key);
                call.body = Body::new(async move { body.map(Into::into) });
            });
            let (found, _, body) = told(answer.await.unwrap());
            assert_eq!(found, status, "{path} {text}");
            assert!(body.contains(text), "{path} {text}");
        }
    }

    /// Each as an owner, or as staff, whose own id an account or a person is where the path says `_1`.
    #[tokio::test]
    async fn each_command_looks_at_its_request_in_the_order_the_typescript_does() {
        const UNREAD: Result<&str, Unread> = Err(Unread::TooLarge);
        const LARGE: &str = "payload_too_large";
        let staff = PLATFORM_ADMIN;
        for (method, path, role, body, status, text) in [
            // What takes a key as well: whose it is, then the body.
            ("PUT", "users/acc_1", "owner", UNREAD, 400, "userId must"),
            ("PUT", "users/usr_2", "owner", UNREAD, 403, FORBIDDEN),
            ("PUT", "users/usr_2", staff, UNREAD, 413, LARGE),
            // Of an account the body first.
            ("PUT", "accounts/usr_1", "owner", UNREAD, 413, LARGE),
            (
                "PUT",
                "accounts/usr_1",
                "owner",
                Ok("{}"),
                400,
                "accountId must",
            ),
            ("PUT", "accounts/acc_2", "owner", Ok("{}"), 403, FORBIDDEN),
            // Both ids of an address, and who asks in between.
            (
                "POST",
                "accounts/usr_1/shipping-addresses/x/default",
                "owner",
                UNREAD,
                400,
                "accountId must",
            ),
            (
                "POST",
                "accounts/acc_2/shipping-addresses/x/archive",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "accounts/acc_1/shipping-addresses/x/default",
                "owner",
                UNREAD,
                400,
                "shippingAddressId must",
            ),
            (
                "POST",
                "accounts/acc_2/shipping-addresses/x/archive",
                staff,
                UNREAD,
                400,
                "shippingAddressId must",
            ),
            (
                "PUT",
                "memberships/usr_1/role",
                "owner",
                UNREAD,
                400,
                "membershipId must",
            ),
            (
                "POST",
                "memberships/usr_1/revoke",
                "owner",
                UNREAD,
                400,
                "membershipId must",
            ),
            (
                "POST",
                "memberships/usr_1/reinstate",
                "owner",
                UNREAD,
                400,
                "membershipId must",
            ),
            ("POST", "invitations", "owner", UNREAD, 413, LARGE),
            (
                "POST",
                "invitations",
                "owner",
                Ok("{}"),
                400,
                "invitationId must",
            ),
            (
                "POST",
                "invitations",
                "owner",
                Ok(r#"{"invitationId":"ivt_1"}"#),
                400,
                "accountId must",
            ),
            (
                "POST",
                "invitations",
                "owner",
                Ok(r#"{"invitationId":"ivt_1","accountId":"acc_2"}"#),
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "invitations",
                "owner",
                Ok(r#"{"invitationId":"ivt_1","accountId":"acc_1"}"#),
                400,
                "Role key",
            ),
            (
                "POST",
                "invitations",
                "viewer",
                Ok(r#"{"invitationId":"ivt_1","accountId":"acc_1","roleKey":"owner"}"#),
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "invitations",
                "owner",
                Ok(
                    r#"{"invitationId":"ivt_1","accountId":"acc_1","roleKey":"viewer","expiresAt":"2027-12-28"}"#,
                ),
                400,
                "date and time",
            ),
            (
                "POST",
                "invitations/usr_1/resend",
                "owner",
                UNREAD,
                400,
                "invitationId must",
            ),
            (
                "POST",
                "invitations/ivt_1/resend",
                "owner",
                UNREAD,
                413,
                LARGE,
            ),
            (
                "POST",
                "invitations/usr_1/cancel",
                "owner",
                UNREAD,
                400,
                "invitationId must",
            ),
            (
                "POST",
                "consents/usr_1/withdraw",
                "owner",
                UNREAD,
                400,
                "consentId must",
            ),
            // Who asks, then the body, then the id in it.
            ("POST", "accounts", "owner", UNREAD, 403, FORBIDDEN),
            ("POST", "accounts", staff, UNREAD, 413, LARGE),
            ("POST", "accounts", staff, Ok("[]"), 400, "accountId must"),
            (
                "POST",
                "accounts",
                staff,
                Ok(r#"{"accountId":"acc_a.b"}"#),
                400,
                "Expected an 'acc_' id",
            ),
            // The id, who asks, then the body.
            (
                "POST",
                "accounts/usr_1/suspend",
                "owner",
                UNREAD,
                400,
                "accountId must",
            ),
            (
                "POST",
                "accounts/acc_2/suspend",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "accounts/acc_1/suspend",
                "owner",
                UNREAD,
                413,
                LARGE,
            ),
            (
                "POST",
                "accounts/acc_1/suspend",
                "owner",
                Ok("{"),
                400,
                "validation_failed",
            ),
            (
                "POST",
                "accounts/acc_2/reactivate",
                staff,
                Ok("[]"),
                400,
                "must be a JSON",
            ),
            (
                "POST",
                "accounts/acc_2/reactivate",
                staff,
                Ok(r#"{"reason":"payment-risk","reference":null}"#),
                400,
                "invalid for this action",
            ),
            (
                "POST",
                "accounts/usr_1/close",
                "owner",
                UNREAD,
                400,
                "accountId must",
            ),
            (
                "POST",
                "accounts/acc_2/close",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "accounts/acc_1/close",
                "owner",
                Ok(r#"{"reason":"issue-resolved","reference":null}"#),
                400,
                "invalid for this action",
            ),
            // Then what the wallet holds, which here nobody can say. An operator's reason does not wait for it, but
            // a reason to close is no operator's from a member.
            (
                "POST",
                "accounts/acc_1/close",
                "owner",
                Ok(ENFORCED),
                503,
                "account_close_wallet_unavailable",
            ),
            (
                "POST",
                "accounts/acc_2/close",
                staff,
                Ok(""),
                503,
                "account_close_wallet_unavailable",
            ),
            (
                "POST",
                "accounts/usr_1/badges",
                "owner",
                UNREAD,
                400,
                "accountId must",
            ),
            (
                "POST",
                "accounts/acc_1/badges",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            ("POST", "accounts/acc_1/badges", staff, UNREAD, 413, LARGE),
            (
                "POST",
                "accounts/acc_1/badges",
                staff,
                Ok("{}"),
                400,
                "not supported",
            ),
            (
                "DELETE",
                "accounts/usr_1/badges/x",
                "owner",
                UNREAD,
                400,
                "accountId must",
            ),
            (
                "DELETE",
                "accounts/acc_1/badges/x",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "DELETE",
                "accounts/acc_1/badges/x",
                staff,
                UNREAD,
                400,
                "not supported",
            ),
            ("POST", "users", staff, UNREAD, 403, FORBIDDEN),
            (
                "POST",
                "users/acc_1/contact-methods",
                "owner",
                UNREAD,
                400,
                "userId must",
            ),
            (
                "POST",
                "users/usr_1/contact-methods",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "users/usr_1/contact-methods",
                staff,
                UNREAD,
                413,
                LARGE,
            ),
            (
                "POST",
                "users/usr_1/contact-methods",
                staff,
                Ok("{}"),
                400,
                "contactMethodId",
            ),
            // Both ids come before who asks.
            (
                "POST",
                "users/usr_1/contact-methods/usr_1/verify",
                "owner",
                UNREAD,
                400,
                "contactMethodId must",
            ),
            (
                "POST",
                "users/usr_1/contact-methods/usr_2-primary-email/verify",
                PLATFORM_ADMIN,
                UNREAD,
                400,
                "contactMethodId must",
            ),
            (
                "POST",
                "users/usr_1/contact-methods/usr_1-primary-email/verify",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "users/usr_1/contact-methods/ctm_1/verify",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "users/usr_2/auth-methods",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "users/usr_1/auth-methods",
                "owner",
                UNREAD,
                413,
                LARGE,
            ),
            (
                "POST",
                "users/usr_1/auth-methods",
                "owner",
                Ok("{}"),
                400,
                "Auth method",
            ),
            (
                "DELETE",
                "users/acc_1/auth-methods/x",
                "owner",
                UNREAD,
                400,
                "userId must",
            ),
            (
                "DELETE",
                "users/usr_2/auth-methods/x",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "DELETE",
                "users/usr_1/auth-methods/x",
                "owner",
                UNREAD,
                400,
                "validation_error",
            ),
            (
                "POST",
                "users/acc_1/suspend",
                "owner",
                UNREAD,
                400,
                "userId must",
            ),
            (
                "POST",
                "users/usr_1/suspend",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "users/usr_1/reactivate",
                "owner",
                UNREAD,
                403,
                FORBIDDEN,
            ),
            // The body, each id in it, whose account it is, then the role.
            ("POST", "memberships", "owner", UNREAD, 413, LARGE),
            (
                "POST",
                "memberships",
                "owner",
                Ok("{}"),
                400,
                "membershipId must",
            ),
            (
                "POST",
                "memberships",
                "owner",
                Ok(r#"{"membershipId":"mbr_1","userId":"usr_2","accountId":"acc_2"}"#),
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "memberships",
                staff,
                Ok(
                    r#"{"membershipId":"mbr_1","userId":"usr_2","accountId":"acc_2","roleKey":"platform-admin"}"#,
                ),
                400,
                memberships::NO_SUCH_ROLE,
            ),
            (
                "POST",
                "memberships",
                "manager",
                Ok(
                    r#"{"membershipId":"mbr_1","userId":"usr_2","accountId":"acc_1","roleKey":"owner"}"#,
                ),
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "invitations/usr_1/decline",
                "owner",
                UNREAD,
                400,
                "invitationId must",
            ),
            // The body, whose key it is to be, then who asks. A key has only its id to be looked at.
            ("POST", "api-keys", "owner", UNREAD, 413, LARGE),
            ("POST", "api-keys", "owner", Ok("[]"), 400, "userId must"),
            (
                "POST",
                "api-keys",
                staff,
                Ok(r#"{"userId":"acc_1"}"#),
                400,
                "userId must",
            ),
            (
                "POST",
                "api-keys",
                "owner",
                Ok(r#"{"userId":"usr_2"}"#),
                403,
                FORBIDDEN,
            ),
            (
                "POST",
                "api-keys/usr_1/rotate",
                "owner",
                UNREAD,
                400,
                "apiKeyId must",
            ),
            (
                "POST",
                "api-keys/usr_1/revoke",
                staff,
                UNREAD,
                400,
                "apiKeyId must",
            ),
        ] {
            let method: Method = method.parse().unwrap();
            let path = format!("/api/identity/{path}");
            let answer = asked(method, &path, in_session(role), |call| {
                call.body = Body::new(async move { body.map(Into::into) });
            });
            let (found, _, body) = told(answer.await.unwrap());
            assert_eq!(found, status, "{path} {text}");
            assert!(body.contains(text), "{path} {text} {body}");
        }
    }

    /// What the TypeScript answers with the error of a server, and what is allowed asks the database.
    #[tokio::test]
    async fn a_command_that_is_allowed_asks_the_database() {
        let granted =
            r#"{"membershipId":"mbr_1","userId":"usr_2","accountId":"acc_1","roleKey":"viewer"}"#;
        let invited = r#"{"invitationId":"ivt_1","accountId":"acc_1","roleKey":"viewer","expiresAt":"2027-12-28T00:00:00Z"}"#;
        for (method, path, role, body) in [
            ("PUT", "users/usr_1", "owner", "{}"),
            ("PUT", "users/usr_2", PLATFORM_ADMIN, "{}"),
            ("PUT", "accounts/acc_1", "owner", "{}"),
            (
                "POST",
                "accounts/acc_2/shipping-addresses/adr_1/default",
                PLATFORM_ADMIN,
                "{",
            ),
            (
                "POST",
                "accounts/acc_1/shipping-addresses/adr_1/archive",
                "owner",
                "{",
            ),
            ("PUT", "memberships/mbr_1/role", "owner", "{"),
            ("POST", "memberships/mbr_1/revoke", "owner", "{"),
            ("POST", "memberships/mbr_1/reinstate", "owner", "{"),
            ("POST", "invitations", "owner", invited),
            ("POST", "invitations/ivt_1/resend", "owner", "{"),
            ("POST", "invitations/ivt_1/cancel", "owner", "{"),
            ("POST", "consents/cns_1/withdraw", "viewer", "{"),
            ("POST", "accounts", PLATFORM_ADMIN, "{"),
            (
                "POST",
                "accounts",
                PLATFORM_ADMIN,
                r#"{"accountId":"acc_2"}"#,
            ),
            ("POST", "accounts/acc_1/suspend", "owner", ""),
            ("POST", "accounts/acc_2/reactivate", PLATFORM_ADMIN, "{}"),
            ("POST", "accounts/acc_2/close", PLATFORM_ADMIN, ENFORCED),
            ("POST", "accounts/acc_2/badges", PLATFORM_ADMIN, "{"),
            (
                "POST",
                "accounts/acc_2/badges",
                PLATFORM_ADMIN,
                r#"{"badgeKey":"trusted-seller"}"#,
            ),
            (
                "DELETE",
                "accounts/acc_2/badges/trusted-seller",
                PLATFORM_ADMIN,
                "",
            ),
            (
                "POST",
                "users/usr_2/contact-methods",
                PLATFORM_ADMIN,
                r#"{"contactMethodId":"ctm_1"}"#,
            ),
            (
                "POST",
                "users/usr_2/contact-methods",
                PLATFORM_ADMIN,
                r#"{"contactMethodType":"phone","value":"1"}"#,
            ),
            (
                "POST",
                "users/usr_2/contact-methods/ctm_1/verify",
                PLATFORM_ADMIN,
                "",
            ),
            (
                "POST",
                "users/usr_2/contact-methods/usr_2-primary-email/verify",
                PLATFORM_ADMIN,
                "",
            ),
            (
                "POST",
                "users/usr_1/auth-methods",
                "owner",
                r#"{"authMethod":"passkey"}"#,
            ),
            ("DELETE", "users/usr_1/auth-methods/passkey", "owner", ""),
            ("POST", "users/usr_2/suspend", PLATFORM_ADMIN, ""),
            ("POST", "users/usr_2/reactivate", PLATFORM_ADMIN, ""),
            ("POST", "memberships", "owner", granted),
            ("POST", "invitations/ivt_1/decline", "owner", ""),
            ("POST", "api-keys", "owner", r#"{"userId":"usr_1"}"#),
            ("POST", "api-keys", PLATFORM_ADMIN, r#"{"userId":"usr_2"}"#),
            ("POST", "api-keys/key_1/rotate", "owner", "{"),
            ("POST", "api-keys/key_1/revoke", "owner", "{"),
        ] {
            let method: Method = method.parse().unwrap();
            let path = format!("/api/identity/{path}");
            let answer = asked(method, &path, in_session(role), |call| {
                call.body = Body::new(async move { Ok(body.into()) });
            });
            let told = answer.await;
            assert_ne!(told, Err(unhandled()), "{path}");
            assert!(told.is_err(), "{path} {body}");
        }
    }
    #[tokio::test]
    async fn what_came_of_a_change_is_told_only_to_who_can_name_it() {
        let look = async |query: &str, key: &str| {
            let uri = format!("{ATTEMPTS}?{query}");
            let answer = asked(Method::GET, &uri, None, |call| {
                with_key(call, key);
            });
            told(answer.await.unwrap())
        };
        let whole = "action=update-user&target=usr_1";
        let unknown = r#"{"outcome":"indeterminate","code":"INDETERMINATE"}"#;
        assert_eq!(look(whole, KEY).await, (200, true, unknown.into()));
        // Who may not do it is told of nothing, before anything is asked of the database.
        let nothing = r#"{"outcome":"not-recorded","code":"not-recorded"}"#;
        for invitation in [
            "action=create-invitation&target=",
            "action=resend-invitation&target=ivt_1",
        ] {
            assert_eq!(look(invitation, KEY).await, (200, true, nothing.into()));
        }
        for (query, key) in [
            (whole, ""),
            (whole, "usr_1"),
            ("", KEY),
            ("action=update-user", KEY),
            ("action=update-user&target=", KEY),
            ("action=update-user&target=acc_1", KEY),
            ("action=toString&target=usr_1", KEY),
            ("action=update-user&target=usr_1&target=usr_1", KEY),
            ("action=update-user&target=usr_1&more", KEY),
            ("action=update-profile&target=usr_1", KEY),
            ("action=default&target=", KEY),
            ("action=archive&target=acc_1", KEY),
            ("action=create-invitation&target=ivt_1", KEY),
            ("action=cancel-invitation", KEY),
            ("action=withdraw", KEY),
            ("action=withdraw&target=usr_1", KEY),
            ("action=create-api-key&target=key_1", KEY),
            ("action=rotate-api-key", KEY),
            ("action=revoke-api-key&target=usr_1", KEY),
        ] {
            let told = look(query, key).await;
            assert_eq!(told, (200, true, nothing.into()), "{query}");
        }
        // Whether it was theirs to do depends on whose it was.
        for asked in [
            "action=withdraw&target=cns_1",
            "action=create-api-key",
            "action=create-api-key&target=",
            "action=rotate-api-key&target=key_1",
            "action=revoke-api-key&target=key_1",
        ] {
            assert_eq!(
                look(asked, KEY).await,
                (200, true, unknown.into()),
                "{asked}"
            );
        }
    }

    async fn posted(
        path: &str,
        key: &str,
        body: Result<&'static str, Unread>,
    ) -> (u16, bool, String) {
        let answer = asked(Method::POST, path, in_session("viewer"), |call| {
            with_key(call, key);
            call.body = Body::new(async move { body.map(Into::into) });
        });
        told(answer.await.unwrap())
    }

    #[tokio::test]
    async fn a_consent_is_taken_back_with_a_key_and_whatever_the_body_is() {
        const UNREAD: Result<&str, Unread> = Err(Unread::TooLarge);
        for (id, key, status, is_uncached, text) in [
            (
                "cns_1",
                "usr_1",
                400,
                false,
                r#"{"outcome":"not-recorded","code":"interruption-safe-client-required"}"#,
            ),
            (
                "usr_1",
                KEY,
                400,
                true,
                r#"{"outcome":"not-recorded","code":"validation-failed"}"#,
            ),
            (
                "cns_1",
                KEY,
                503,
                true,
                r#"{"outcome":"indeterminate","code":"INDETERMINATE"}"#,
            ),
        ] {
            let path = format!("{CONSENTS}/{id}/withdraw");
            let told = posted(&path, key, UNREAD).await;
            assert_eq!(told, (status, is_uncached, text.into()), "{id} {key}");
        }
    }

    #[tokio::test]
    async fn a_key_of_a_program_is_asked_for_in_the_order_the_typescript_looks() {
        const UNREAD: Result<&str, Unread> = Err(Unread::TooLarge);
        const GOOD: &str = r#"{"userId":"usr_1","name":"x"}"#;
        for (path, key, body, status, text) in [
            ("", "", UNREAD, 413, "payload_too_large"),
            ("", "usr_1", Ok("[]"), 400, "interruption-safe"),
            ("", KEY, Ok("[]"), 400, "validation-failed"),
            ("", KEY, Ok(GOOD), 503, "INDETERMINATE"),
            ("/usr_1/rotate", "", UNREAD, 400, "apiKeyId must"),
            ("/key_1/rotate", "", UNREAD, 400, "interruption-safe"),
            ("/key_1/rotate", KEY, UNREAD, 503, "INDETERMINATE"),
            ("/usr_1/revoke", KEY, UNREAD, 400, "apiKeyId must"),
            ("/key_1/revoke", KEY, UNREAD, 503, "INDETERMINATE"),
        ] {
            let (found, _, told) = posted(&format!("{KEYS}{path}"), key, body).await;
            assert_eq!(found, status, "{path} {text}");
            assert!(told.contains(text), "{path} {text}");
        }
    }

    #[tokio::test]
    async fn a_report_is_looked_at_before_the_database_is() {
        const GOOD: &str = r#"{"attemptId":"0f8fad5b-d9cb-4a3b-8c1d-7a9f2f6b1c2d","reason":"other","details":null}"#;
        let invalid = r#"{"error":{"code":"invalid_profile_report"}}"#;
        for (id, body, status, text) in [
            ("acc_2", Ok("{"), 400, invalid),
            ("acc_2", Ok("{}"), 400, invalid),
            ("usr_2", Ok(GOOD), 400, invalid),
            (
                "acc_2",
                Ok(GOOD),
                503,
                r#"{"error":{"code":"profile_report_unavailable"}}"#,
            ),
        ] {
            let path = format!("{ACCOUNTS}/{id}/profile-reports");
            let told = posted(&path, "", body).await;
            assert_eq!(told, (status, true, text.into()), "{id}");
        }
    }
}
