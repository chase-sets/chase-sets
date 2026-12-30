//! The routes themselves: who may call each, and the read behind it.
//! `session-routes.ts`, `passkey-routes.ts`, `password-routes.ts` and `social-login-routes.ts` in
//! `support/api-support`.

use crate::{
    FORBIDDEN, NAME, SIGNED_OUT, passkeys, passwords,
    providers::{self, Providers},
    sessions,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection,
    Refusals, Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use http::{HeaderValue, Method, StatusCode, header};
use serde_json::{Value, json};
use std::sync::Arc;

const SESSIONS: &str = "/api/auth/sessions";
const SESSION: &str = "/api/auth/sessions/{id}";
const PASSKEYS: &str = "/api/auth/passkeys";
const PASSWORD: &str = "/api/auth/password";
pub const PROVIDERS: &str = "/api/auth/social/providers";

/// What the sign-ins need. It is looked at behind the wait, and refused without a code, so no rule
/// names it.
pub const NEEDED: &str = "security.manage";

const fn read(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::SignedIn,
        refusals: Refusals {
            signed_out: Some(SIGNED_OUT),
            forbidden: None,
        },
        waits,
    }
}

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
            read(PASSKEYS, Waits::On(&["auth-identity-user-projection"])),
            read(PASSWORD, Waits::All),
            Rule {
                method: Method::GET,
                path: PROVIDERS,
                access: Access::Open,
                refusals: Refusals {
                    signed_out: None,
                    forbidden: None,
                },
                waits: Waits::All,
            },
        ],
        relayed: &[],
        projections: PROJECTIONS,
    },
    reads: &[],
    settings: providers::SETTINGS,
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    providers: Providers,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            providers: Providers::of(hosted),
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
        if rule.path == PROVIDERS {
            return Ok(self.providers.told());
        }
        let caller = call.signed_in()?;
        let acting = acting.ok_or_else(|| Failed("a caller acts in no role".into()))?;
        let (db, user) = (&self.db, &caller.user_id);
        let is_own = acting.session_id.is_some();
        match rule.path {
            PASSKEYS if !is_own => return Ok(not_theirs(passkeys::OWN_SESSION)),
            PASSKEYS => return Ok(theirs(passkeys::listed(db, &self.providers, user).await?)),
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
            _ => Err(unhandled()),
        }
    }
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
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query};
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
        let databases = HashMap::from([(NAME, pool.clone())]);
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
            headers: HeaderMap::new(),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted)
            .answer_acting(rule, call, acting)
            .await
    }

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
            // Which providers there are is no secret and in no table.
            assert_eq!(told.is_ok(), rule.path == PROVIDERS, "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn a_caller_without_the_permission_is_refused_before_anything_is_read() {
        for path in [SESSIONS, SESSION] {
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
