//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files of
//! the two features it mounts.

use crate::{
    NAME,
    orders::{self, Side},
    postage,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Reaction,
    Reader, Refusals, Relayed, Rule, Setting, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_public_gallery::{
    Base, CATALOG_BASE, ENVIRONMENT, PHOTO_BASE, PHOTO_STORAGE, PROFILE,
};
use http::Method;
use std::sync::Arc;

const PURCHASES: &str = "/api/marketplace/account/purchases";
const ACCEPTED_OFFERS: &str = "/api/marketplace/account/purchases/accepted-offers";
const PURCHASE: &str = "/api/marketplace/account/purchases/{id}";
const SALES: &str = "/api/marketplace/account/sales";
const ORDER_CAPACITY: &str = "/api/marketplace/account/sales/order-capacity";
const SALE: &str = "/api/marketplace/account/sales/{id}";
const POLICIES: &str = "/api/marketplace/admin/postage-policies";
const ACTIVE_POLICY: &str = "/api/marketplace/admin/postage-policies/active";
const POLICY: &str = "/api/marketplace/admin/postage-policies/{id}";

/// An accepted offer becomes an order in a reaction, so a caller who accepted one waits for that.
static OFFERS: Reaction = Reaction {
    name: "ordering-marketplace-offer-acceptance",
    source: "marketplace",
    checkpoint: "ordering-marketplace-offer-acceptance:marketplace:v4",
    handles: &["marketplace.offer.accepted"],
    readers: &[Reader {
        projection: "ordering-order-projection",
        checkpoint: "ordering-order-projection:ordering:v1",
        handles: &[
            "ordering.order.cancelled",
            "ordering.order.created",
            "ordering.order.pending-payment-recorded",
            "ordering.order.ready-for-fulfillment-recorded",
            "ordering.order.reservation-confirmed",
            "ordering.order.reservation-released",
        ],
    }],
};

const PURCHASE_LIST: Waits = Waits::Through {
    on: &[
        "ordering-marketplace-supply-input-projection",
        "ordering-inventory-supply-input-projection",
        "ordering-marketplace-offer-acceptance",
        "ordering-order-projection",
    ],
    reaction: &OFFERS,
};
const SALE_LIST: Waits = Waits::Through {
    on: &[
        "ordering-marketplace-offer-acceptance",
        "ordering-order-projection",
    ],
    reaction: &OFFERS,
};
const ORDER: Waits = Waits::On(&[
    "ordering-order-projection",
    "ordering-order-review-opportunity-projection",
]);
const POSTAGE: Waits = Waits::On(&["ordering-postage-policy-projection"]);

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

const ORDERS: Access = Access::Permission("orders.view");
const OPERATOR: Access = Access::Permission("postage-policies.view");

const fn relayed(path: &'static str) -> Relayed {
    Relayed {
        method: Method::GET,
        path,
        asked: None,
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
            read(PURCHASES, ORDERS, PURCHASE_LIST),
            read(ACCEPTED_OFFERS, ORDERS, ORDER),
            read(
                PURCHASE,
                Access::AnyOf(&["orders.view", "guest-checkout.manage"]),
                ORDER,
            ),
            read(SALES, ORDERS, SALE_LIST),
            read(ORDER_CAPACITY, ORDERS, ORDER),
            read(SALE, ORDERS, ORDER),
            read(POLICIES, OPERATOR, POSTAGE),
            read(ACTIVE_POLICY, OPERATOR, POSTAGE),
            read(POLICY, OPERATOR, POSTAGE),
        ],
        // Fulfillment's, on the same prefix.
        relayed: &[
            relayed("/api/marketplace/account/sales/channel-shipping-preferences"),
            relayed("/api/marketplace/account/sales/shipments"),
        ],
        projections: projections! {
            "ordering-account-projection": "identity" "v1";
            "ordering-fulfillment-cancellation-inputs": "fulfillment" "v1";
            "ordering-inventory-reservation-outcomes": "inventory" "v1";
            "ordering-inventory-supply-input-projection": "inventory" "v1";
            "ordering-marketplace-offer-acceptance": "marketplace" "v4";
            "ordering-unfinished-offer-batch": "checkout" "v1";
            "ordering-listing-quantity-reaction": "marketplace" "v1", "ordering" "v1";
            "ordering-marketplace-supply-input-projection": "catalog" "v1", "marketplace" "v3";
            "ordering-catalog-card-variant-projection": "catalog" "v1";
            "ordering-order-money-timeline-projection":
                "payments" "v1", "platform-operations" "v1", "settlement" "v1";
            "ordering-order-projection": "ordering" "v1";
            "ordering-order-review-opportunity-projection":
                "fulfillment" "v2", "marketplace" "v2", "ordering" "v2", "platform-operations" "v2";
            "ordering-order-transactional-email-projection": "ordering" "v1";
            "ordering-payment-capture": "payments" "v1";
            "ordering-postage-policy-projection": "ordering" "v1";
            "ordering-support-cancellation": "platform-operations" "v1";
            "platform-policy-document-projection": "ordering" "v1";
        },
    },
    // The reaction's events are Marketplace's. A checkout's holds are Checkout's, and the fee of an
    // authenticity check is a policy of Commercial Terms.
    reads: &["marketplace", "checkout", "commercial-terms"],
    settings: &[
        Setting {
            name: PHOTO_BASE,
            is_needed: false,
        },
        Setting {
            name: PHOTO_STORAGE,
            is_needed: false,
        },
        Setting {
            name: ENVIRONMENT,
            is_needed: false,
        },
        Setting {
            name: CATALOG_BASE,
            is_needed: false,
        },
        Setting {
            name: PROFILE,
            is_needed: false,
        },
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    ordering: Pool,
    photos: Option<Base>,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            ordering: hosted.database(NAME),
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
        let (db, query) = (&self.ordering, &call.query);
        let (caller, id) = (call.signed_in()?, call.params.get("id"));
        let account = &caller.account_id;
        let order = |side| orders::single(db, self.photos.as_ref(), side, caller, id);
        match rule.path {
            PURCHASES => orders::list(db, Side::Buyer, account, query).await,
            ACCEPTED_OFFERS => orders::accepted_offers(db, account, query.get("offerIds")).await,
            PURCHASE => order(Side::Buyer).await,
            SALES => orders::list(db, Side::Seller, account, query).await,
            ORDER_CAPACITY => orders::open_orders(db, account).await,
            SALE => order(Side::Seller).await,
            POLICIES => postage::list(db, query).await,
            ACTIVE_POLICY => postage::in_force(db, query.get("effectiveAt")).await,
            POLICY => postage::single(db, id).await,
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
            permissions: vec!["orders.view", "postage-policies.view"],
        };
        let call = Call {
            caller: Some(caller),
            params: rule.params(&rule.path.replace("{id}", "ord_1")),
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
            let told = answered(rule, "offerIds=ofr_1").await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            assert!(told.is_err(), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn a_list_that_cannot_be_read_is_refused_without_the_database() {
        let many = (0..101).map(|n| format!("ofr_{n}")).collect::<Vec<_>>();
        let many = format!("offerIds={}", many.join(","));
        for (path, query, code) in [
            (PURCHASES, "limit=ten", "invalid_query"),
            (SALES, "offset=1.5", "invalid_query"),
            (POLICIES, "limit=2.5", "invalid_query"),
            (ACCEPTED_OFFERS, "", "validation_failed"),
            (ACCEPTED_OFFERS, "offerIds=%20,", "validation_failed"),
            (ACCEPTED_OFFERS, &many, "validation_failed"),
        ] {
            let refused = answered(rule(path), query).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {query}");
        }
    }
}
