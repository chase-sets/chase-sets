//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files it
//! mounts.

use crate::{
    FORBIDDEN, NAME, SIGNED_OUT, accounts, addresses, api_keys, cohort, consents, display, hub,
    invitations, memberships, preferences, users,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection,
    Refusals, Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use http::Method;
use std::sync::Arc;

const DISPLAY: &str = "/api/identity/current-actor-display";
const PREFERENCES: &str = "/api/identity/preferences";
const CONSENTS: &str = "/api/identity/consents";
const ACCOUNTS: &str = "/api/identity/accounts";
const ACCOUNT: &str = "/api/identity/accounts/{id}";
const ADDRESSES: &str = "/api/identity/accounts/{accountId}/shipping-addresses";
const USERS: &str = "/api/identity/users";
const USER: &str = "/api/identity/users/{id}";
const MEMBERSHIPS: &str = "/api/identity/memberships";
const MEMBERSHIP: &str = "/api/identity/memberships/{id}";
const INVITATIONS: &str = "/api/identity/invitations";
const INVITATION: &str = "/api/identity/invitations/{id}";
const KEYS: &str = "/api/identity/api-keys";
const KEY: &str = "/api/identity/api-keys/{id}";
const HUB: &str = "/api/identity/access-hub";
const HUB_ACCOUNT: &str = "/api/identity/access-hub/accounts/{accountId}";
const HUB_USER: &str = "/api/identity/access-hub/users/{userId}/account";
const COHORT: &str = "/api/public/identity/founders-cohort";

const fn read(path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals: Refusals {
            signed_out: Some(SIGNED_OUT),
            forbidden: Some(FORBIDDEN),
        },
        waits,
    }
}

const VIEW: Access = Access::Permission("accounts.view");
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
    reads: &[],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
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
        let (db, query) = (&self.db, &call.query);
        let caller = call.signed_in()?;
        let acting = acting.ok_or_else(|| Failed("a caller acts in no role".into()))?;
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
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, PLATFORM_ADMIN, Query};
    use http::{HeaderMap, StatusCode};
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(path: &str, acting: Option<Acting>) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let databases = HashMap::from([(NAME, pool.clone())]);
        let hosted = Hosted::new(databases, HashMap::new(), Arc::new(Limits::new(pool)));
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec!["accounts.view"],
        };
        let mut rules = CONTEXT.mount.rules.iter();
        let is_of = |rule: &&Rule| {
            let (wanted, given) = (rule.path.split('/'), path.split('/'));
            wanted.clone().count() == given.clone().count()
                && wanted
                    .zip(given)
                    .all(|(wanted, given)| wanted.starts_with('{') || wanted == given)
        };
        let rule = rules.find(is_of).unwrap();
        let call = Call {
            caller: Some(caller),
            params: rule.params(path),
            query: Query::parse(None),
            headers: HeaderMap::new(),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        };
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
}
