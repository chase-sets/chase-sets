//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files it
//! mounts.

use crate::{
    FORBIDDEN, NAME, SIGNED_OUT, accounts, addresses, api_keys,
    attempts::{Action, Key},
    changes::{Changes, Outcome},
    closing::MARKETPLACE,
    cohort, consents, display, hub, invitations, memberships, nobody,
    owners::Kind,
    preferences, reports, users,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Call, Caller, Context, Failed, Hosted,
    Mount, Projection, Refusals, Relayed, Rule, Subscription, Waits, coerce,
};
use chase_sets_event_store::{Pool, Trace};
use http::{Method, StatusCode};
use serde_json::json;
use std::sync::Arc;

const DISPLAY: &str = "/api/identity/current-actor-display";
const PREFERENCES: &str = "/api/identity/preferences";
const CONSENTS: &str = "/api/identity/consents";
const WITHDRAW: &str = "/api/identity/consents/{id}/withdraw";
const ACCOUNTS: &str = "/api/identity/accounts";
const ACCOUNT: &str = "/api/identity/accounts/{id}";
const REPORTS: &str = "/api/identity/accounts/{accountId}/profile-reports";
const ADDRESSES: &str = "/api/identity/accounts/{accountId}/shipping-addresses";
const USE: &str =
    "/api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}/default";
const ARCHIVE: &str =
    "/api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}/archive";
const USERS: &str = "/api/identity/users";
const USER: &str = "/api/identity/users/{id}";
const MEMBERSHIPS: &str = "/api/identity/memberships";
const MEMBERSHIP: &str = "/api/identity/memberships/{id}";
const ROLE: &str = "/api/identity/memberships/{id}/role";
const REVOKE: &str = "/api/identity/memberships/{id}/revoke";
const REINSTATE: &str = "/api/identity/memberships/{id}/reinstate";
const INVITATIONS: &str = "/api/identity/invitations";
const INVITATION: &str = "/api/identity/invitations/{id}";
const RESEND: &str = "/api/identity/invitations/{id}/resend";
const CANCEL: &str = "/api/identity/invitations/{id}/cancel";
const KEYS: &str = "/api/identity/api-keys";
const KEY: &str = "/api/identity/api-keys/{id}";
const HUB: &str = "/api/identity/access-hub";
const HUB_ACCOUNT: &str = "/api/identity/access-hub/accounts/{accountId}";
const HUB_USER: &str = "/api/identity/access-hub/users/{userId}/account";
const COHORT: &str = "/api/public/identity/founders-cohort";
const ATTEMPTS: &str = "/api/identity/account-management/attempts";

/// The header that makes a change one that can be asked after.
const KEYED: &str = "idempotency-key";

const fn read(path: &'static str, access: Access, waits: Waits) -> Rule {
    rule(Method::GET, path, access, waits)
}

/// A change that is made here when it has a key.
const fn keyed(method: Method, path: &'static str, access: Access) -> Rule {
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

/// The same change without one.
const fn unkeyed(method: Method, path: &'static str) -> Relayed {
    Relayed {
        method,
        path,
        asked: Some(Asked::NoHeader(KEYED)),
    }
}

/// What came of a change that the TypeScript API makes.
const fn look(action: &'static str) -> Relayed {
    Relayed {
        method: Method::GET,
        path: ATTEMPTS,
        asked: Some(Asked::Query("action", action)),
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
            keyed(Method::PUT, USER, SECURITY),
            keyed(Method::POST, INVITATIONS, INVITE),
            keyed(Method::POST, RESEND, INVITE),
            keyed(Method::POST, CANCEL, INVITE),
            keyed(Method::PUT, ROLE, INVITE),
            keyed(Method::POST, REVOKE, INVITE),
            keyed(Method::POST, REINSTATE, INVITE),
            keyed(Method::PUT, ACCOUNT, MANAGE),
            keyed(Method::POST, USE, MANAGE),
            keyed(Method::POST, ARCHIVE, MANAGE),
            // Both look at their request before they look at who asks.
            keyed(Method::POST, WITHDRAW, Access::Optional),
            rule(Method::POST, REPORTS, Access::Optional, Waits::None),
        ],
        relayed: &[
            unkeyed(Method::PUT, USER),
            unkeyed(Method::POST, INVITATIONS),
            unkeyed(Method::POST, RESEND),
            unkeyed(Method::POST, CANCEL),
            unkeyed(Method::PUT, ROLE),
            unkeyed(Method::POST, REVOKE),
            unkeyed(Method::POST, REINSTATE),
            unkeyed(Method::PUT, ACCOUNT),
            unkeyed(Method::POST, USE),
            unkeyed(Method::POST, ARCHIVE),
            unkeyed(Method::POST, WITHDRAW),
            look("create"),
            look("update"),
            look("create-api-key"),
            look("rotate-api-key"),
            look("revoke-api-key"),
        ],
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
    reads: &[MARKETPLACE],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    marketplace: Pool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            marketplace: hosted.database(MARKETPLACE),
        }
    }
}

