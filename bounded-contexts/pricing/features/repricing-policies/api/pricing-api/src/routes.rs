//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files it
//! mounts. The prefix is Marketplace's too, so a path names this context only as a whole.

use crate::{
    CATALOG, MARKETPLACE, NAME, TERMS, activity, attention, authoring, budget, bulk, categories,
    dry_runs, economics::Economics, health, market, market_pages, policies, recommendations,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use http::Method;
use std::sync::Arc;

pub const BULK: &str = "/api/marketplace/account/bulk-reprice";
pub const BULK_JOB: &str = "/api/marketplace/account/bulk-reprice/jobs/{jobId}";
const POLICIES: &str = "/api/marketplace/account/repricing-policies";
const POLICY: &str = "/api/marketplace/account/repricing-policies/{policyId}";
const HALT: &str = "/api/marketplace/account/repricing-policies/halt";
const REQUESTS: &str = "/api/marketplace/account/repricing-policies/configuration-requests";
const ATTENTION: &str = "/api/marketplace/account/repricing-policies/attention-summary";
const ACTIVITY: &str = "/api/marketplace/account/repricing-policies/{policyId}/activity";
const BUDGET: &str = "/api/marketplace/account/repricing-policies/budget";
const CATEGORIES: &str = "/api/marketplace/account/repricing-policies/categories";
const PREREQUISITES: &str = "/api/marketplace/account/repricing-policies/authoring-prerequisites";
const DRY_RUNS: &str = "/api/marketplace/account/repricing-policies/dry-runs";
const DRY_RUN: &str = "/api/marketplace/account/repricing-policies/dry-runs/{dryRunId}";
const TRACES: &str = "/api/marketplace/account/repricing-policies/dry-runs/{dryRunId}/traces";

const HEALTH: &str = "/api/marketplace/account/pricing-health";
const RECOMMENDATIONS: &str = "/api/marketplace/account/recommendations";
const RECOMMENDATION: &str = "/api/marketplace/account/recommendations/{id}";
const RECOMMENDATION_JOB: &str = "/api/marketplace/account/recommendation-jobs/{jobId}";
const SERIES: &str = "/api/marketplace/market-rollups/{catalogItemId}/{productId}/series";
const STATS: &str = "/api/marketplace/market-rollups/{catalogItemId}/{productId}/stats";
const MARKET_PAGES: &str = "/api/marketplace/public/market-pages";
const MARKET_PAGE: &str = "/api/marketplace/public/market-pages/{slug}";

/// `context.json` names this one for the policies and for every address one step below them.
const FOLLOWED: Waits = Waits::On(&["pricing-repricing-policy-projection"]);

const fn rule(path: &'static str, access: Access, refusals: Refusals, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals,
        waits,
    }
}

/// Most refusals have a code alone. Bulk prices refuse for themselves.
const fn read(path: &'static str, access: Access, waits: Waits) -> Rule {
    let refusals = Refusals {
        signed_out: None,
        forbidden: None,
    };
    rule(path, access, refusals, waits)
}

/// A read whose refusals have a message too.
const fn told(path: &'static str) -> Rule {
    let refusals = Refusals {
        signed_out: Some(bulk::SIGNED_OUT),
        forbidden: Some(bulk::FORBIDDEN),
    };
    rule(path, VIEW, refusals, Waits::All)
}

const VIEW: Access = Access::Permission("pricing.view");

