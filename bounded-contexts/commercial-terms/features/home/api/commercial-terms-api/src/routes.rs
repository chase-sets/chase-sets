//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files it
//! mounts.

use crate::{NAME, agreements, fees, home, schedules};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Subscription, Waits,
};
use chase_sets_commercial_terms_public_fee_windows::Policy;
use chase_sets_event_store::Pool;
use http::Method;
use std::sync::Arc;

const HOME: &str = "/api/commercial-terms/home";
const SCHEDULES: &str = "/api/commercial-terms/schedules";
const SCHEDULE: &str = "/api/commercial-terms/schedules/{id}";
const AGREEMENTS: &str = "/api/commercial-terms/agreements";
const ACCOUNTS: &str = "/api/commercial-terms/agreements/account-options";
const AGREEMENT: &str = "/api/commercial-terms/agreements/{id}";
const CHECKOUT_FEE: &str = "/api/commercial-terms/checkout-processing-fee";
const CHECKOUT_DOCUMENT: &str = "/api/commercial-terms/checkout-processing-fee/{id}";
const AUTHENTICITY_FEE: &str = "/api/commercial-terms/authenticity-fee";
const AUTHENTICITY_DOCUMENT: &str = "/api/commercial-terms/authenticity-fee/{id}";
const PUBLISHED: &str = "/api/public/commercial-terms/marketplace-sales-fee-schedule";

const fn read(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Permission("commercial-terms.view"),
        refusals: Refusals {
            signed_out: Some("Authentication required."),
            forbidden: Some("Forbidden."),
        },
        waits,
    }
}

const DOCUMENTS: Waits = Waits::On(&["platform-policy-document-projection"]);
/// The path of the accounts to choose from is also one that `/agreements/:id` stands for, and a read
/// waits for what every route of `context.json` names that takes its path.
const ACCOUNTS_AND_DOCUMENTS: Waits = Waits::On(&[
    "commercial-terms-account-projection",
    "platform-policy-document-projection",
]);

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(HOME, DOCUMENTS),
            read(SCHEDULES, Waits::All),
            read(SCHEDULE, DOCUMENTS),
            read(AGREEMENTS, Waits::All),
            read(ACCOUNTS, ACCOUNTS_AND_DOCUMENTS),
            read(AGREEMENT, DOCUMENTS),
            read(CHECKOUT_FEE, Waits::All),
            read(CHECKOUT_DOCUMENT, Waits::All),
            read(AUTHENTICITY_FEE, Waits::All),
            read(AUTHENTICITY_DOCUMENT, Waits::All),
            Rule {
                method: Method::GET,
                path: PUBLISHED,
                access: Access::Open,
                refusals: Refusals {
                    signed_out: None,
                    forbidden: None,
                },
                waits: Waits::All,
            },
        ],
        relayed: &[],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: &[
            Projection {
                context: NAME,
                name: "platform-policy-document-projection",
                subscriptions: &[Subscription {
                    source: NAME,
                    checkpoint: "platform-policy-document-projection:commercial-terms:v1",
                }],
            },
            Projection {
                context: NAME,
                name: "commercial-terms-account-projection",
                subscriptions: &[Subscription {
                    source: "identity",
                    checkpoint: "commercial-terms-account-projection:identity:v1",
                }],
            },
            Projection {
                context: NAME,
                name: "commercial-terms-founders-window-reaction",
                subscriptions: &[Subscription {
                    source: "identity",
                    checkpoint: "commercial-terms-founders-window-reaction:identity:v1",
                }],
            },
        ],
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
        Box::pin(async move { self.handle(rule, call).await })
    }
}

impl Routes {
    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let (db, query) = (&self.db, &call.query);
        let id = call.params.get("id");
        match rule.path {
            HOME => home::read(db, query).await,
            SCHEDULES => schedules::list(db, query).await,
            SCHEDULE => schedules::detail(db, id).await,
            AGREEMENTS => agreements::list(db, &call.signed_in()?.account_id, query).await,
            ACCOUNTS => agreements::accounts(db).await,
            AGREEMENT => agreements::detail(db, id).await,
            CHECKOUT_FEE => fees::current(db, Policy::Checkout).await,
            CHECKOUT_DOCUMENT => {
                fees::detail(db, Policy::Checkout, id, fees::CHECKOUT_NOT_FOUND).await
            }
            AUTHENTICITY_FEE => fees::current(db, Policy::Authenticity).await,
            AUTHENTICITY_DOCUMENT => {
                fees::detail(db, Policy::Authenticity, id, fees::AUTHENTICITY_NOT_FOUND).await
            }
            PUBLISHED => fees::published(db).await,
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
    use http::{HeaderMap, StatusCode};
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, account: &str, query: &str) -> Result<Answer, Failed> {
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
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: account.into(),
            permissions: vec!["commercial-terms.view"],
        };
        let call = Call {
            caller: (rule.access != Access::Open).then_some(caller),
            params: rule.params(&rule.path.replace("{id}", "doc_1")),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let told = answered(rule, "acc_1", "").await;
            assert!(told.is_err(), "{}", rule.path);
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        for (path, account, query, code) in [
            (SCHEDULES, "acc_1", "limit=ten", "invalid_query"),
            (SCHEDULES, "acc_1", "offset=1.5", "invalid_query"),
            (AGREEMENTS, "acc_1", "limit=ten", "invalid_query"),
            (AGREEMENTS, "org_1", "limit=ten", "validation_failed"),
        ] {
            let mut rules = CONTEXT.mount.rules.iter();
            let rule = rules.find(|rule| rule.path == path).unwrap();
            let refused = answered(rule, account, query).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {query}");
        }
    }
}
