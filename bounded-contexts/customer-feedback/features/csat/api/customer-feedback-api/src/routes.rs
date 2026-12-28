//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files it
//! mounts.

use crate::{NAME, attention, dashboard};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use http::Method;
use std::sync::Arc;

const DASHBOARD: &str = "/api/customer-feedback";
const ATTENTION: &str = "/api/customer-feedback/attention";

/// No read names what it waits for, so each waits for everything the context projects.
const fn read(path: &'static str, access: Access, refusals: Refusals) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals,
        waits: Waits::All,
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

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(
                DASHBOARD,
                Access::Permission("platform-feedback.view"),
                Refusals {
                    signed_out: None,
                    forbidden: Some("You do not have access to platform feedback."),
                },
            ),
            read(
                ATTENTION,
                Access::AnyOf(&[
                    "support.platform.view",
                    "support.platform.manage",
                    "support.notify",
                    "customer-feedback.privacy.export-sensitive-feedback",
                ]),
                Refusals {
                    signed_out: Some("Authentication required."),
                    forbidden: Some("Forbidden."),
                },
            ),
        ],
        relayed: &[],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: &[
            projection(
                "customer-feedback-csat-invitation-projection",
                &[from(
                    NAME,
                    "customer-feedback-csat-invitation-projection:customer-feedback:v1",
                )],
            ),
            projection(
                "customer-feedback-csat-analytics-projection",
                &[from(
                    NAME,
                    "customer-feedback-csat-analytics-projection:customer-feedback:v1",
                )],
            ),
            projection("customer-feedback-csat-outcome-fact-projection", OUTCOMES),
            projection(
                "customer-feedback-feedback-case-projection",
                &[from(
                    NAME,
                    "customer-feedback-feedback-case-projection:customer-feedback:v1",
                )],
            ),
            projection(
                "customer-feedback-case-attention-projection",
                &[from(
                    NAME,
                    "customer-feedback-case-attention-projection:customer-feedback:v1",
                )],
            ),
            projection(
                "platform-policy-document-projection",
                &[from(
                    NAME,
                    "platform-policy-document-projection:customer-feedback:v1",
                )],
            ),
            projection(
                "customer-feedback-feedback-case-opening",
                &[from(
                    NAME,
                    "customer-feedback-feedback-case-opening:customer-feedback:v1",
                )],
            ),
            projection(
                "customer-feedback-notification-delivery-recording",
                &[from(
                    "notifications",
                    "customer-feedback-notification-delivery-recording:notifications:v1",
                )],
            ),
        ],
    },
    reads: &[],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

/// What an invitation can be about, from every context whose work ends in one.
const OUTCOMES: &[Subscription] = &[
    from(
        "auth",
        "customer-feedback-csat-outcome-fact-projection:auth:v1",
    ),
    from(
        "identity",
        "customer-feedback-csat-outcome-fact-projection:identity:v1",
    ),
    from(
        "discovery",
        "customer-feedback-csat-outcome-fact-projection:discovery:v1",
    ),
    from(
        "fulfillment",
        "customer-feedback-csat-outcome-fact-projection:fulfillment:v1",
    ),
    from(
        "payments",
        "customer-feedback-csat-outcome-fact-projection:payments:v1",
    ),
    from(
        "settlement",
        "customer-feedback-csat-outcome-fact-projection:settlement:v1",
    ),
    from(
        "platform-operations",
        "customer-feedback-csat-outcome-fact-projection:platform-operations:v1",
    ),
    from(
        "marketplace",
        "customer-feedback-csat-outcome-fact-projection:marketplace:v1",
    ),
    from(
        "inventory",
        "customer-feedback-csat-outcome-fact-projection:inventory:v1",
    ),
];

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
        match rule.path {
            DASHBOARD => dashboard::read(db, query).await,
            ATTENTION => attention::read(db, query).await,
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
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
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
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        let call = Call {
            caller: Some(caller),
            params: rule.params(rule.path),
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
            let told = answered(rule, "").await;
            assert!(told.is_err(), "{}", rule.path);
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        for rule in CONTEXT.mount.rules {
            let refused = answered(rule, "limit=ten").await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", rule.path);
            assert_eq!(
                refused.body["error"]["code"], "invalid_query",
                "{}",
                rule.path
            );
        }
    }
}
