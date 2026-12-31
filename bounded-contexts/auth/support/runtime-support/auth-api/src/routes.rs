//! The routes themselves: who may call each, and what is behind it.
//! `session-routes.ts`, `passkey-routes.ts`, `password-routes.ts` and `social-login-routes.ts` in
//! `support/api-support`.

use crate::{
    FORBIDDEN, NAME, SIGNED_OUT,
    changes::{self, Changes, Command, Ended, Refused},
    current, passkeys, passwords,
    providers::{self, Providers},
    sessions,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Body, Call, Context, Failed, Hosted, Mount,
    Projection, Refusals, Rule, Subscription, Waits, coerce,
};
use chase_sets_auth_request_actor::{Actors, Credentials};
use chase_sets_event_store::Pool;
use http::{HeaderValue, Method, StatusCode, header};
use serde_json::{Value, json};
use std::sync::Arc;

pub const CURRENT: &str = "/api/auth/session";
pub const CURRENT_STAFF: &str = "/api/auth/admin/session";
const SESSIONS: &str = "/api/auth/sessions";
const SESSION: &str = "/api/auth/sessions/{id}";
const REVOKE: &str = "/api/auth/sessions/{id}/revoke";
const SWITCH: &str = "/api/auth/sessions/{id}/switch-account";
pub const SIGN_OUT: &str = "/api/auth/sign-out";
const PASSKEYS: &str = "/api/auth/passkeys";
const PASSWORD: &str = "/api/auth/password";
pub const PROVIDERS: &str = "/api/auth/social/providers";

/// Where Auth looks for the grants of agents.
const IDENTITY: &str = "identity";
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

/// For whoever holds the token of a sign-in, even somebody it does not let in any more. The handler refuses.
const fn known_or_not(path: &'static str) -> Rule {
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
            known_or_not(SIGN_OUT),
            read(PASSKEYS, Waits::On(&["auth-identity-user-projection"])),
            read(PASSWORD, Waits::All),
            open(CURRENT, WHO),
            open(CURRENT_STAFF, WHO),
            open(PROVIDERS, Waits::All),
        ],
        relayed: &[],
        projections: PROJECTIONS,
    },
    reads: &[IDENTITY, changes::MARKETPLACE],
    settings: providers::SETTINGS,
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    identity: Pool,
    actors: Actors,
    marketplace: Pool,
    providers: Providers,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            identity: hosted.database(IDENTITY),
            actors: Actors::new(hosted.database(NAME), hosted.database(IDENTITY)),
            marketplace: hosted.database(changes::MARKETPLACE),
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
        match rule.path {
            PROVIDERS => return Ok(self.providers.told()),
            CURRENT => return current::anybody(&self.actors, &call.headers).await,
            CURRENT_STAFF => {
                let told = current::staff(&self.actors, &call.headers).await;
                return told.map(unkept);
            }
            SIGN_OUT => return self.sign_out(call, acting).await,
            _ => {}
        }
        let caller = call.signed_in()?;
        let acting = acting.ok_or_else(|| Failed("a caller acts in no role".into()))?;
        let (db, user) = (&self.db, &caller.user_id);
        let is_own = acting.session_id.is_some();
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
            (id, context(&call)?)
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

    /// The body is read after whose sign-in it is.
    async fn change(
        &self,
        path: &str,
        (id, of): (&str, &str),
        mut call: Call,
    ) -> Result<Answer, Ended> {
        let body = std::mem::replace(&mut call.body, Body::empty());
        let changes = self.changes(&call, context(&call)?);
        if path == REVOKE {
            return changes.carry_out(id, Command::Revoke).await;
        }
        let body = match body.read().await {
            Ok(body) => coerce::parse(&body).filter(|body| !body.is_null()),
            Err(unread) => return Ok(unread),
        };
        let body = body.ok_or_else(|| Failed("a body that says nothing".into()))?;
        let account = &body["accountId"];
        // The list a sign-in began with may name an account they have left since.
        if let Some(asked) = account.as_str().filter(|asked| !asked.is_empty()) {
            let is_member = self.actors.is_member(of, asked).await;
            if !is_member.map_err(|why| Failed(why.to_string()))? {
                return Err(Ended::Refused(Refused::AccountUnavailable));
            }
        }
        changes.carry_out(id, Command::Switch(account)).await
    }

    fn changes<'a>(
        &'a self,
        call: &'a Call,
        context: chase_sets_event_store::Context,
    ) -> Changes<'a> {
        Changes {
            db: &self.db,
            marketplace: &self.marketplace,
            context,
            commits: &call.commits,
        }
    }
}

fn context(call: &Call) -> Result<chase_sets_event_store::Context, Failed> {
    Ok(changes::context(call.signed_in()?, call.trace.clone()))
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
    use chase_sets_api_mounts::{Caller, Commits, Limits, Query};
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
        let databases = [NAME, IDENTITY, changes::MARKETPLACE].map(|name| (name, pool.clone()));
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

    fn owner() -> Option<Acting> {
        Some(Acting {
            membership_id: "mbr_1".into(),
            role_key: "owner".into(),
            session_id: Some("ses_1".into()),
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
