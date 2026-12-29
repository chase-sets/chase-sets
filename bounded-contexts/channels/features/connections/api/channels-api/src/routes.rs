//! The routes themselves: who may call each, and the read behind it. `api.ts` and its routers.

use crate::{
    NAME, attention, connections, coverage, differences, drift,
    earnings::{self, Books},
    history, holds, operations, publication, sales,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Relayed, Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use http::Method;
use std::sync::Arc;

const CONNECTIONS: &str = "/api/channels/connections";
const HOLDS: &str = "/api/channels/connections/sync/holds";
const CONNECTION: &str = "/api/channels/connections/{id}";
const ATTENTION: &str = "/api/channels/connections/{connectionId}/attention";
const DRIFT: &str = "/api/channels/connections/{connectionId}/drift";
const DIFFERENCES: &str = "/api/channels/connections/{connectionId}/listing-differences";
const OPERATIONS: &str = "/api/channels/connections/{connectionId}/outbound-operations";
const COVERAGE: &str = "/api/channels/connections/{id}/market-coverage";
const SALES: &str = "/api/channels/connections/{connectionId}/automatic-sales";
const HISTORY: &str = "/api/channels/order-history";
const PUBLICATIONS: &str = "/api/channels/publication";
const PUBLICATION: &str = "/api/channels/publication/{connectionId}";
const EARNINGS: &str = "/api/channels/sale-earnings";

/// Whose data a sale's earnings are made of, besides its own.
const FULFILLMENT: &str = "fulfillment";
const INVENTORY: &str = "inventory";
const ORDERING: &str = "ordering";
const SETTLEMENT: &str = "settlement";

/// A read of the seller's own. Every route of the mount asks for `channels.view`, and says no more
/// of a refusal than its code, twice.
const fn read(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Permission("channels.view"),
        refusals: Refusals {
            signed_out: Some("authentication_required"),
            forbidden: Some("authorization_forbidden"),
        },
        waits,
    }
}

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
            read(CONNECTIONS, Waits::All),
            read(HOLDS, Waits::All),
            read(CONNECTION, Waits::On(&["channel-connection-projection"])),
            read(ATTENTION, Waits::All),
            read(DRIFT, Waits::All),
            read(DIFFERENCES, Waits::All),
            read(OPERATIONS, Waits::All),
            read(COVERAGE, Waits::All),
            read(SALES, Waits::All),
            read(HISTORY, Waits::All),
            read(PUBLICATIONS, Waits::All),
            read(PUBLICATION, Waits::On(&["channel-owned-publication-state"])),
            read(EARNINGS, Waits::All),
        ],
        // `/connections/{id}` would take it for a connection.
        relayed: &[Relayed {
            method: Method::GET,
            path: "/api/channels/connections/providers",
            asked: None,
        }],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "channel-connection-projection": "channels" "v1";
            "ebay-seller-setup-reconciliation": "channels" "v1";
            "platform-policy-document-projection": "channels" "v1";
            "channel-marketplace-publication-facts": "marketplace" "v1";
            "channel-catalog-publication-facts": "catalog" "v1";
            "channel-inventory-publication-facts": "inventory" "v2";
            "channel-fulfillment-item-facts": "inventory" "v1";
            "channel-owned-publication-state": "channels" "v1";
            "tcgplayer-csv-projection": "channels" "v1";
            "channel-tracking-writeback": "fulfillment" "v1";
            "channel-listing-desired-state-reaction":
                "marketplace" "v1", "catalog" "v1", "inventory" "v2", "channels" "v1";
            "channel-fulfillment-observation-retry": "inventory" "v1", "channels" "v1";
            "channel-seller-market-evidence-erasure": "identity" "v1";
            "channel-account-closure": "identity" "v1";
        },
    },
    reads: &[FULFILLMENT, INVENTORY, ORDERING, SETTLEMENT],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    books: Books,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            books: Books {
                channels: hosted.database(NAME),
                fulfillment: hosted.database(FULFILLMENT),
                inventory: hosted.database(INVENTORY),
                ordering: hosted.database(ORDERING),
                settlement: hosted.database(SETTLEMENT),
            },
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
        let (db, query, caller) = (&self.db, &call.query, call.signed_in()?);
        let account = &caller.account_id;
        let named = |name| call.params.get(name);
        match rule.path {
            CONNECTIONS => connections::list(db, account, query).await,
            HOLDS => holds::sellers(db, account, query).await,
            CONNECTION => Ok(connections::committed(db, account, named("id")).await),
            ATTENTION => attention::open(db, account, named("connectionId"), query).await,
            DRIFT => Ok(drift::detail(db, account, named("connectionId"), query).await),
            DIFFERENCES => Ok(differences::waiting(db, account, named("connectionId")).await),
            OPERATIONS => operations::told_of(db, account, named("connectionId"), query).await,
            COVERAGE => coverage::today(db, caller, named("id")).await,
            SALES => sales::status(db, caller, named("connectionId")).await,
            HISTORY => history::orders(db, caller, query).await,
            PUBLICATIONS => publication::list(db, account).await,
            PUBLICATION => publication::single(db, account, named("connectionId"), query).await,
            EARNINGS => earnings::told_of(&self.books, caller, query).await,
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
    use http::{HeaderMap, StatusCode, header};
    use std::{collections::HashMap, time::Duration};

    const ALL: [&str; 5] = [
        "channels.view",
        "orders.view",
        "listings.view",
        "inventory.view",
        "payouts.view",
    ];

    /// What a route answers over a database that never does.
    async fn answered(
        rule: &'static Rule,
        id: &str,
        query: &str,
        permissions: &[&'static str],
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
                [NAME, FULFILLMENT, INVENTORY, ORDERING, SETTLEMENT]
                    .map(|name| (name, pool.clone())),
            ),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let path = rule.path.split('/').map(|segment| match segment {
            "{id}" | "{connectionId}" => id,
            segment => segment,
        });
        let call = Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: permissions.to_vec(),
            }),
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
            let told = answered(rule, "chn_1", "", &ALL).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            // Three routes answer whatever keeps them from reading.
            let failed = match rule.path {
                CONNECTION => (StatusCode::INTERNAL_SERVER_ERROR, "internal-error"),
                DIFFERENCES => (StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
                DRIFT => {
                    let told = told.unwrap();
                    assert_eq!(told.status, StatusCode::SERVICE_UNAVAILABLE);
                    assert_eq!(told.body["kind"], "unavailable");
                    continue;
                }
                path => {
                    assert!(told.is_err(), "{path}");
                    continue;
                }
            };
            let told = told.unwrap();
            let code = told.body["error"]["code"].as_str().unwrap();
            assert_eq!((told.status, code), failed);
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        let long = "a".repeat(129);
        for (path, id, query, code) in [
            (CONNECTIONS, "", "limit=0", "invalid-page"),
            (CONNECTIONS, "", "cursor=abc", "invalid-page"),
            (HOLDS, "", "a=1", "invalid_request"),
            (HOLDS, "", "=1", "invalid_request"),
            (CONNECTION, long.as_str(), "", "invalid-request"),
            (ATTENTION, "chn 1", "", "invalid-health-contract"),
            (ATTENTION, long.as_str(), "", "invalid-health-contract"),
            (DRIFT, "chn_1", "limit=1", "invalid-command"),
            (DRIFT, "chn_1", "cursor=a&cursor=b", "invalid-command"),
            (HISTORY, "", "offset=-1", "invalid-input"),
            (HISTORY, "", "offset=1000001", "invalid-input"),
            (HISTORY, "", "offset=1.5", "invalid-input"),
            (EARNINGS, "", "days=8", "invalid-input"),
            (EARNINGS, "", "offset=10001", "invalid-input"),
        ] {
            let refused = answered(rule(path), id, query, &ALL).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {query}");
        }
        assert!(answered(rule(OPERATIONS), &long, "", &ALL).await.is_err());
    }

    #[tokio::test]
    async fn some_reads_ask_for_more_than_the_mount_does() {
        for (path, permissions, message, is_unkept) in [
            (SALES, vec!["channels.view"], true, false),
            (HISTORY, vec!["channels.view", "orders.view"], true, false),
            (HISTORY, vec!["channels.view", "listings.view"], true, false),
            (COVERAGE, vec!["channels.view", "orders.view"], false, true),
            (
                EARNINGS,
                vec!["channels.view", "orders.view", "inventory.view"],
                true,
                false,
            ),
        ] {
            let refused = answered(rule(path), "chn_1", "", &permissions)
                .await
                .unwrap();
            assert_eq!(refused.status, StatusCode::FORBIDDEN, "{path}");
            assert_eq!(refused.body["error"]["code"], "authorization_forbidden");
            assert_eq!(refused.body["error"].get("message").is_some(), message);
            let unkept = refused
                .headers
                .iter()
                .any(|(name, _)| name == header::CACHE_CONTROL);
            assert_eq!(unkept, is_unkept, "{path}");
        }
    }
}
