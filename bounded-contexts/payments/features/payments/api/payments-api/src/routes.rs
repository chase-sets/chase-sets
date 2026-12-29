//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files of
//! the two features it mounts for an account.

use crate::{
    NAME,
    checkout::Checkout,
    fees, funding,
    methods::{self, View},
    orders, payments,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Asked, Call, Context, Failed, Hosted, Mount, Projection,
    Refusals, Relayed, Rule, Setting, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_public_gallery::{
    Base, CATALOG_BASE, ENVIRONMENT, PHOTO_BASE, PHOTO_STORAGE, PROFILE,
};
use http::Method;
use std::sync::Arc;

const ORDER_INPUTS: &str = "/api/marketplace/account/order-inputs";
const USABLE_METHODS: &str = "/api/marketplace/account/checkout/saved-instruments";
const STATUS: &str = "/api/marketplace/account/checkout/status";
const PREVIEW: &str = "/api/marketplace/account/checkout/preview-status";
const RECOVERY: &str = "/api/marketplace/account/checkout/recovery";
const START: &str = "/api/marketplace/account/checkout/payment-start/{sessionId}";
const FEES: &str = "/api/marketplace/account/marketplace-checkout-fee-policy";
const METHODS: &str = "/api/marketplace/account/payment-methods";
const PAYMENT: &str = "/api/marketplace/account/payments/{id}";
const TIMELINE: &str = "/api/marketplace/account/payments/{id}/timeline";
const FUNDINGS: &str = "/api/marketplace/account/wallet-fundings";

/// A read of a payment that also asks the provider how it stands.
pub(crate) const ASKS_PROVIDER: Asked = Asked::Query("readProcessorStatus", "1");

const PUBLISHABLE_KEY: &str = "STRIPE_PUBLISHABLE_KEY";
const TERMS: &str = "commercial-terms";
const SETTLEMENT: &str = "settlement";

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

const BUYER: Access = Access::Permission("orders.view");
const BUYER_OR_GUEST: Access = Access::AnyOf(&["orders.view", "guest-checkout.manage"]);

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
            read(ORDER_INPUTS, BUYER_OR_GUEST, Waits::All),
            read(USABLE_METHODS, BUYER_OR_GUEST, Waits::All),
            // The TypeScript API waits for what buyers agreed to as well, which `checkout.rs` does not
            // read.
            read(
                STATUS,
                BUYER_OR_GUEST,
                Waits::On(&["payments-order-input-projection"]),
            ),
            read(PREVIEW, BUYER_OR_GUEST, Waits::All),
            read(RECOVERY, BUYER_OR_GUEST, Waits::All),
            read(START, BUYER_OR_GUEST, Waits::All),
            read(FEES, BUYER_OR_GUEST, Waits::All),
            read(METHODS, BUYER, Waits::All),
            read(
                PAYMENT,
                BUYER_OR_GUEST,
                Waits::On(&["payments-payment-projection"]),
            ),
            read(TIMELINE, BUYER_OR_GUEST, Waits::All),
            // Refused with a code alone.
            Rule {
                method: Method::GET,
                path: FUNDINGS,
                access: BUYER,
                refusals: Refusals {
                    signed_out: None,
                    forbidden: None,
                },
                waits: Waits::All,
            },
        ],
        relayed: &[Relayed {
            method: Method::GET,
            path: PAYMENT,
            asked: Some(ASKS_PROVIDER),
        }],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "payments-payment-projection": "payments" "v1";
            "payments-payment-transactional-email-projection": "payments" "v1";
            "payments-fraud-alert-projection": "payments" "v1";
            "payments-refund-projection": "payments" "v1";
            "payments-refund-transactional-email-projection": "payments" "v1";
            "payments-wallet-funding-projection": "payments" "v1";
            "platform-policy-document-projection": "payments" "v1";
            "payments-order-input-projection": "ordering" "v3";
            "payments-fulfillment-dispute-evidence-source-projection": "fulfillment" "v1";
            "payments-order-cancellation-refund-effect": "ordering" "v1", "payments" "v1";
            "payments-account-risk-source-projection": "payments" "v1", "settlement" "v1";
            "payments-dispute-evidence-submission": "payments" "v1";
            "payments-support-refund-effect": "fulfillment" "v1", "platform-operations" "v1";
        },
    },
    reads: &[TERMS, SETTLEMENT],
    settings: &[
        Setting {
            name: PUBLISHABLE_KEY,
            is_needed: true,
        },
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
    payments: Pool,
    terms: Pool,
    settlement: Pool,
    photos: Option<Base>,
    publishable_key: Option<String>,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            payments: hosted.database(NAME),
            terms: hosted.database(TERMS),
            settlement: hosted.database(SETTLEMENT),
            photos: Base::configured(|name| hosted.setting(name)),
            publishable_key: hosted.setting(PUBLISHABLE_KEY).map(str::to_owned),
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
        let db = &self.payments;
        let account = &call.signed_in()?.account_id;
        let id = call.params.get("id");
        let checkout = Checkout {
            payments: db,
            settlement: &self.settlement,
            terms: &self.terms,
            account,
        };
        match rule.path {
            ORDER_INPUTS => orders::inputs(db, self.photos.as_ref(), account, &call.query).await,
            USABLE_METHODS => methods::list(db, account, View::Checkout).await,
            STATUS => checkout.status(&call.query).await,
            PREVIEW => checkout.preview(&call.query).await,
            RECOVERY => checkout.recovery(&call.query).await,
            START => payments::start(db, account, call.params.get("sessionId")).await,
            FEES => fees::policy(&self.terms).await,
            METHODS => methods::list(db, account, View::Management).await,
            PAYMENT => payments::single(db, self.publishable_key.as_deref(), account, id).await,
            TIMELINE => payments::timeline(db, account, id).await,
            FUNDINGS => funding::list(db, account).await,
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

    /// What a route answers over databases that never do.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let hosted = Hosted::new(
            HashMap::from([NAME, TERMS, SETTLEMENT].map(|name| (name, pool.clone()))),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec!["orders.view"],
        };
        let call = Call {
            caller: Some(caller),
            params: rule.params(&rule.path.replace("{id}", "pay_1")),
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
            let told = answered(rule, "orderId=ord_1").await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            assert!(told.is_err(), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn orders_that_are_not_named_are_refused_without_the_database() {
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.path == ORDER_INPUTS).unwrap();
        for query in ["", "orderIds=%20,", "orderId=%20"] {
            let refused = answered(rule, query).await.unwrap();
            assert_eq!(refused.status, StatusCode::NOT_FOUND, "{query}");
            assert_eq!(refused.body["error"]["code"], "validation_failed");
        }
    }
}
