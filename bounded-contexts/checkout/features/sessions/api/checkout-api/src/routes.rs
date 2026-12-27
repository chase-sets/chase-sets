//! The routes themselves: who may call each, and the read behind it. The route files of the Sell List,
//! of sessions and of command attempts.

use crate::{
    NAME,
    attempts::{self, ANONYMOUS, ENTRY, SELL_LIST},
    offer_match, payments, sell_list,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Setting, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::{Method, StatusCode};
use std::sync::Arc;

const LIST: &str = "/api/marketplace/account/sell-list";
const READINESS: &str = "/api/marketplace/account/sell-list/payout-readiness";
const ADDRESSES: &str = "/api/marketplace/account/sell-list/ship-from-addresses";
const MATCH: &str = "/api/marketplace/account/sell-list/offer-matches/{offerId}";
const GUEST_LIST: &str = "/api/marketplace/guest/sell-list";
const SUMMARY: &str = "/api/marketplace/account/checkout-payment-summaries/{paymentId}";
const CONFIRMATION: &str =
    "/api/marketplace/account/checkout-sessions/{sessionId}/payment-confirmation";
const SAVED: &str = "/api/marketplace/account/checkout-payment-affordances";
const ATTEMPT: &str = "/api/marketplace/account/command-attempts/{attemptId}";
const GUEST_ATTEMPT: &str = "/api/marketplace/guest/command-attempts/{attemptId}";

const PUBLISHABLE_KEY: &str = "STRIPE_PUBLISHABLE_KEY";

pub(crate) const SIGNED_OUT: &str = "Authentication required.";
pub(crate) const NOT_A_SELLER: &str = "Sell List review requires a seller account.";
pub(crate) const FORBIDDEN: &str = "Forbidden.";
/// What a buyer without an account may do, who has a session all the same.
pub(crate) const GUEST: &str = "guest-checkout.manage";

pub(crate) const LIST_OWNER: &str = "x-checkout-anonymous-sell-list-id";
pub(crate) const CART_OWNER: &str = "x-checkout-anonymous-cart-id";

/// A read for whoever is signed in. A route that refuses a guest does so itself, because no rule asks
/// for a permission to be missing.
const fn signed_in(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::SignedIn,
        refusals: Refusals {
            signed_out: Some(SIGNED_OUT),
            forbidden: None,
        },
        waits,
    }
}

const fn guest(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Open,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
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
            signed_in(
                LIST,
                Waits::On(&[
                    "checkout.sell-list-projection",
                    "checkout-marketplace-listing-options-projection",
                    "checkout-inventory-supply-projection",
                    "checkout-seller-accounts-projection",
                ]),
            ),
            signed_in(READINESS, Waits::All),
            signed_in(ADDRESSES, Waits::All),
            signed_in(MATCH, Waits::All),
            guest(GUEST_LIST, Waits::On(&["checkout.sell-list-projection"])),
            signed_in(SUMMARY, Waits::All),
            signed_in(CONFIRMATION, Waits::All),
            signed_in(SAVED, Waits::All),
            signed_in(ATTEMPT, Waits::All),
            guest(GUEST_ATTEMPT, Waits::All),
        ],
        relayed: &[],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "checkout.cart-projection": "checkout" "v1";
            "checkout.offer-standing-projection": "marketplace" "v1";
            "checkout.sell-list-projection": "marketplace" "v3", "settlement" "v1", "checkout" "v1";
            "checkout.session-projection": "checkout" "v1";
            "checkout-catalog-item-projection": "catalog" "v1";
            "checkout-marketplace-listing-options-projection": "marketplace" "v2", "ordering" "v1", "catalog" "v1";
            "checkout-catalog-picture-projection": "catalog" "v1";
            "checkout-inventory-supply-projection": "inventory" "v1";
            "checkout-seller-accounts-projection": "marketplace" "v2", "identity" "v2";
            "checkout.payment-summary-projection": "payments" "v1";
            "checkout.payment-affordance-projection": "payments" "v1";
        },
    },
    reads: &[],
    settings: &[Setting {
        name: PUBLISHABLE_KEY,
        is_needed: true,
    }],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    publishable_key: Option<String>,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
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
        let db = &self.db;
        match rule.path {
            GUEST_LIST => return sell_list::guest(db, owner(&call, LIST_OWNER).as_deref()).await,
            GUEST_ATTEMPT => {
                let Some(owner) = attempt_owner(&call) else {
                    let code = "anonymous_cart_required";
                    return Ok(Answer::error(StatusCode::BAD_REQUEST, code, SIGNED_OUT));
                };
                let attempt = call.params.get("attemptId");
                return attempts::lookup(db, &owner, attempt, &call.query).await;
            }
            _ => {}
        }
        let caller = call.signed_in()?;
        if caller.may(GUEST)
            && let Some(message) = refused_to_a_guest(rule.path, call.query.get("kind"))
        {
            let code = "authorization_forbidden";
            return Ok(Answer::error(StatusCode::FORBIDDEN, code, message));
        }
        let account = &caller.account_id;
        let named = |name| call.params.get(name);
        match rule.path {
            LIST => sell_list::account(db, account).await,
            READINESS => sell_list::payout_readiness(db, account).await,
            ADDRESSES => sell_list::ship_from_addresses(db, account).await,
            MATCH => offer_match::read(db, account, named("offerId")).await,
            SUMMARY => payments::summary(db, account, named("paymentId")).await,
            CONFIRMATION => {
                let key = self.publishable_key.as_deref();
                payments::confirmation(db, key, account, named("sessionId")).await
            }
            SAVED => payments::saved(db, account).await,
            ATTEMPT => attempts::lookup(db, account, named("attemptId"), &call.query).await,
            _ => Err(unhandled()),
        }
    }
}