impl Answers for Routes {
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
            WITHDRAW => return Ok(self.withdraw(call, acting.as_ref()).await),
            REPORTS => return reports::submit(&self.db, call).await,
            _ => {}
        }
        let acting = acting.ok_or_else(|| Failed("a caller acts in no role".into()))?;
        match (&rule.method, rule.path) {
            (&Method::GET, _) => {}
            (&Method::PUT, USER) => return self.change(Action::UpdateUser, call, &acting).await,
            (_, INVITATIONS) => return self.change(Action::CreateInvitation, call, &acting).await,
            (_, RESEND) => return self.change(Action::ResendInvitation, call, &acting).await,
            (_, CANCEL) => return self.change(Action::CancelInvitation, call, &acting).await,
            (_, ROLE) => return self.change(Action::ChangeRole, call, &acting).await,
            (_, REVOKE) => return self.change(Action::Revoke, call, &acting).await,
            (_, REINSTATE) => return self.change(Action::Reinstate, call, &acting).await,
            (&Method::PUT, ACCOUNT) => {
                return self.change(Action::UpdateProfile, call, &acting).await;
            }
            (_, USE) => return self.change(Action::UseAddress, call, &acting).await,
            (_, ARCHIVE) => return self.change(Action::ArchiveAddress, call, &acting).await,
            _ => return Err(unhandled()),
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

    /// `POST /consents/:id/withdraw` with a key. The id is looked at with the rest of the request.
    async fn withdraw(&self, call: Call, acting: Option<&Acting>) -> Answer {
        let Some(key) = call.header(KEYED).as_deref().and_then(Key::read) else {
            return keyless();
        };
        let Some(caller) = &call.caller else {
            return nobody();
        };
        let changes = self.changes(caller, acting, call.trace);
        let (target, body) = (Some(call.params.get("id")), json!({}));
        let outcome = changes.make(Action::Withdraw, target, &body, &key, &call.commits);
        outcome.await.of_a_change()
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
        Changes::by(&self.db, &self.marketplace, caller, acting, trace)
    }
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
            Ok(Some(params.get("shippingAddressId")))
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

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Commits, Limits, PLATFORM_ADMIN, Query, Unread};
    use http::{HeaderMap, StatusCode};
    use std::{collections::HashMap, time::Duration};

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
        let databases = HashMap::from([NAME, MARKETPLACE].map(|name| (name, pool.clone())));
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
            if rule.method != Method::GET || rule.path == ATTEMPTS {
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
        ] {
            let told = look(query, key).await;
            assert_eq!(told, (200, true, nothing.into()), "{query}");
        }
        // Whether it was theirs to do depends on whose it was.
        let told = look("action=withdraw&target=cns_1", KEY).await;
        assert_eq!(told, (200, true, unknown.into()));
    }

    async fn posted(
        path: &str,
        is_known: bool,
        key: &str,
        body: Result<&'static str, Unread>,
    ) -> (u16, bool, String) {
        let acting = is_known.then(|| in_session("viewer")).flatten();
        let answer = asked(Method::POST, path, acting, |call| {
            call.caller = call.caller.take().filter(|_| is_known);
            with_key(call, key);
            call.body = Body::new(async move { body.map(Into::into) });
        });
        told(answer.await.unwrap())
    }

    const NOBODY: &str = r#"{"error":{"code":"authentication_required"}}"#;

    #[tokio::test]
    async fn a_consent_is_taken_back_with_a_key_before_who_asks_is_looked_at() {
        const UNREAD: Result<&str, Unread> = Err(Unread::TooLarge);
        for (id, is_known, key, status, is_uncached, text) in [
            (
                "cns_1",
                false,
                "usr_1",
                400,
                false,
                r#"{"outcome":"not-recorded","code":"interruption-safe-client-required"}"#,
            ),
            ("cns_1", false, KEY, 401, false, NOBODY),
            ("usr_1", false, KEY, 401, false, NOBODY),
            (
                "usr_1",
                true,
                KEY,
                400,
                true,
                r#"{"outcome":"not-recorded","code":"validation-failed"}"#,
            ),
            (
                "cns_1",
                true,
                KEY,
                503,
                true,
                r#"{"outcome":"indeterminate","code":"INDETERMINATE"}"#,
            ),
        ] {
            let path = format!("{CONSENTS}/{id}/withdraw");
            let told = posted(&path, is_known, key, UNREAD).await;
            assert_eq!(told, (status, is_uncached, text.into()), "{id} {key}");
        }
    }

    #[tokio::test]
    async fn a_report_is_looked_at_before_the_database_is() {
        const GOOD: &str = r#"{"attemptId":"0f8fad5b-d9cb-4a3b-8c1d-7a9f2f6b1c2d","reason":"other","details":null}"#;
        let invalid = r#"{"error":{"code":"invalid_profile_report"}}"#;
        for (id, is_known, body, status, text) in [
            ("acc_2", false, Err(Unread::TooLarge), 401, NOBODY),
            ("acc_2", true, Ok("{"), 400, invalid),
            ("acc_2", true, Ok("{}"), 400, invalid),
            ("usr_2", true, Ok(GOOD), 400, invalid),
            (
                "acc_2",
                true,
                Ok(GOOD),
                503,
                r#"{"error":{"code":"profile_report_unavailable"}}"#,
            ),
        ] {
            let path = format!("{ACCOUNTS}/{id}/profile-reports");
            let told = posted(&path, is_known, "", body).await;
            assert_eq!(told, (status, true, text.into()), "{id}");
        }
    }
}
