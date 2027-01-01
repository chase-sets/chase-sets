//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files of
//! the two features it mounts.

use crate::{
    NAME, cancel,
    changes::{self, Maker, Stop},
    checkout, cleanup,
    orders::{self, Side},
    postage, postage_changes,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection,
    Reaction, Reader, Refusals, Relayed, Rule, Setting, Subscription, Waits,
    launch::{self, Checkout},
};
use chase_sets_event_store::{Pool, room};
use chase_sets_marketplace_public_gallery::{
    Base, CATALOG_BASE, ENVIRONMENT, PHOTO_BASE, PHOTO_STORAGE, PROFILE,
};
use http::{Method, StatusCode};
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) const PURCHASES: &str = "/api/marketplace/account/purchases";
const ACCEPTED_OFFERS: &str = "/api/marketplace/account/purchases/accepted-offers";
const PREVIEW: &str = "/api/marketplace/account/purchases/checkout/preview";
const CONFIRM: &str = "/api/marketplace/account/purchases/checkout";
const CHECKOUT_ORDERS: &str = "/api/marketplace/account/purchases/checkout/orders";
pub(crate) const PURCHASE: &str = "/api/marketplace/account/purchases/{id}";
const CANCEL_PURCHASE: &str = "/api/marketplace/account/purchases/{id}/cancel";
const CLEANUP: &str = "/api/marketplace/account/purchases/{id}/cleanup-authority";
pub(crate) const SALES: &str = "/api/marketplace/account/sales";
const ORDER_CAPACITY: &str = "/api/marketplace/account/sales/order-capacity";
pub(crate) const SALE: &str = "/api/marketplace/account/sales/{id}";
const CANCEL_SALE: &str = "/api/marketplace/account/sales/{id}/cancel";
pub(crate) const POLICIES: &str = "/api/marketplace/admin/postage-policies";
const ACTIVE_POLICY: &str = "/api/marketplace/admin/postage-policies/active";
pub(crate) const POLICY_PREVIEW: &str = "/api/marketplace/admin/postage-policies/preview";
pub(crate) const POLICY: &str = "/api/marketplace/admin/postage-policies/{id}";
pub(crate) const ACTIVATE: &str = "/api/marketplace/admin/postage-policies/{id}/activate";
pub(crate) const CLONE: &str = "/api/marketplace/admin/postage-policies/{id}/clone";
pub(crate) const RETIRE: &str = "/api/marketplace/admin/postage-policies/{id}/retire";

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
    rule(Method::GET, path, access, waits)
}

/// A change looks at what is stored itself, so it waits for nothing.
const fn change(method: Method, path: &'static str, access: Access) -> Rule {
    rule(method, path, access, Waits::None)
}