/// Each source a projection reads, with the version its checkpoint carries.
macro_rules! projections {
    ($($name:literal: $($source:literal $version:literal),+;)+) => {
        &[$(Projection {
            context: NAME,
            name: $name,
            subscriptions: &[$(Subscription {
                source: $source,
                checkpoint: concat!($name, ":", $source, ":", $version),
            }),+],
        }),+]
    };
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            // Whether bulk prices are on is asked before who asks.
            read(BULK, Access::Optional, Waits::All),
            read(BULK_JOB, Access::Optional, Waits::All),
            read(POLICIES, VIEW, FOLLOWED),
            read(HALT, VIEW, FOLLOWED),
            read(REQUESTS, VIEW, FOLLOWED),
            read(ATTENTION, VIEW, FOLLOWED),
            read(BUDGET, VIEW, FOLLOWED),
            read(CATEGORIES, VIEW, FOLLOWED),
            read(PREREQUISITES, VIEW, FOLLOWED),
            read(DRY_RUNS, VIEW, FOLLOWED),
            read(POLICY, VIEW, FOLLOWED),
            // Before the activity of a policy: `dry-runs/activity` is a dry run by that name.
            read(DRY_RUN, VIEW, Waits::All),
            read(TRACES, VIEW, Waits::All),
            read(ACTIVITY, VIEW, Waits::All),
            read(HEALTH, VIEW, Waits::All),
            told(RECOMMENDATIONS),
            told(RECOMMENDATION),
            told(RECOMMENDATION_JOB),
            read(SERIES, Access::Open, Waits::All),
            read(STATS, Access::Open, Waits::All),
            read(MARKET_PAGES, Access::Open, Waits::All),
            read(MARKET_PAGE, Access::Open, Waits::All),
        ],
        relayed: &[],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "pricing-recommendation-projection": "pricing" "v1";
            "pricing-market-price-estimate-projection": "pricing" "v1";
            "pricing-repricing-policy-projection": "pricing" "v1";
            "pricing-repricing-halt-projection": "pricing" "v1";
            "pricing-repricing-evaluation-projection": "pricing" "v1";
            "pricing-economics-overrides-projection": "pricing" "v1";
            "platform-policy-document-projection": "pricing" "v1";
            "pricing-forecast-ledger-projection": "pricing" "v1";
            "pricing-catalog-input-projection": "catalog" "v8";
            "pricing-inventory-input-projection": "inventory" "v3";
            "pricing-market-input-projection": "marketplace" "v2";
            "pricing-repricing-evaluation-reaction": "marketplace" "v1", "pricing" "v1";
            "pricing-order-input-projection": "ordering" "v1";
            "pricing-fulfillment-input-projection": "fulfillment" "v1";
            "pricing-market-trades-projection":
                "ordering" "v3", "fulfillment" "v1", "identity" "v1", "payments" "v1",
                "authenticity" "v1", "settlement" "v2";
            "pricing-shipping-evidence-projection":
                "ordering" "v1", "payments" "v1", "fulfillment" "v1";
            "pricing-seller-market-evidence-projection": "channels" "v1", "identity" "v1";
        },
    },
    reads: &[CATALOG, MARKETPLACE, TERMS],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    catalog: Pool,
    marketplace: Pool,
    terms: Pool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            catalog: hosted.database(CATALOG),
            marketplace: hosted.database(MARKETPLACE),
            terms: hosted.database(TERMS),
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
        let caller = call.caller.as_ref();
        match rule.path {
            BULK => return bulk::is_on(db, caller).await,
            BULK_JOB => return bulk::job(db, caller, call.params.get("jobId")).await,
            SERIES => return market::series(db, product(&call), query).await,
            STATS => return market::stats(db, product(&call)).await,
            MARKET_PAGES => return market_pages::all(db, query).await,
            MARKET_PAGE => return market_pages::one(db, call.params.get("slug")).await,
            _ => {}
        }
        let caller = call.signed_in()?;
        let account = &caller.account_id;
        match rule.path {
            POLICIES => policies::all(db, account).await,
            POLICY => policies::one(db, account, call.params.get("policyId")).await,
            HALT => policies::halt(db, account).await,
            REQUESTS => policies::requests(db, account).await,
            ATTENTION => attention::summary(db, account, query).await,
            BUDGET => budget::budget(db, account, query.get("day")).await,
            CATEGORIES => categories::all(db, &self.catalog, account).await,
            PREREQUISITES => authoring::prerequisites(db, account, query).await,
            DRY_RUNS => dry_runs::all(db, account, query).await,
            DRY_RUN => dry_runs::one(db, account, call.params.get("dryRunId")).await,
            TRACES => {
                let run = call.params.get("dryRunId");
                dry_runs::traces(db, account, run, query).await
            }
            ACTIVITY => {
                let policy = call.params.get("policyId");
                activity::page(db, &self.marketplace, account, policy, query).await
            }
            HEALTH => {
                let terms = &self.terms;
                health::health(Economics { db, terms }, caller, query).await
            }
            RECOMMENDATIONS => recommendations::all(db, account, query).await,
            RECOMMENDATION => recommendations::one(db, account, call.params.get("id")).await,
            RECOMMENDATION_JOB => recommendations::job(db, account, call.params.get("jobId")).await,
            _ => Err(unhandled()),
        }
    }
}

fn product(call: &Call) -> market::Product<'_> {
    market::Product {
        item: call.params.get("catalogItemId"),
        id: call.params.get("productId"),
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
            HashMap::from([NAME, CATALOG, MARKETPLACE, TERMS].map(|name| (name, pool.clone()))),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec!["listings.manage", "pricing.view"],
        };
        let path = rule.path.replace("{jobId}", "job_1");
        let path = path.replace("{policyId}", "rpp_1");
        let path = path.replace("{dryRunId}", "repricing-dry-run:1");
        let call = Call {
            caller: Some(caller),
            params: rule.params(&path),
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
            let query = match rule.path {
                SERIES => "currencyCode=USD&from=2026-01-01&to=2026-01-31",
                _ => "",
            };
            let told = answered(rule, query).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            assert!(told.is_err(), "{}", rule.path);
        }
    }

    async fn refused(path: &str, query: &str, body: &str) {
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.path == path).unwrap();
        let refused = answered(rule, query).await.unwrap();
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
        assert_eq!(refused.body.to_string(), body, "{path} {query}");
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        for (path, query) in [
            (ATTENTION, "policyId=pol_1"),
            (ATTENTION, "a"),
            (BUDGET, "day="),
            (BUDGET, "day=2026-02-30"),
            (PREREQUISITES, "policyId=pol_1"),
            (DRY_RUNS, "limit=101"),
            (HEALTH, "policyId="),
            (HEALTH, "goals"),
            (HEALTH, "goals={}"),
            (HEALTH, "goals=["),
            (HEALTH, "limit=1"),
        ] {
            refused(path, query, r#"{"error":{"code":"validation_failed"}}"#).await;
        }
    }

    #[tokio::test]
    async fn a_public_read_says_what_it_cannot_read() {
        let dates = "from=2026-01-01&to=2026-01-31";
        for (query, message) in [
            (String::new(), market::CURRENCY),
            (format!("currencyCode=usd&{dates}"), market::CURRENCY),
            ("currencyCode=USD&from=2026-01-01".into(), market::DAYS),
            (
                "currencyCode=USD&from=2026-1-1&to=2026-01-31".into(),
                market::DAYS,
            ),
            (
                format!("currencyCode=USD&{dates}&granularity=yearly"),
                market::GRANULARITY,
            ),
            (
                format!("currencyCode=USD&{dates}&granularity="),
                market::GRANULARITY,
            ),
        ] {
            let body = format!(r#"{{"error":{{"code":"invalid_request","message":"{message}"}}}}"#);
            refused(SERIES, &query, &body).await;
        }
        let body =
            r#"{"error":{"code":"invalid_query","message":"The limit must be a whole number."}}"#;
        refused(MARKET_PAGES, "limit=2.5", body).await;
    }
}
