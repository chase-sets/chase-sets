//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files it
//! mounts.

use crate::{
    NAME, attempts, cards, channel_skus, imports, items, locations, recovered, restock, switching,
    turnaround,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Asked, Call, Context, Failed, Hosted, Mount, Projection,
    Refusals, Relayed, Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use http::Method;
use std::sync::Arc;

const ITEMS: &str = "/api/inventory/items";
const ITEM: &str = "/api/inventory/items/{id}";
const ALLOCATION: &str = "/api/inventory/items/{itemId}/channel-stock-allocation";
const CARD: &str = "/api/inventory/catalog-items/{id}";
const INTAKE_CARDS: &str = "/api/inventory/stock-intake/cards";
const LOCATIONS: &str = "/api/inventory/storage-locations";
const RESTOCK: &str = "/api/inventory/restock-decisions";
const RECOVERED: &str = "/api/inventory/recovered-items";
const RECOVERED_METRICS: &str = "/api/inventory/recovered-items/metrics";
const RECOVERED_ITEM: &str = "/api/inventory/recovered-items/{id}";
const ATTEMPT: &str = "/api/inventory/mutation-attempts/{id}";
const IMPORTS: &str = "/api/inventory/import-batches";
const IMPORT_SOURCES: &str = "/api/inventory/import-batches/sources";
const IMPORT: &str = "/api/inventory/import-batches/{id}";
const IMPORT_JOB: &str = "/api/inventory/import-batches/jobs/{jobId}";
const SWITCHING: &str = "/api/inventory/switching-tools";
const SKUS: &str = "/api/inventory/channel-skus";
const SKU_ITEMS: &str = "/api/inventory/channel-skus/items";
const TURNAROUND: &str = "/api/inventory/turnaround";

const fn read(path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals: Refusals {
            signed_out: Some("Authentication required."),
            forbidden: Some("Forbidden."),
        },
        waits,
    }
}

const STOCK: Access = Access::Permission("inventory.view");
const RETURNS: Access = Access::Permission("recovered-inventory.view");
/// A buyer's checkout reserves stock, and looks up what that came to.
const ATTEMPTS: Access =
    Access::AnyOf(&["inventory.view", "orders.manage", "guest-checkout.manage"]);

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
            read(ITEMS, STOCK, Waits::All),
            read(
                ITEM,
                STOCK,
                Waits::On(&[
                    "inventory-item-projection",
                    "inventory-hold-projection",
                    "inventory-item-ledger-projection",
                ]),
            ),
            read(ALLOCATION, STOCK, Waits::All),
            read(CARD, STOCK, Waits::All),
            read(INTAKE_CARDS, STOCK, Waits::All),
            read(
                LOCATIONS,
                STOCK,
                Waits::On(&["inventory-storage-location-projection"]),
            ),
            read(
                RESTOCK,
                STOCK,
                Waits::On(&[
                    "inventory-restock-decision-projection",
                    "inventory-item-ledger-projection",
                    "inventory-item-projection",
                ]),
            ),
            read(RECOVERED, RETURNS, Waits::All),
            read(RECOVERED_METRICS, RETURNS, Waits::All),
            read(RECOVERED_ITEM, RETURNS, Waits::All),
            read(ATTEMPT, ATTEMPTS, Waits::All),
            read(IMPORTS, STOCK, Waits::All),
            read(IMPORT_SOURCES, STOCK, Waits::All),
            read(IMPORT, STOCK, Waits::All),
            read(IMPORT_JOB, STOCK, Waits::All),
            read(SWITCHING, STOCK, Waits::All),
            read(SKUS, STOCK, Waits::All),
            read(SKU_ITEMS, STOCK, Waits::All),
            read(TURNAROUND, STOCK, Waits::All),
        ],
        // The one group whose items are read from the import rows that wait for an answer.
        relayed: &[Relayed {
            method: Method::GET,
            path: SKU_ITEMS,
            asked: Some(Asked::Query("group", "awaiting-form")),
        }],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "inventory-storage-location-projection": "inventory" "v1";
            "inventory-item-ledger-projection": "inventory" "v1";
            "inventory-item-projection": "inventory" "v1";
            "inventory-hold-projection": "inventory" "v1";
            "inventory-hold-collision-projection": "inventory" "v1";
            "inventory-channel-stock-allocation-projection": "inventory" "v1";
            "inventory-reservation-projection": "inventory" "v1";
            "inventory-restock-decision-projection": "inventory" "v1";
            "inventory-recovered-item-projection": "inventory" "v1";
            "inventory-catalog-item-projection": "catalog" "v5";
            "inventory-turnaround-projection": "inventory" "v1";
            "inventory-order-reservation-workflow": "ordering" "v1";
            "inventory-fulfillment-restock-workflow": "fulfillment" "v1";
            "inventory-fulfillment-recovered-item-workflow": "fulfillment" "v1";
            "inventory-order-dispatch-workflow": "fulfillment" "v1";
            "inventory-turnaround-publication-projection": "marketplace" "v1";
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
        Box::pin(async move { self.handle(rule, call).await })
    }
}

