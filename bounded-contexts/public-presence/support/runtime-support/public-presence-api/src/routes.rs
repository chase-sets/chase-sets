//! The routes themselves: who may call each, and the read behind it. `api.ts`.

use crate::{
    NAME,
    addresses::{self, Addresses},
    campaign, promo, standing,
    waitlist::{self, Count},
    waves,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use http::{Method, StatusCode};
use std::sync::Arc;

const COUNT: &str = "/api/public-presence/waitlist/count";
const STANDING: &str = "/api/public-presence/waitlist/{signupId}/referral-summary";
const PROMO_BAR: &str = "/api/public-presence/promo-bar-messages";
const WAITLIST: &str = "/api/public-presence/admin/waitlist";
const METRICS: &str = "/api/public-presence/admin/waitlist/metrics";
const CAMPAIGN: &str = "/api/public-presence/admin/waitlist/campaign-analytics";
const MESSAGES: &str = "/api/public-presence/admin/promo-bar-messages";

pub const TOO_MANY: &str = "Too many waitlist requests. Try again in a few minutes.";

/// These name nothing they wait for, so each waits for everything the context projects.
const fn of_visitors(path: &'static str) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Open,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::All,
    }
}

const fn of_staff(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Permission("public-presence.view"),
        refusals: Refusals {
            signed_out: Some("Sign in to review waitlist signups."),
            forbidden: Some("You do not have access to waitlist signups."),
        },
        waits,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            of_visitors(COUNT),
            of_visitors(STANDING),
            of_visitors(PROMO_BAR),
            of_staff(
                WAITLIST,
                Waits::On(&["public-presence-waitlist-projection"]),
            ),
            of_staff(METRICS, Waits::All),
            of_staff(CAMPAIGN, Waits::All),
            of_staff(MESSAGES, Waits::All),
        ],
        relayed: &[],
        projections: PROJECTIONS,
    },
    reads: &[],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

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
        "platform-policy-document-projection",
        &[from(
            NAME,
            "platform-policy-document-projection:public-presence:v1",
        )],
    ),
    projection(
        "public-presence-waitlist-projection",
        &[from(
            NAME,
            "public-presence-waitlist-projection:public-presence:v1",
        )],
    ),
    projection(
        "public-presence-waitlist-transactional-email-projection",
        &[
            from(
                NAME,
                "public-presence-waitlist-transactional-email-projection:public-presence:v1",
            ),
            from(
                "identity",
                "public-presence-waitlist-transactional-email-projection:identity:v1",
            ),
        ],
    ),
];

struct Routes {
    db: Pool,
    count: Count,
    addresses: Addresses,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            count: Count::default(),
            addresses: Addresses::default(),
        }
    }
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move { self.handle(rule, call).await })
    }
}

impl Routes {
    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let db = &self.db;
        match rule.path {
            COUNT => self.count.read(db).await,
            STANDING => {
                if self.addresses.is_over(&addresses::of(&call)) {
                    return Ok(Answer::error(
                        StatusCode::TOO_MANY_REQUESTS,
                        "rate_limited",
                        TOO_MANY,
                    ));
                }
                standing::read(db, call.params.get("signupId")).await
            }
            PROMO_BAR => promo::shown(db).await,
            WAITLIST => waitlist::list(db, &call.query).await,
            METRICS => match waves::in_force(db).await? {
                Ok(waves) => waitlist::metrics(db, &waves).await,
                Err(refusal) => Ok(refusal),
            },
            CAMPAIGN => campaign::read(db).await,
            MESSAGES => promo::all(db).await,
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
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query};
    use http::{HeaderMap, HeaderValue};
    use std::{collections::HashMap, time::Duration};

    /// Handlers over a database that never answers.
    fn handlers() -> Arc<dyn Answers> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let hosted = Hosted::new(
            HashMap::from([(NAME, pool.clone())]),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        (CONTEXT.answers)(&hosted)
    }

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    fn call(rule: &Rule, path: &str, query: &str) -> Call {
        Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: Vec::new(),
            }),
            params: rule.params(path),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        }
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let path = rule.path.replace("{signupId}", "wls_1");
            let told = handlers().answer(rule, call(rule, &path, "")).await;
            assert!(told.is_err(), "{path}");
            assert_ne!(told, Err(unhandled()), "{path}");
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        for query in ["limit=ten", "offset=1.5"] {
            let rule = rule(WAITLIST);
            let refused = handlers().answer(rule, call(rule, WAITLIST, query)).await;
            let refused = refused.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{query}");
            assert_eq!(refused.body["error"]["code"], "invalid_query", "{query}");
        }
        let rule = rule(STANDING);
        for id in ["wls_", "wls_A", "wls_1%20", "1", "xwls_1", "wls_1%0A"] {
            let path = STANDING.replace("{signupId}", id);
            let refused = handlers().answer(rule, call(rule, &path, "")).await;
            let refused = refused.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{id}");
            assert_eq!(refused.body["error"]["code"], "validation_failed", "{id}");
        }
    }

    /// Asking for an id that cannot be one counts too.
    #[tokio::test]
    async fn an_address_asks_sixty_times_and_no_more() {
        let (handlers, rule) = (handlers(), rule(STANDING));
        let ask = async |address: &'static str| {
            let mut call = call(rule, &STANDING.replace("{signupId}", "none"), "");
            let address = HeaderValue::from_static(address);
            call.headers.insert("x-forwarded-for", address);
            handlers.clone().answer(rule, call).await.unwrap()
        };
        for _ in 0..60 {
            assert_eq!(ask("192.0.2.1, 10.0.0.1").await.status, 400);
        }
        let refused = ask("192.0.2.1").await;
        assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(refused.body["error"]["code"], "rate_limited");
        assert!(refused.headers.is_empty());
        assert_eq!(ask("192.0.2.2").await.status, 400);
    }
}
