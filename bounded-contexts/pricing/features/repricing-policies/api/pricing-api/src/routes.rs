//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files it
//! mounts. The prefix is Marketplace's too, so a path names this context only as a whole.

use crate::{
    CATALOG, CHANNELS, MARKETPLACE, NAME, TERMS, activity, attention, authoring, budget, bulk,
    cancel, categories, changes, drafts, dry_runs, economics::Economics, health, maker::Maker,
    market, market_pages, overrides, policies, recommendations, requests, resolving, results,
    streams, upload, writer::Writer,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Subscription, Waits,
};
use chase_sets_event_store::{Pool, room};
use http::Method;
use std::sync::Arc;

pub const BULK: &str = "/api/marketplace/account/bulk-reprice";
pub const BULK_JOB: &str = "/api/marketplace/account/bulk-reprice/jobs/{jobId}";
pub const TEMPLATE: &str = "/api/marketplace/account/bulk-reprice/template.csv";
pub const RESULTS: &str = "/api/marketplace/account/bulk-reprice/jobs/{jobId}/results.csv";
pub const BULK_EVENTS: &str = "/api/marketplace/account/bulk-reprice/jobs/{jobId}/events";
const CANCEL: &str = "/api/marketplace/account/bulk-reprice/jobs/{jobId}/cancel";
const POLICIES: &str = "/api/marketplace/account/repricing-policies";
const POLICY: &str = "/api/marketplace/account/repricing-policies/{policyId}";
const HALT: &str = "/api/marketplace/account/repricing-policies/halt";
const REVISE: &str = "/api/marketplace/account/repricing-policies/{policyId}/revise";
const SHIPPING: &str = "/api/marketplace/account/repricing-policies/{policyId}/shipping-terms";
const PAUSE: &str = "/api/marketplace/account/repricing-policies/{policyId}/pause";
const RESUME: &str = "/api/marketplace/account/repricing-policies/{policyId}/resume";
const DELETE: &str = "/api/marketplace/account/repricing-policies/{policyId}/delete";
const REQUESTS: &str = "/api/marketplace/account/repricing-policies/configuration-requests";
const ATTENTION: &str = "/api/marketplace/account/repricing-policies/attention-summary";
const ACTIVITY: &str = "/api/marketplace/account/repricing-policies/{policyId}/activity";
const BUDGET: &str = "/api/marketplace/account/repricing-policies/budget";
const CATEGORIES: &str = "/api/marketplace/account/repricing-policies/categories";
const PREREQUISITES: &str = "/api/marketplace/account/repricing-policies/authoring-prerequisites";
const PRESET: &str = "/api/marketplace/account/repricing-policies/presets/compile";
const SCOPE: &str = "/api/marketplace/account/repricing-policies/scope-preview";
const DRY_RUNS: &str = "/api/marketplace/account/repricing-policies/dry-runs";
const DRY_RUN: &str = "/api/marketplace/account/repricing-policies/dry-runs/{dryRunId}";
const TRACES: &str = "/api/marketplace/account/repricing-policies/dry-runs/{dryRunId}/traces";

const DRY_RUN_EVENTS: &str =
    "/api/marketplace/account/repricing-policies/dry-runs/{dryRunId}/events";

