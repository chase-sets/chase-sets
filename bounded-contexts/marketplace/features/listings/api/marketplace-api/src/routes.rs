//! The routes themselves: who may call each, and the read behind it. `api.ts` and `route.ts`.

use crate::{NAME, account, batches, evidence, fees, listings, public, supply, targets};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Setting, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_public_gallery::{
    Base, CATALOG_BASE, ENVIRONMENT, PHOTO_BASE, PHOTO_STORAGE, PROFILE,
};
use http::Method;
use std::sync::Arc;

const LISTINGS: &str = "/api/marketplace/account/listings";
const TARGETS: &str = "/api/marketplace/account/listings/target-prices";
const FEE_LOCKS: &str = "/api/marketplace/account/listings/fee-lock-report";
const LISTING: &str = "/api/marketplace/account/listings/{id}";
const COVERAGE: &str = "/api/marketplace/account/listings/{id}/evidence-coverage";
const FEES: &str = "/api/marketplace/account/listings/{id}/fee-history";
const BATCH: &str = "/api/marketplace/account/listings/batch/{batchId}";
const STOCK: &str = "/api/marketplace/account/listing-inventory";
const LOCATION: &str = "/api/marketplace/account/supply-locations/exists";
const AVAILABILITY: &str = "/api/marketplace/account/listing-availability";
const CAPACITY: &str = "/api/marketplace/account/order-capacity";
const SUMMARY: &str = "/api/marketplace/products/{productId}/market-summary";
const OFFERED: &str = "/api/marketplace/products/{productId}/listings";

const PAGES: Waits = Waits::On(&["marketplace-listing-projection"]);

/// A read of the seller's own.
const fn read(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Permission("listings.view"),
        refusals: Refusals {
            signed_out: Some("Authentication required."),
            forbidden: Some("Forbidden."),
        },
        waits,
    }
}