impl Routes {
    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let (db, query) = (&self.db, &call.query);
        let caller = call.signed_in()?;
        let account = &caller.account_id;
        let named = |name| call.params.get(name);
        match rule.path {
            ITEMS => items::list(db, account, query).await,
            ITEM => items::single(db, account, named("id")).await,
            ALLOCATION => items::allocation(db, account, named("itemId")).await,
            CARD => cards::single(db, named("id")).await,
            INTAKE_CARDS => cards::intake(db, account, query.get("catalogItemIds")).await,
            LOCATIONS => locations::list(db, account, query).await,
            RESTOCK => restock::pending(db, account, query).await,
            RECOVERED => recovered::list(db, caller, query).await,
            RECOVERED_METRICS => recovered::metrics(db).await,
            RECOVERED_ITEM => recovered::single(db, caller, named("id")).await,
            ATTEMPT => Ok(attempts::single(db, caller, named("id")).await),
            IMPORTS => imports::list(db, account, query).await,
            IMPORT_SOURCES => Ok(imports::sources()),
            IMPORT => imports::single(db, account, named("id"), query).await,
            IMPORT_JOB => imports::job(db, caller, named("jobId")).await,
            SWITCHING => switching::summary(db, account, query).await,
            SKUS => channel_skus::review(db, account).await,
            SKU_ITEMS => channel_skus::items(db, account, query).await,
            TURNAROUND => turnaround::report(db, account).await,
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

    const ID: &str = "6f1e0f0a-1b2c-4d3e-8f90-0a1b2c3d4e5f";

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
            permissions: vec!["inventory.view", "recovered-inventory.view"],
        };
        let path = rule.path.split('/').map(|segment| match segment {
            "{id}" | "{itemId}" | "{jobId}" => ID,
            segment => segment,
        });
        let call = Call {
            caller: Some(caller),
            params: rule.params(&path.collect::<Vec<_>>().join("/")),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let told = answered(rule, "catalogItemIds=cat_1&group=needs-you").await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            match rule.path {
                IMPORT_SOURCES => assert_eq!(told.unwrap().status, StatusCode::OK),
                // Whatever keeps a result from being told is answered alike.
                ATTEMPT => assert_eq!(told.unwrap().status, StatusCode::NOT_FOUND),
                path => assert!(told.is_err(), "{path}"),
            }
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        let many = (0..101).map(|n| format!("cat_{n}")).collect::<Vec<_>>();
        let many = format!("catalogItemIds={}", many.join(","));
        for (path, query, code) in [
            (ITEMS, "limit=ten", "invalid_query"),
            (ITEMS, "offset=1.5", "invalid_query"),
            (RECOVERED, "limit=ten", "invalid_query"),
            (IMPORTS, "offset=1.5", "invalid_query"),
            (IMPORTS, "limit=Infinity", "invalid_query"),
            (SKU_ITEMS, "group=excluded&limit=1.9", "invalid_query"),
            // Its limit is read before its cursor.
            (
                SKU_ITEMS,
                "group=excluded&limit=x&cursor=x",
                "invalid_query",
            ),
            (SKU_ITEMS, "group=excluded&cursor=x", "validation_failed"),
            (RESTOCK, "limit=0", "validation_failed"),
            (RESTOCK, "offset=-1", "validation_failed"),
            (INTAKE_CARDS, &many, "validation_failed"),
        ] {
            let refused = answered(rule(path), query).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {query}");
        }
    }
}