/// What a guest is told on a route that is not for guests. One may look up the entry it sent itself.
fn refused_to_a_guest(path: &str, kind: Option<&str>) -> Option<&'static str> {
    match path {
        LIST | READINESS | ADDRESSES | MATCH => Some(NOT_A_SELLER),
        ATTEMPT if kind != Some(ENTRY) => Some(FORBIDDEN),
        _ => None,
    }
}

/// The owner is named by the header of the list the command was for.
fn attempt_owner(call: &Call) -> Option<String> {
    let kind = call.query.get("kind").unwrap_or_default();
    let is_list = kind.starts_with(SELL_LIST);
    owner(call, if is_list { LIST_OWNER } else { CART_OWNER })
}

/// Whose list or cart it is, as somebody without an account says.
fn owner(call: &Call, header: &str) -> Option<String> {
    let named = call.header(header)?;
    let owner = js::trim(&named);
    owner.starts_with(ANONYMOUS).then(|| owner.to_owned())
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

    const ATTEMPT_ID: &str = "attempt_0123456789-ABCDEF";

    /// What a route answers over a database that never does.
    async fn answered(
        rule: &'static Rule,
        permissions: &[&'static str],
        kind: &str,
        owner: Option<(&'static str, &'static str)>,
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
            account_id: "acc_1".into(),
            permissions: permissions.to_vec(),
        };
        let mut headers = HeaderMap::new();
        if let Some((name, value)) = owner {
            headers.insert(name, HeaderValue::from_static(value));
        }
        let query = format!("kind={kind}&target=session&requestHash={}", "a".repeat(64));
        let call = Call {
            caller: Some(caller),
            params: rule.params(&rule.path.replace("{attemptId}", ATTEMPT_ID)),
            query: Query::parse(Some(&query)),
            headers,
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
            let header = if rule.path == GUEST_LIST {
                LIST_OWNER
            } else {
                CART_OWNER
            };
            let told = answered(rule, &[], "cart.commands", Some((header, " anon_1"))).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            assert!(told.is_err(), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn a_guest_pays_and_looks_up_its_own_entry_and_no_more() {
        for (path, kind, message) in [
            (LIST, "", Some(NOT_A_SELLER)),
            (READINESS, "", Some(NOT_A_SELLER)),
            (ADDRESSES, "", Some(NOT_A_SELLER)),
            (MATCH, "", Some(NOT_A_SELLER)),
            (SUMMARY, "", None),
            (CONFIRMATION, "", None),
            (SAVED, "", None),
            (ATTEMPT, "cart.commands", Some(FORBIDDEN)),
            (ATTEMPT, ENTRY, None),
        ] {
            let told = answered(rule(path), &[GUEST], kind, None).await;
            let refused = told.ok().map(|told| {
                assert_eq!(told.status, StatusCode::FORBIDDEN, "{path}");
                told.body["error"]["message"].clone()
            });
            assert_eq!(refused, message.map(Into::into), "{path} {kind}");
        }
    }

    #[tokio::test]
    async fn a_list_without_an_owner_is_empty_and_an_attempt_without_one_is_refused() {
        for owner in [
            None,
            Some((LIST_OWNER, "acc_1")),
            Some((CART_OWNER, "anon_1")),
        ] {
            let told = answered(rule(GUEST_LIST), &[], "", owner).await.unwrap();
            assert_eq!(told.body.to_string(), r#"{"items":[],"count":0}"#);
        }
        for (kind, owner) in [
            ("cart.commands", None),
            ("cart.commands", Some((LIST_OWNER, "anon_1"))),
            ("sell-list-line", Some((CART_OWNER, "anon_1"))),
            ("sell-list-line", Some((LIST_OWNER, "acc_1"))),
        ] {
            let told = answered(rule(GUEST_ATTEMPT), &[], kind, owner)
                .await
                .unwrap();
            assert_eq!(told.status, StatusCode::BAD_REQUEST, "{kind}");
            assert_eq!(told.body["error"]["code"], "anonymous_cart_required");
        }
    }
}