const fn rule(method: Method, path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method,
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
const CANCELS: Access = Access::Permission("orders.manage");
const OPERATOR: Access = Access::Permission("postage-policies.view");
const MANAGER: Access = Access::Permission("postage-policies.manage");

const fn relayed(path: &'static str) -> Relayed {
    Relayed {
        method: Method::GET,
        path,
        asked: None,
    }
}

/// What a confirm names an evidence window by. Nothing opens those any more, and a checkout that names one must
/// not become an ordinary sale.
const WINDOW: [&str; 2] = ["x-evidence-window-id", "x-evidence-window-sub-invocation"];

pub(crate) const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

pub(crate) const DEPLOYMENT: &str = "DEPLOYMENT_ENVIRONMENT";
pub(crate) const TAX_QUOTES: &str = "TAX_PROVIDER_BACKED_QUOTES_REQUIRED";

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
            read(CHECKOUT_ORDERS, Access::SignedIn, Waits::All),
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
            // It stores nothing, and looks only at whole histories.
            change(Method::POST, CLEANUP, ORDERS),
            change(Method::POST, CANCEL_PURCHASE, CANCELS),
            change(Method::POST, CANCEL_SALE, CANCELS),
            change(Method::POST, PREVIEW, Access::SignedIn),
            change(Method::POST, CONFIRM, Access::SignedIn),
            change(Method::POST, POLICY_PREVIEW, MANAGER),
            change(Method::POST, POLICIES, MANAGER),
            change(Method::PUT, POLICY, MANAGER),
            change(Method::POST, ACTIVATE, MANAGER),
            change(Method::POST, CLONE, MANAGER),
            change(Method::POST, RETIRE, MANAGER),
        ],
        // Fulfillment's, on the same prefix.
        relayed: &[
            relayed("/api/marketplace/account/sales/channel-shipping-preferences"),
            relayed("/api/marketplace/account/sales/shipments"),
        ],
        // In the order the TypeScript API reports them.
        projections: projections! {
            "ordering-postage-policy-projection": "ordering" "v1";
            "ordering-order-projection": "ordering" "v1";
            "ordering-order-transactional-email-projection": "ordering" "v1";
            "platform-policy-document-projection": "ordering" "v1";
            "ordering-account-projection": "identity" "v1";
            "ordering-marketplace-supply-input-projection": "catalog" "v1", "marketplace" "v3";
            "ordering-catalog-card-variant-projection": "catalog" "v1";
            "ordering-inventory-supply-input-projection": "inventory" "v1";
            "ordering-inventory-reservation-outcomes": "inventory" "v1";
            "ordering-marketplace-offer-acceptance": "marketplace" "v4";
            "ordering-unfinished-offer-batch": "checkout" "v1";
            "ordering-listing-quantity-reaction": "marketplace" "v1", "ordering" "v1";
            "ordering-payment-capture": "payments" "v1";
            "ordering-support-cancellation": "platform-operations" "v1";
            "ordering-order-review-opportunity-projection":
                "fulfillment" "v2", "marketplace" "v2", "ordering" "v2", "platform-operations" "v2";
            "ordering-fulfillment-cancellation-inputs": "fulfillment" "v1";
            "ordering-order-money-timeline-projection":
                "payments" "v1", "platform-operations" "v1", "settlement" "v1";
            "ordering-order-payment-dispute-projection": "payments" "v1";
        },
    },
    // The reaction's events are Marketplace's. A checkout's holds are Checkout's, and the fee of an
    // authenticity check is a policy of Commercial Terms. Inventory says what became of an order's stock.
    // The others only for the waits, which look there for the events of a change that Ordering handles.
    reads: &[
        "marketplace",
        "checkout",
        "commercial-terms",
        "inventory",
        "fulfillment",
        "catalog",
        "payments",
        "settlement",
    ],
    settings: &[
        optional(PHOTO_BASE),
        optional(PHOTO_STORAGE),
        optional(ENVIRONMENT),
        optional(CATALOG_BASE),
        optional(PROFILE),
        optional(DEPLOYMENT),
        optional(TAX_QUOTES),
        // Without it nobody could tell whether a buyer may go on.
        Setting {
            name: launch::CLOSED,
            is_needed: true,
        },
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    ordering: Pool,
    inventory: Pool,
    sources: checkout::Sources,
    checkout: Checkout,
    photos: Option<Base>,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            ordering: hosted.database(NAME),
            inventory: hosted.database("inventory"),
            sources: sources(hosted),
            checkout: Checkout::told(hosted.setting(launch::CLOSED)),
            photos: Base::configured(|name| hosted.setting(name)),
        }
    }
}

/// Where a checkout is read from, for a route here and for whoever asks as Checkout does.
pub(crate) fn sources(hosted: &Hosted) -> checkout::Sources {
    checkout::Sources {
        ordering: hosted.database(NAME),
        checkout: hosted.database("checkout"),
        terms: hosted.database("commercial-terms"),
        needs_tax_quotes: needs_tax_quotes(|name| hosted.setting(name)),
    }
}