const HEALTH: &str = "/api/marketplace/account/pricing-health";
const COMPUTE: &str = "/api/marketplace/account/pricing-health/{policyId}/compute";
const COMPARE: &str = "/api/marketplace/account/pricing-health/{policyId}/compare";
const APPLY_GOAL: &str = "/api/marketplace/account/pricing-health/{policyId}/apply-goal";
const RECOMMENDATIONS: &str = "/api/marketplace/account/recommendations";
const RECOMMENDATION: &str = "/api/marketplace/account/recommendations/{id}";
const RECOMMENDATION_JOB: &str = "/api/marketplace/account/recommendation-jobs/{jobId}";
const RECOMMENDATION_EVENTS: &str = "/api/marketplace/account/recommendation-jobs/{jobId}/events";
const REFRESH: &str = "/api/marketplace/account/recommendations/refresh";
const APPLY: &str = "/api/marketplace/account/recommendations/apply";
const DISMISS: &str = "/api/marketplace/account/recommendations/dismiss";
const PUBLISH: &str = "/api/marketplace/account/recommendations/{id}/publish";
const RESOLVE: &str = "/api/marketplace/account/economics/resolve";
const SET_COST: &str = "/api/marketplace/account/economics/overrides/set";
const CLEAR_COST: &str = "/api/marketplace/account/economics/overrides/clear";
const CLEAR_COSTS: &str = "/api/marketplace/account/economics/overrides/clear-all";
const SERIES: &str = "/api/marketplace/market-rollups/{catalogItemId}/{productId}/series";
const STATS: &str = "/api/marketplace/market-rollups/{catalogItemId}/{productId}/stats";
const MARKET_PAGES: &str = "/api/marketplace/public/market-pages";
const MARKET_PAGE: &str = "/api/marketplace/public/market-pages/{slug}";

/// `context.json` names this one for the policies and for every address one step below them.
const FOLLOWED: Waits = Waits::On(&["pricing-repricing-policy-projection"]);

const fn rule(
    method: Method,
    path: &'static str,
    access: Access,
    refusals: Refusals,
    waits: Waits,
) -> Rule {
    Rule {
        method,
        path,
        access,
        refusals,
        waits,
    }
}

/// Most refusals have a code alone. Bulk prices refuse for themselves.
const SILENT: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};
/// Those of recommendations have a message too.
const TOLD: Refusals = Refusals {
    signed_out: Some(bulk::SIGNED_OUT),
    forbidden: Some(bulk::FORBIDDEN),
};

const fn read(path: &'static str, access: Access, waits: Waits) -> Rule {
    rule(Method::GET, path, access, SILENT, waits)
}

const fn told(path: &'static str) -> Rule {
    rule(Method::GET, path, VIEW, TOLD, Waits::All)
}

const fn change(path: &'static str, refusals: Refusals) -> Rule {
    rule(Method::POST, path, MANAGE, refusals, Waits::None)
}

