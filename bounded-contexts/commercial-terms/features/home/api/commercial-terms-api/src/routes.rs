//! The routes themselves: who may call each, and the read or the change behind it. `api.ts` and the route files it
//! mounts.

use crate::{NAME, agreements, fee_changes, fees, home, preview, schedules, terms, terms::Kind};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection,
    Refusals, Rule, Subscription, Waits,
};
use chase_sets_commercial_terms_public_fee_windows::Policy;
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::{Maker, body};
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
const PREVIEW: &str = "/api/commercial-terms/resolutions/preview";
const PUBLISHED: &str = "/api/public/commercial-terms/marketplace-sales-fee-schedule";

const VIEW: &str = "commercial-terms.view";
const MANAGE: &str = "commercial-terms.manage";
const MANAGE_AGREEMENTS: &str = "commercial-terms.agreements.manage";

const fn read(path: &'static str, waits: Waits) -> Rule {
    rule(Method::GET, path, VIEW, waits)
}

/// A change looks at what is stored itself, so it waits for nothing.
const fn change(method: Method, path: &'static str, permission: &'static str) -> Rule {
    rule(method, path, permission, Waits::None)
}

const fn rule(method: Method, path: &'static str, permission: &'static str, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission(permission),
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
            change(Method::POST, SCHEDULES, MANAGE),
            change(Method::PUT, SCHEDULE, MANAGE),
            change(Method::POST, AGREEMENTS, MANAGE_AGREEMENTS),
            change(Method::PUT, AGREEMENT, MANAGE_AGREEMENTS),
            change(Method::POST, CHECKOUT_FEE, MANAGE),
            change(Method::PUT, CHECKOUT_DOCUMENT, MANAGE),
            change(Method::POST, AUTHENTICITY_FEE, MANAGE),
            change(Method::PUT, AUTHENTICITY_DOCUMENT, MANAGE),
            change(Method::POST, PREVIEW, VIEW),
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
        self.answer_acting(rule, call, None)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move {
            if rule.method == Method::GET {
                self.read(rule, call).await
            } else {
                self.change(rule, call, acting).await
            }
        })
    }
}

impl Routes {
    async fn read(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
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

    async fn change(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        let body = match body::read(call.body).await? {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let maker = Maker::new(&caller, call.trace, call.commits);
        let (db, body, maker) = (&self.db, &body, &maker);
        let id = call.params.get("id");
        let of = (rule.method == Method::PUT).then_some(id);
        let made = match rule.path {
            SCHEDULES => terms::create(db, Kind::Schedule, body, &caller, maker).await,
            SCHEDULE => terms::revise(db, Kind::Schedule, id, body, maker).await,
            AGREEMENTS => terms::create(db, Kind::Agreement, body, &caller, maker).await,
            AGREEMENT => terms::revise(db, Kind::Agreement, id, body, maker).await,
            CHECKOUT_FEE | CHECKOUT_DOCUMENT => {
                fee_changes::change(db, Policy::Checkout, of, body, maker).await
            }
            AUTHENTICITY_FEE | AUTHENTICITY_DOCUMENT => {
                fee_changes::change(db, Policy::Authenticity, of, body, maker).await
            }
            PREVIEW => {
                let acting = acting.ok_or_else(|| Failed("a caller acts in no role".into()))?;
                preview::answer(db, body, &caller, &acting).await
            }
            _ => return Err(unhandled()),
        };
        made.or_else(|stop| stop.answer())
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
        asked(rule, account, query, "").await
    }

    async fn asked(
        rule: &'static Rule,
        account: &str,
        query: &str,
        body: &'static str,
    ) -> Result<Answer, Failed> {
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
            permissions: vec![VIEW, MANAGE, MANAGE_AGREEMENTS],
        };
        let call = Call {
            caller: (rule.access != Access::Open).then_some(caller),
            params: rule.params(&rule.path.replace("{id}", "doc_1")),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        let acting = Acting {
            membership_id: "mbr_1".into(),
            role_key: "platform-admin".into(),
            session_id: Some("ses_1".into()),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        };
        let answers = (CONTEXT.answers)(&hosted);
        answers.answer_acting(rule, call, Some(acting)).await
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        let body = r#"{
            "label": "Fees", "accountType": "business", "accountId": "acc_1", "amount": "1",
            "marketplaceSalesFeePercentageBps": 1, "marketplaceSalesFeeFixedAmount": "0",
            "shippingAllowancePercentageBps": 1, "enabledJurisdictions": ["US"],
            "base": { "percentageBps": 1, "fixedAmount": "0" }, "methodAdjustments": [],
            "optInThresholdAmount": "1", "bands": [{
                "minOrderValueAmount": "0", "category": "any", "flatAmount": "1",
                "percentageBps": 1, "capAmount": "1"
            }],
            "status": "active", "effectiveFrom": "2026-01-01"
        }"#;
        for rule in CONTEXT.mount.rules {
            let told = asked(rule, "acc_1", "", body).await;
            assert!(told.is_err(), "{} {} {told:?}", rule.method, rule.path);
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn a_change_is_read_before_the_database_is_asked() {
        for rule in CONTEXT.mount.rules {
            if rule.method == Method::GET {
                continue;
            }
            let told = asked(rule, "acc_1", "", "{").await;
            assert_eq!(told, Err(Failed("a body that is not JSON".into())));
            let told = asked(rule, "acc_1", "", "null").await.unwrap();
            assert_eq!(told.status, StatusCode::BAD_REQUEST);
            assert_eq!(told.body["error"]["code"], "validation_failed");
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