/// `createTaxQuoteHostPort`. An environment that has no name is taken for production.
fn needs_tax_quotes<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> bool {
    let said = |name| setting(name).map(|said| said.trim().to_lowercase());
    let is_required =
        said(TAX_QUOTES).is_some_and(|said| ["1", "true", "yes", "on"].contains(&&*said));
    is_required && said(DEPLOYMENT).is_none_or(|said| said.is_empty() || said == "production")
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
            if [PREVIEW, CONFIRM].contains(&rule.path)
                && let Some(refused) = self.checkout.refusal()
            {
                let role = acting.map(|acting| acting.role_key).unwrap_or_default();
                tracing::info!(
                    r#type = launch::REFUSAL,
                    route = rule.path,
                    method = %rule.method,
                    actorKind = role,
                    "{}",
                    launch::REFUSAL
                );
                return Ok(refused);
            }
            if rule.method == Method::GET {
                self.read(rule, call).await
            } else {
                self.change(rule, call).await
            }
        })
    }
}

impl Routes {
    async fn read(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let (db, query) = (&self.ordering, &call.query);
        let (caller, id) = (call.signed_in()?, call.params.get("id"));
        let account = &caller.account_id;
        let order = |side| orders::single(db, self.photos.as_ref(), side, caller, id);
        match rule.path {
            PURCHASES => orders::list(db, Side::Buyer, account, query).await,
            ACCEPTED_OFFERS => orders::accepted_offers(db, account, query.get("offerIds")).await,
            CHECKOUT_ORDERS => {
                let orders = checkout::orders(db, query, account).await;
                orders.or_else(Stop::answer)
            }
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

    async fn change(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        let maker = Maker::new(&caller, call.trace, call.commits);
        let (db, id, maker) = (&self.ordering, call.params.get("id"), &maker);
        // What a body that is not JSON is taken for, where it does not fail. A checkout refuses null, and a
        // cancelled order has no body to read.
        let otherwise = match rule.path {
            ACTIVATE | CLONE | RETIRE => Some(json!({})),
            PREVIEW | CONFIRM | CLEANUP => Some(Value::Null),
            _ => None,
        };
        let names_window = WINDOW.iter().any(|name| call.headers.contains_key(*name));
        let body = async { changes::read(call.body, otherwise).await };
        let made = async {
            match rule.path {
                CLEANUP => {
                    // It only reads.
                    room::changes_only_databases();
                    let asked = cleanup::Asked {
                        order: id,
                        buyer: &caller.account_id,
                        tenant: &caller.tenant_id,
                    };
                    cleanup::observe(db, &self.inventory, &asked, body.await).await
                }
                CANCEL_PURCHASE => cancel::cancel(db, Side::Buyer, id, maker).await,
                CANCEL_SALE => cancel::cancel(db, Side::Seller, id, maker).await,
                PREVIEW => {
                    let body = body.await?;
                    let preview = checkout::preview(&self.sources, &body, maker.account());
                    preview.await.map(Answer::ok)
                }
                CONFIRM => {
                    let may = |permission| caller.permissions.contains(&permission);
                    let is_guest = !may("orders.manage") && may("guest-checkout.manage");
                    let body = body.await?;
                    // What is no object is told first, and what is in one is not looked at.
                    if names_window && body.is_object() {
                        let code = "evidence-window-source-failed";
                        return Ok(Answer::refused(StatusCode::CONFLICT, code, None));
                    }
                    checkout::confirm(&self.sources, &body, is_guest, maker).await
                }
                POLICY_PREVIEW => postage_changes::preview(&body.await?),
                POLICIES => postage_changes::create(db, &body.await?, maker).await,
                POLICY => postage_changes::revise(db, id, &body.await?, maker).await,
                ACTIVATE => postage_changes::activate(db, id, &body.await?, maker).await,
                CLONE => postage_changes::copy(db, id, &body.await?, maker).await,
                RETIRE => postage_changes::retire(db, id, &body.await?, maker).await,
                _ => Err(unhandled().into()),
            }
        };
        let told = match rule.path {
            CANCEL_PURCHASE | CANCEL_SALE | PREVIEW | CONFIRM => Stop::answer,
            _ => Stop::answer_as_it_is,
        };
        made.await.or_else(told)
    }
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query};
    use http::{HeaderMap, HeaderValue};
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        asked(rule, query, "").await
    }