const fn open(path: &'static str) -> Rule {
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

const fn setting(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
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
        // Of two that take a path with as many parameters the first answers, as in the TypeScript.
        rules: &[
            read(TARGETS, PAGES),
            read(LISTINGS, PAGES),
            read(
                STOCK,
                Waits::On(&[
                    "marketplace-inventory-supply-projection",
                    "marketplace-catalog-item-projection",
                ]),
            ),
            read(
                LOCATION,
                Waits::On(&["marketplace-inventory-supply-projection"]),
            ),
            read(AVAILABILITY, PAGES),
            read(CAPACITY, PAGES),
            read(FEE_LOCKS, PAGES),
            read(LISTING, PAGES),
            read(COVERAGE, Waits::All),
            read(FEES, Waits::All),
            read(BATCH, Waits::All),
            open(SUMMARY),
            open(OFFERED),
        ],
        relayed: &[],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "marketplace-managed-offer-projection": "marketplace" "v1";
            "marketplace-offer-projection": "marketplace" "v1";
            "marketplace-offer-policy-projection": "marketplace" "v1";
            "marketplace-review-projection": "marketplace" "v1";
            "marketplace-review-hold-projection": "marketplace" "v1";
            "marketplace-review-notification-projection": "marketplace" "v1";
            "platform-policy-document-projection": "marketplace" "v1";
            "marketplace-catalog-item-projection": "catalog" "v4";
            "marketplace-catalog-picture-projection": "catalog" "v1";
            "marketplace-identity-account-projection": "identity" "v1", "marketplace" "v3";
            "marketplace-listing-projection": "catalog" "v1", "marketplace" "v2";
            "marketplace-inventory-supply-projection": "inventory" "v1";
            "marketplace-review-account-source-projection": "identity" "v1";
            "marketplace-review-order-source-projection": "ordering" "v1";
            "marketplace-review-shipment-source-projection": "fulfillment" "v1";
            "marketplace-review-support-source-projection": "platform-operations" "v2";
            "marketplace-review-hold-reaction": "platform-operations" "v1";
            "marketplace-settlement-negative-balance-projection": "settlement" "v1";
            "marketplace-review-moderation-reaction": "platform-operations" "v1";
            "marketplace-review-scoring-reaction": "platform-operations" "v1";
            "marketplace-managed-offer-reaction": "pricing" "v1";
            "marketplace-listing-moderation-reaction": "platform-operations" "v1";
            "marketplace-seller-metrics-order-source-projection": "ordering" "v1";
            "marketplace-listing-quantity-reaction": "ordering" "v1", "inventory" "v1";
            "marketplace-listing-stock-reaction": "inventory" "v1", "marketplace" "v1";
            "marketplace-seller-metrics-shipment-source-projection": "fulfillment" "v1";
            "marketplace-seller-metrics-support-source-projection": "platform-operations" "v2";
            "marketplace.buyer-payment-instrument-projection": "payments" "v1";
            "marketplace.offer-payment-authorization-projection": "marketplace" "v1";
            "marketplace.offer-payment-authorization-reconcile": "marketplace" "v1";
        },
    },
    reads: &[],
    settings: &[
        setting(PHOTO_BASE),
        setting(PHOTO_STORAGE),
        setting(ENVIRONMENT),
        setting(CATALOG_BASE),
        setting(PROFILE),
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    photos: Option<Base>,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            photos: Base::configured(|name| hosted.setting(name)),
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
        let (db, query, photos) = (&self.db, &call.query, self.photos.as_ref());
        let named = |name| call.params.get(name);
        match rule.path {
            SUMMARY => return public::summary(db, named("productId")).await,
            OFFERED => return public::listings(db, photos, named("productId"), query).await,
            _ => {}
        }
        let account = &call.signed_in()?.account_id;
        match rule.path {
            TARGETS => Ok(targets::read(db, account, query.get("targets")).await),
            LISTINGS => listings::list(db, photos, account, query).await,
            STOCK => supply::list(db, account, query).await,
            LOCATION => supply::is_named(db, account, query.get("name")).await,
            AVAILABILITY => account::availability(db, account).await,
            CAPACITY => account::capacity(db, account).await,
            FEE_LOCKS => listings::fee_locks(db, account, query).await,
            LISTING => listings::single(db, account, named("id")).await,
            COVERAGE => evidence::coverage(db, account, named("id"), query.get("now")).await,
            FEES => fees::history(db, account, named("id")).await,
            BATCH => Ok(batches::recovery(db, account, named("batchId"), query).await),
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

    const KEY: &str = "0123456789abcdefghijkl_pauseListing";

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
            permissions: vec!["listings.view"],
        };
        let path = rule.path.split('/').map(|segment| match segment {
            "{id}" | "{productId}" => "lst_1",
            "{batchId}" => KEY,
            segment => segment,
        });
        let call = Call {
            caller: (rule.access != Access::Open).then_some(caller),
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
        let query = "name=Shelf&family=listing.pause&bulk=false&targets=[{\"listingId\":\"lst_1\",\"target\":{\"kind\":\"native-marketplace\"}}]";
        for rule in CONTEXT.mount.rules {
            let told = answered(rule, query).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            match rule.path {
                // Whatever keeps a price or a batch from being read is answered alike.
                TARGETS => assert_eq!(told.unwrap().status, StatusCode::CONFLICT),
                BATCH => assert_eq!(told.unwrap().body["phase"], "ambiguous"),
                path => assert!(told.is_err(), "{path}"),
            }
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        for (path, query, code) in [
            (LISTINGS, "limit=ten", "invalid_query"),
            (LISTINGS, "offset=1.5", "invalid_query"),
            (STOCK, "limit=ten", "invalid_query"),
            (FEE_LOCKS, "limit=2.5", "invalid_query"),
            (COVERAGE, "now=2026-12-01", "invalid_query"),
            (TARGETS, "targets={}", "invalid_input"),
            (TARGETS, "targets=", "invalid_input"),
            (BATCH, "family=listing.pause", "invalid_attempt"),
            (OFFERED, "listingId=", "invalid_input"),
            (OFFERED, "listingId=a%00", "invalid_input"),
            (OFFERED, "listingId=a&listingId=b", "invalid_input"),
        ] {
            let refused = answered(rule(path), query).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {query}");
        }
    }

    #[tokio::test]
    async fn a_place_without_a_name_is_none_there_is() {
        let told = answered(rule(LOCATION), "name=%20").await.unwrap();
        assert_eq!(told.body["exists"], false);
    }
}