const VIEW: Access = Access::Permission("pricing.view");
const MANAGE: Access = Access::Permission("pricing.manage");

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
            read(TEMPLATE, Access::Optional, Waits::All),
            read(RESULTS, Access::Optional, Waits::All),
            read(BULK_EVENTS, Access::Optional, Waits::All),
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
            read(DRY_RUN_EVENTS, VIEW, Waits::All),
            read(ACTIVITY, VIEW, Waits::All),
            read(HEALTH, VIEW, Waits::All),
            told(RECOMMENDATIONS),
            told(RECOMMENDATION),
            told(RECOMMENDATION_JOB),
            told(RECOMMENDATION_EVENTS),
            read(SERIES, Access::Open, Waits::All),
            read(STATS, Access::Open, Waits::All),
            read(MARKET_PAGES, Access::Open, Waits::All),
            read(MARKET_PAGE, Access::Open, Waits::All),
            // As its reads: whether bulk prices are on is asked first.
            rule(Method::POST, BULK, Access::Optional, SILENT, Waits::None),
            rule(Method::POST, CANCEL, Access::Optional, SILENT, Waits::None),
            change(REFRESH, TOLD),
            change(APPLY, TOLD),
            change(DISMISS, TOLD),
            change(PUBLISH, TOLD),
            // It only reads, although it is asked for with a body.
            rule(Method::POST, RESOLVE, VIEW, SILENT, Waits::None),
            change(SET_COST, SILENT),
            change(CLEAR_COST, SILENT),
            change(CLEAR_COSTS, SILENT),
            change(PRESET, SILENT),
            change(SCOPE, SILENT),
            change(DRY_RUNS, SILENT),
            change(COMPUTE, SILENT),
            change(COMPARE, SILENT),
            change(APPLY_GOAL, SILENT),
            change(POLICIES, SILENT),
            change(HALT, SILENT),
            change(REVISE, SILENT),
            change(SHIPPING, SILENT),
            change(PAUSE, SILENT),
            change(RESUME, SILENT),
            change(DELETE, SILENT),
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
    reads: &[CATALOG, MARKETPLACE, TERMS, CHANNELS],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    catalog: Pool,
    marketplace: Pool,
    terms: Pool,
    channels: Pool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            catalog: hosted.database(CATALOG),
            marketplace: hosted.database(MARKETPLACE),
            terms: hosted.database(TERMS),
            channels: hosted.database(CHANNELS),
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
        if rule.method == Method::POST {
            return self.change(rule, call).await;
        }
        let (db, query) = (&self.db, &call.query);
        let caller = call.caller.as_ref();
        match rule.path {
            BULK => return bulk::is_on(db, caller).await,
            BULK_JOB => return bulk::job(db, caller, call.params.get("jobId")).await,
            TEMPLATE => return results::template(db).await,
            RESULTS => return results::results(db, caller, call.params.get("jobId")).await,
            BULK_EVENTS => return streams::bulk_job(db, call).await,
            DRY_RUN_EVENTS => return streams::dry_run(db, call).await,
            RECOMMENDATION_EVENTS => return streams::recommendation_job(db, call).await,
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

    async fn change(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        use changes::Command;
        use overrides::Change::{Clear, ClearAll, Set};
        match rule.path {
            BULK => return upload::start(&self.db, call).await,
            CANCEL => {
                let id = call.params.get("jobId");
                return cancel::cancel(&self.db, call.caller.as_ref(), id).await;
            }
            _ => {}
        }
        let maker = Maker::new(call.signed_in()?, call.trace.clone(), call.commits.clone());
        let key = call.header("idempotency-key");
        let key = key.as_deref();
        let (db, maker, body) = (&self.db, &maker, call.body);
        let policy = call.params.get("policyId");
        let writer = &Writer {
            db,
            marketplace: &self.marketplace,
            maker,
        };
        let turn = |command| changes::turn(writer, policy, key, command);
        match rule.path {
            PRESET => drafts::compile(body).await,
            SCOPE => drafts::scope(db, maker.account(), body).await,
            DRY_RUNS => dry_runs::request(db, maker, body).await,
            COMPUTE => health::compute(db, maker, policy).await,
            COMPARE => health::compare(db, maker, policy, body).await,
            APPLY_GOAL => health::apply(writer, policy, key, body).await,
            POLICIES => changes::create(writer, key, body).await,
            HALT => changes::halt(writer, key, body).await,
            REVISE => changes::revise(writer, policy, key, body).await,
            SHIPPING => changes::ship(writer, policy, key, body).await,
            PAUSE => turn(Command::Pause).await,
            RESUME => turn(Command::Resume).await,
            DELETE => turn(Command::Delete).await,
            REFRESH => requests::refresh(db, maker).await,
            APPLY => requests::apply(db, maker, body).await,
            DISMISS => requests::dismiss(db, maker, body).await,
            PUBLISH => requests::publish(db, maker, call.params.get("id"), body).await,
            RESOLVE => {
                // It only reads.
                room::changes_only_databases();
                let terms = &self.terms;
                let economics = Economics { db, terms };
                resolving::resolve(economics, &self.channels, maker.account(), body).await
            }
            SET_COST => overrides::make(db, maker, Set, body).await,
            CLEAR_COST => overrides::make(db, maker, Clear, body).await,
            CLEAR_COSTS => overrides::make(db, maker, ClearAll, body).await,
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
    async fn answered(
        rule: &'static Rule,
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
            HashMap::from(
                [NAME, CATALOG, MARKETPLACE, TERMS, CHANNELS].map(|name| (name, pool.clone())),
            ),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec!["listings.manage", "pricing.manage", "pricing.view"],
        };
        let path = rule.path.replace("{jobId}", "job_1");
        let path = path.replace("{policyId}", "rpp_1");
        let path = path.replace("{dryRunId}", "repricing-dry-run:1");
        let path = path.replace("{id}", "rec_1");
        let call = Call {
            caller: Some(caller),
            params: rule.params(&path),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    /// A body that a change can be made of.
    fn asking(path: &str) -> &'static str {
        match path {
            APPLY => {
                r#"{"recommendationIds":["rec_1"],"approvedPrices":[{"recommendationId":"rec_1","priceAmount":"5","priceCurrencyCode":"USD","currentPriceAmount":null}]}"#
            }
            DISMISS => r#"{"recommendationIds":["rec_1"]}"#,
            PUBLISH => r#"{"recommendedListAmount":5}"#,
            SET_COST => {
                r#"{"scope":{"kind":"native-marketplace"},"currency":"usd","expectedVersion":0,"factName":"turnaroundDays","value":5,"setAt":"2026-12-01T10:00:00Z"}"#
            }
            CLEAR_COST => {
                r#"{"scope":{"kind":"native-marketplace"},"currency":"usd","expectedVersion":0,"factName":"turnaroundDays","clearedAt":"2026-12-01T10:00:00Z"}"#
            }
            CLEAR_COSTS => {
                r#"{"scope":{"kind":"native-marketplace"},"currency":"usd","expectedVersion":0,"clearedAt":"2026-12-01T10:00:00Z"}"#
            }
            RESOLVE => {
                r#"{"scope":{"kind":"channel-connection","connectionId":"chn_1"},"catalogItemId":"cat_1","inventoryItemId":"inv_1","marketUnitPrice":{"amount":"5.00","currency":"usd"},"quantity":1,"effectiveAt":"2026-12-01T10:00:00Z"}"#
            }
            SCOPE => r#"{"scope":{"kind":"all-listings"}}"#,
            POLICIES => r#"{"dryRunId":"run_1","name":"A"}"#,
            HALT => r#"{"engaged":true}"#,
            APPLY_GOAL => {
                r#"{"dryRunId":"run_1","targetRevision":1,"targetBodyHash":"t","candidateBodyHash":"c","goalId":"target-horizon","goalVersion":1,"parameters":{"horizonDays":30}}"#
            }
            DRY_RUNS => {
                r#"{"scope":{"kind":"all-listings"},"maxChangesPerDay":1,"rules":[{"conditions":[],"directive":{"currencyCode":"USD","anchorChain":[{"source":"last-sold"}],"offset":{"mode":"percent","percent":0},"floor":{"mode":"absolute","amount":"1.00"},"ceiling":null,"tolerance":{"mode":"percent","percent":0},"rounding":{"mode":"none"},"maxMovePercent":null,"terminal":{"kind":"hold"}}}]}"#
            }
            _ => "",
        }
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        // A preset comes to its body without the database.
        let rules = CONTEXT.mount.rules.iter();
        for rule in rules.filter(|rule| rule.path != PRESET) {
            let query = match rule.path {
                SERIES => "currencyCode=USD&from=2026-01-01&to=2026-01-31",
                _ => "",
            };
            let told = answered(rule, query, asking(rule.path)).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            assert!(told.is_err(), "{}", rule.path);
        }
    }

    async fn refused(path: &str, query: &str, body: &str) {
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.path == path).unwrap();
        let refused = answered(rule, query, "").await.unwrap();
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

    fn changing(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        let is_it = |rule: &&Rule| rule.method == Method::POST && rule.path == path;
        rules.find(is_it).unwrap()
    }

    #[tokio::test]
    async fn a_change_that_cannot_be_made_is_refused_without_the_database() {
        let many = format!(
            r#"{{"recommendationIds":[{}""]}}"#,
            "\"rec_1\",".repeat(250)
        );
        let many: &'static str = many.leak();
        let costs = r#"{"error":{"code":"invalid-economics-override-request"}}"#.to_owned();
        let sale = r#"{"error":{"code":"invalid-economics-request"}}"#.to_owned();
        let unsaid = r#"{"error":{"code":"validation_failed"}}"#.to_owned();
        let goals = |message: &str| {
            format!(
                r#"{{"error":{{"code":"validation_failed","details":[{{"message":"{message}"}}]}}}}"#
            )
        };
        let of = |message: &str| {
            format!(r#"{{"error":{{"code":"validation_failed","message":"{message}"}}}}"#)
        };
        for (path, body, told) in [
            (APPLY, "", of(requests::NONE)),
            (APPLY, "[]", of(requests::NONE)),
            (
                APPLY,
                r#"{"recommendationIds":["rec_1"]}"#,
                of(requests::UNAPPROVED),
            ),
            (APPLY, many, of(requests::TOO_MANY)),
            (DISMISS, "{", of(requests::NONE)),
            (
                DISMISS,
                r#"{"recommendationIds":[" "]}"#,
                of(requests::NONE),
            ),
            (DISMISS, many, of(requests::TOO_MANY)),
            (
                DISMISS,
                r#"{"recommendationIds":[{"toString":1}]}"#,
                of("Cannot convert object to primitive value"),
            ),
            (
                PUBLISH,
                "null",
                of("Cannot read properties of null (reading 'recommendedListAmount')"),
            ),
            (RESOLVE, "", sale.clone()),
            (RESOLVE, asking(SET_COST), sale),
            (SET_COST, "", costs.clone()),
            (CLEAR_COST, asking(SET_COST), costs.clone()),
            (CLEAR_COSTS, asking(CLEAR_COST), costs),
            (DRY_RUNS, "", unsaid.clone()),
            (DRY_RUNS, "null", unsaid.clone()),
            (DRY_RUNS, r#"{"replacingPolicyId":null}"#, unsaid.clone()),
            (DRY_RUNS, "[]", unsaid.clone()),
            (
                DRY_RUNS,
                r#"{"rules":[]}"#,
                r#"{"error":{"code":"validation_failed","message":"Invalid policy command.","details":[{"message":"A repricing policy must define at least one rule."}]}}"#.into(),
            ),
            (PRESET, "", unsaid.clone()),
            (PRESET, "null", unsaid.clone()),
            (PRESET, "{}", unsaid.clone()),
            (SCOPE, "", unsaid.clone()),
            (SCOPE, "null", unsaid.clone()),
            (SCOPE, "5", unsaid.clone()),
            (SCOPE, r#"{"replacingPolicyId":null}"#, unsaid.clone()),
            (SCOPE, "{}", unsaid.clone()),
            (
                SCOPE,
                r#"{"scope":{"kind":"all-listings"},"excludedListingIds":null}"#,
                unsaid.clone(),
            ),
            (POLICIES, "", unsaid.clone()),
            (POLICIES, r#"{"dryRunId":"run_1","name":" "}"#, unsaid.clone()),
            (HALT, "", unsaid.clone()),
            (HALT, r#"{"engaged":"true"}"#, unsaid.clone()),
            (APPLY_GOAL, "", unsaid.clone()),
            (APPLY_GOAL, "{}", unsaid.clone()),
            (COMPARE, "{", goals(health::UNPARSED)),
            (COMPARE, "[]", goals(health::ONLY_GOALS)),
        ] {
            let rule = changing(path);
            let refused = answered(rule, "", body).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path}");
            assert_eq!(refused.body.to_string(), told, "{path}");
        }
        let unlike = r#"{"recommendationIds":[{"toString":1}]}"#;
        for (path, body) in [
            (APPLY, "null"),
            (APPLY, unlike),
            (DISMISS, "null"),
            (PUBLISH, ""),
        ] {
            let rule = changing(path);
            assert!(answered(rule, "", body).await.is_err(), "{path}");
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