    async fn asked(rule: &'static Rule, query: &str, body: &'static str) -> Result<Answer, Failed> {
        asked_while(Some("false"), rule, query, body).await
    }

    async fn asked_while(
        closed: Option<&str>,
        rule: &'static Rule,
        query: &str,
        body: &'static str,
    ) -> Result<Answer, Failed> {
        asked_with(HeaderMap::new(), closed, rule, query, body).await
    }

    async fn asked_with(
        headers: HeaderMap,
        closed: Option<&str>,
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
                [NAME, "checkout", "commercial-terms", "inventory"]
                    .map(|name| (name, pool.clone())),
            ),
            closed
                .map(|said| (launch::CLOSED, said.to_owned()))
                .into_iter()
                .collect(),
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
            params: rule.params(&rule.path.replace("{id}", "ord_1")),
            query: Query::parse(Some(query)),
            headers,
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules
            .find(|rule| rule.path == path && rule.method == Method::GET)
            .unwrap()
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        let body = r#"{
            "checkoutSessionId": "chk_1", "sourceType": "buy-now", "lines": [{ "quantity": 1 }],
            "label": "Winter", "policyVersion": "v1", "maxLetterUnits": 1,
            "maxLetterWeightOunces": 1, "maxLetterThicknessInches": 1
        }"#;
        for rule in CONTEXT.mount.rules {
            let told = asked(rule, "offerIds=ofr_1&sourceType=buy-now", body).await;
            assert_ne!(told, Err(unhandled()), "{} {}", rule.method, rule.path);
            // A preview is worked out from the request alone, and what is no time is refused.
            let is_told = [POLICY_PREVIEW, CLEANUP].contains(&rule.path);
            assert_eq!(told.is_ok(), is_told, "{} {}", rule.method, rule.path);
        }
    }

    #[tokio::test]
    async fn a_change_is_read_before_the_database_is_asked() {
        let changes = CONTEXT.mount.rules.iter();
        let changes = changes.filter(|rule| rule.access == MANAGER);
        let mut seen = 0;
        for rule in changes {
            seen += 1;
            let told = asked(rule, "", "null").await.unwrap();
            assert_eq!(told.status, StatusCode::BAD_REQUEST, "{}", rule.path);
            assert_eq!(told.body["error"]["code"], "validation_failed");
            let told = asked(rule, "", "{").await;
            let unread = Err(Failed("a body that is not JSON".into()));
            let is_empty = [ACTIVATE, CLONE, RETIRE].contains(&rule.path);
            assert_eq!(told == unread, !is_empty, "{}", rule.path);
        }
        assert_eq!(seen, 6);
    }

    #[tokio::test]
    async fn a_checkout_that_is_no_object_is_refused_without_the_database() {
        for path in [PREVIEW, CONFIRM] {
            let mut rules = CONTEXT.mount.rules.iter();
            let rule = rules.find(|rule| rule.path == path).unwrap();
            for body in ["", "{", "null", "7", "\"chk_1\"", "[]"] {
                let refused = asked(rule, "", body).await.unwrap();
                assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {body}");
                let told = &refused.body["error"];
                assert_eq!(told["code"], "validation_failed", "{path} {body}");
                assert_eq!(told["message"], checkout::NO_OBJECT, "{path} {body}");
            }
        }
    }

    #[tokio::test]
    async fn a_checkout_that_names_an_evidence_window_is_refused_without_the_database() {
        let object = r#"{ "sourceType": "nothing known", "lines": 7 }"#;
        let conflict = json!({ "error": { "code": "evidence-window-source-failed" } });
        for (names, value) in [
            (&WINDOW[..], "2a"),
            (&WINDOW[..1], "2a"),
            (&WINDOW[1..], "2a"),
            (&WINDOW[..], ""),
        ] {
            let headers = names.iter();
            let headers =
                headers.map(|name| ((*name).parse().unwrap(), HeaderValue::from_static(value)));
            let headers: HeaderMap = headers.collect();
            for (path, body, is_conflict) in [
                (CONFIRM, object, true),
                (CONFIRM, "{}", true),
                (CONFIRM, "[]", false),
                (CONFIRM, "{", false),
                (PREVIEW, object, false),
            ] {
                let mut rules = CONTEXT.mount.rules.iter();
                let rule = rules.find(|rule| rule.path == path).unwrap();
                let told = asked_with(headers.clone(), Some("false"), rule, "", body).await;
                let told = told.unwrap();
                let status = if is_conflict {
                    StatusCode::CONFLICT
                } else {
                    StatusCode::BAD_REQUEST
                };
                assert_eq!(told.status, status, "{path} {names:?} {value:?} {body}");
                assert_eq!(
                    told.body == conflict,
                    is_conflict,
                    "{path} {names:?} {body}"
                );
                let told = asked_with(headers.clone(), None, rule, "", body).await;
                assert_eq!(
                    told.ok(),
                    Checkout::Closed.refusal(),
                    "{path} {names:?} {body}"
                );
            }
        }
    }

    #[tokio::test]
    async fn nobody_checks_out_while_checkout_is_closed() {
        for (closed, is_open) in [(None, false), (Some("true"), false), (Some("off"), true)] {
            for rule in CONTEXT.mount.rules {
                // The refusal comes before the body is read, so what it says does not matter.
                let told = asked_while(closed, rule, "", "{").await;
                let is_refused = told.ok() == Checkout::Closed.refusal();
                let is_checkout = [PREVIEW, CONFIRM].contains(&rule.path);
                let (method, path) = (&rule.method, rule.path);
                assert_eq!(
                    is_refused,
                    is_checkout && !is_open,
                    "{method} {path} {closed:?}"
                );
            }
        }
    }

    /// What cannot be read is no permission to take the stock for given back.
    #[tokio::test]
    async fn stock_nobody_can_read_of_is_not_told_as_given_back() {
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.path == CLEANUP).unwrap();
        for (body, status) in [
            ("{", StatusCode::BAD_REQUEST),
            ("{}", StatusCode::BAD_REQUEST),
            (
                r#"{"windowOpenedAt":"2026-08-01T00:00:00Z"}"#,
                StatusCode::CONFLICT,
            ),
        ] {
            let told = asked(rule, "", body).await.unwrap();
            assert_eq!(told.status, status, "{body}");
        }
    }

    #[test]
    fn tax_is_quoted_only_where_production_says_so() {
        let needs = |deployment: Option<&'static str>, required: Option<&'static str>| {
            needs_tax_quotes(|name| {
                if name == TAX_QUOTES {
                    required
                } else {
                    deployment
                }
            })
        };
        assert!(needs(Some("production"), Some(" TRUE ")) && needs(None, Some("1")));
        assert!(!needs(Some("staging"), Some("true")));
        assert!(!needs(Some("production"), Some("false")) && !needs(Some("production"), None));
    }

    #[tokio::test]
    async fn a_checkout_is_asked_about_by_what_it_sells() {
        for query in ["", "sourceType=cart", "sourceType=offer-acceptance"] {
            let refused = answered(rule(CHECKOUT_ORDERS), query).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{query}");
            let told = &refused.body["error"]["message"];
            assert_eq!(
                told,
                "Ordering checkout source must be cart-checkout or buy-now."
            );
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
