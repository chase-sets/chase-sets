//! The routes themselves: who may call each, and the read behind it. The route files of the cart, of
//! the Sell List, of sessions and of command attempts.

use crate::{
    NAME,
    attempts::{self, ENTRY, SELL_LIST},
    cart,
    cart_attempt::Buyer,
    cart_commands::{self, Way},
    cart_merge,
    confirm::{self, Confirming},
    found, list_change,
    list_checkout::{self, Seller},
    list_confirm, list_confirmation, list_merge,
    list_review::{self, Reviewer},
    list_screen, offer_match,
    others::{AskedRoutes, Others},
    payments,
    readiness::Decisions,
    sell_list, session_address, session_cancel,
    session_change::{self, Chooser},
    session_entry::{self, Entry, Source},
    session_preview, session_start,
    session_state::{NOT_FOUND, Stop},
    sessions,
    signals::{Actor, Signals},
    support,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asker, Body, Call, Caller, Commits, Context,
    Failed, Hosted, Limit, Limiter, Limits, Mount, Projection, Refusals, Rule, Setting,
    Subscription, TRUSTED, Waits, coerce,
    launch::{self, Checkout},
    nearest_address, receipt_of,
    sites::{MARKETPLACE, TRUSTS_PROXY},
};
use chase_sets_easypost::{EasyPost, Mode};
use chase_sets_event_store::{self as store, Pool, room::changes_only_databases};
use chase_sets_marketplace_api::for_checkout::{self as sales, Asking};
use chase_sets_ordering_api::for_checkout;
use chase_sets_projection_runner::js;
use http::{Method, StatusCode};
use serde_json::json;
use std::sync::Arc;

pub(crate) const CART: &str = "/api/marketplace/account/cart";
const CART_READINESS: &str = "/api/marketplace/account/cart/readiness";
/// The cart, with what it costs delivered.
const QUOTE: &str = "/api/marketplace/account/cart/delivered-quote";
const GUEST_CART: &str = "/api/marketplace/guest/cart";
const GUEST_CART_READINESS: &str = "/api/marketplace/guest/cart/readiness";
const CART_BULK: &str = "/api/marketplace/account/cart/bulk";
pub(crate) const CART_COMMANDS: &str = "/api/marketplace/account/cart/commands";
const CART_QUANTITY: &str = "/api/marketplace/account/cart/{lineId}/quantity";
const CART_FULFILLMENT: &str = "/api/marketplace/account/cart/{lineId}/fulfillment";
pub(crate) const CART_REMOVE: &str = "/api/marketplace/account/cart/{lineId}/remove";
const GUEST_CART_BULK: &str = "/api/marketplace/guest/cart/bulk";
const GUEST_CART_COMMANDS: &str = "/api/marketplace/guest/cart/commands";
const GUEST_CART_QUANTITY: &str = "/api/marketplace/guest/cart/{lineId}/quantity";
const GUEST_CART_FULFILLMENT: &str = "/api/marketplace/guest/cart/{lineId}/fulfillment";
const GUEST_CART_REMOVE: &str = "/api/marketplace/guest/cart/{lineId}/remove";
const GUEST_CART_MERGE: &str = "/api/marketplace/guest/cart/merge-to-account";
const LIST: &str = "/api/marketplace/account/sell-list";
const READINESS: &str = "/api/marketplace/account/sell-list/payout-readiness";
const ADDRESSES: &str = "/api/marketplace/account/sell-list/ship-from-addresses";
const MATCH: &str = "/api/marketplace/account/sell-list/offer-matches/{offerId}";
/// What the list comes to: each line with its terms, and whether it can be confirmed.
const REVIEW: &str = "/api/marketplace/account/sell-list/composite-review";
const GUEST_REVIEW: &str = "/api/marketplace/guest/sell-list/composite-review";
/// Whether the list can be sold as its seller decided, and what they reviewed and are about to confirm.
const LIST_READINESS: &str = "/api/marketplace/account/sell-list/readiness";
/// What a seller reviewed is sold.
const CONFIRM: &str = "/api/marketplace/account/sell-list/confirm";
const GUEST_LIST_READINESS: &str = "/api/marketplace/guest/sell-list/readiness";
const GUEST_LIST: &str = "/api/marketplace/guest/sell-list";
const LIST_COMMANDS: &str = "/api/marketplace/account/sell-list/commands";
const LIST_REMOVE: &str = "/api/marketplace/account/sell-list/{lineId}/remove";
const GUEST_LIST_COMMANDS: &str = "/api/marketplace/guest/sell-list/commands";
const GUEST_LIST_REMOVE: &str = "/api/marketplace/guest/sell-list/{lineId}/remove";
const GUEST_LIST_MERGE: &str = "/api/marketplace/guest/sell-list/merge-to-account";
const CONFIRMED: &str = "/api/marketplace/account/sell-list/confirmations/{confirmationId}";
const SUMMARY: &str = "/api/marketplace/account/checkout-payment-summaries/{paymentId}";
const CONFIRMATION: &str =
    "/api/marketplace/account/checkout-sessions/{sessionId}/payment-confirmation";
const SESSION: &str = "/api/marketplace/account/checkout-sessions/{sessionId}";
const SHIPPING: &str = "/api/marketplace/account/checkout-sessions/{sessionId}/shipping-option";
pub(crate) const DESTINATION: &str =
    "/api/marketplace/account/checkout-sessions/{sessionId}/shipping-address";
const AUTHENTICITY: &str =
    "/api/marketplace/account/checkout-sessions/{sessionId}/authenticity-check-opt-in";
const GOAL: &str = "/api/marketplace/account/checkout-sessions/{sessionId}/optimization-goal";
const PREVIEW: &str = "/api/marketplace/account/checkout-sessions/{sessionId}/fulfillment-preview";
pub(crate) const CANCEL: &str = "/api/marketplace/account/checkout-sessions/{sessionId}/cancel";
const CONFIRM_SESSION: &str = "/api/marketplace/account/checkout-sessions/{sessionId}/confirm";
/// The change that has Payments ask Stripe. The host answers it when it has an account there, and leaves it to the
/// TypeScript API otherwise.
pub const ASKING_STRIPE: &[(Method, &str)] = &[(Method::POST, CONFIRM_SESSION)];
/// Where a session begins, and every change of one is below.
const SESSIONS: &str = "/api/marketplace/account/checkout-sessions";
const SUPPORT: &str = "/api/marketplace/support/checkout-references/{supportReference}";
const SAVED: &str = "/api/marketplace/account/checkout-payment-affordances";
const ATTEMPT: &str = "/api/marketplace/account/command-attempts/{attemptId}";
const GUEST_ATTEMPT: &str = "/api/marketplace/guest/command-attempts/{attemptId}";

const PUBLISHABLE_KEY: &str = "STRIPE_PUBLISHABLE_KEY";

pub(crate) const SIGNED_OUT: &str = "Authentication required.";
pub(crate) const NOT_A_SELLER: &str = "Sell List review requires a seller account.";
pub(crate) const FORBIDDEN: &str = "Forbidden.";
pub(crate) const TOO_OFTEN: &str =
    "Too many anonymous Buy Cart requests. Wait a few minutes and try again.";
pub(crate) const LISTED_TOO_OFTEN: &str =
    "Too many anonymous Sell List requests. Wait a few minutes and try again.";
/// Every way a guest's cart can grow. The rule is a guest's Sell List's too, which is counted apart.
pub(crate) const CAPTURES: &str = "checkout.anonymous-rail-capture";
pub(crate) const MOST_CAPTURES: Limit = Limit {
    max: 30,
    window_ms: 10 * 60 * 1_000,
    disabled: false,
};
/// Who changes a cart that nobody signed in for: `createGuestCartContext`.
pub(crate) const GUEST_TENANT: &str = "tnt_identity";
pub(crate) const GUEST_USER: &str = "usr_guest_checkout";
pub(crate) const GUEST_ACCOUNT: &str = "acc_guest_checkout";
/// And a Sell List: `createGuestSellListContext`.
pub(crate) const GUEST_SELLER: &str = "usr_anonymous_sell_list";
pub(crate) const GUEST_SELLER_ACCOUNT: &str = "acc_anonymous_sell_list";
/// What a buyer without an account may do, who has a session all the same.
pub(crate) const GUEST: &str = "guest-checkout.manage";
/// The role of a buyer without an account.
pub(crate) const GUEST_BUYER: &str = "guest-buyer";

/// What an agent needs to change Offers.
pub(crate) const OFFERS: &str = "offers.manage";
pub(crate) const UNREGISTERED: &str = "Register or sign in before submitting an offer.";
pub(crate) const KEYLESS: &str =
    "Start checkout again from the item or your Buy Cart so it is started only once.";

/// Where the key of a checkout that begins may be, besides its body.
pub(crate) const KEYS: [&str; 3] = [
    "idempotency-key",
    "x-idempotency-key",
    "x-checkout-entry-attempt-key",
];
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

/// What a cart shows and is judged by.
const OF_CART: Waits = Waits::On(&[
    "checkout.cart-projection",
    "checkout-marketplace-listing-options-projection",
    "checkout-inventory-supply-projection",
    "checkout-seller-accounts-projection",
]);

/// A request with a body, which waits for nothing.
const fn asked(path: &'static str, access: Access, signed_out: Option<&'static str>) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access,
        refusals: Refusals {
            signed_out,
            forbidden: None,
        },
        waits: Waits::None,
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
            signed_in(CART, OF_CART),
            asked(CART_READINESS, Access::SignedIn, Some(SIGNED_OUT)),
            signed_in(QUOTE, Waits::All),
            guest(GUEST_CART, OF_CART),
            asked(GUEST_CART_READINESS, Access::Open, None),
            asked(CART, Access::SignedIn, Some(SIGNED_OUT)),
            asked(CART_BULK, Access::SignedIn, Some(SIGNED_OUT)),
            asked(CART_COMMANDS, Access::SignedIn, Some(SIGNED_OUT)),
            asked(CART_QUANTITY, Access::SignedIn, Some(SIGNED_OUT)),
            asked(CART_FULFILLMENT, Access::SignedIn, Some(SIGNED_OUT)),
            asked(CART_REMOVE, Access::SignedIn, Some(SIGNED_OUT)),
            // Whoever is signed in is recorded as who changed it.
            asked(GUEST_CART, Access::Optional, None),
            asked(GUEST_CART_BULK, Access::Optional, None),
            asked(GUEST_CART_COMMANDS, Access::Optional, None),
            asked(GUEST_CART_QUANTITY, Access::Optional, None),
            asked(GUEST_CART_FULFILLMENT, Access::Optional, None),
            asked(GUEST_CART_REMOVE, Access::Optional, None),
            asked(GUEST_CART_MERGE, Access::SignedIn, Some(SIGNED_OUT)),
            signed_in(
                LIST,
                Waits::On(&[
                    "checkout.sell-list-projection",
                    "checkout-marketplace-listing-options-projection",
                    "checkout-inventory-supply-projection",
                    "checkout-seller-accounts-projection",
                ]),
            ),
            asked(LIST, Access::SignedIn, Some(SIGNED_OUT)),
            asked(LIST_COMMANDS, Access::SignedIn, Some(SIGNED_OUT)),
            asked(LIST_READINESS, Access::SignedIn, Some(SIGNED_OUT)),
            asked(LIST_REMOVE, Access::SignedIn, Some(SIGNED_OUT)),
            asked(CONFIRM, Access::SignedIn, Some(SIGNED_OUT)),
            signed_in(
                REVIEW,
                Waits::On(&[
                    "checkout.sell-list-projection",
                    "checkout.offer-standing-projection",
                    "checkout-marketplace-listing-options-projection",
                    "checkout-seller-accounts-projection",
                    "checkout-inventory-supply-projection",
                    "checkout-catalog-item-projection",
                ]),
            ),
            guest(GUEST_REVIEW, Waits::On(&["checkout.sell-list-projection"])),
            signed_in(READINESS, Waits::All),
            signed_in(ADDRESSES, Waits::All),
            signed_in(MATCH, Waits::All),
            signed_in(CONFIRMED, Waits::On(&["checkout.sell-list-projection"])),
            guest(GUEST_LIST, Waits::On(&["checkout.sell-list-projection"])),
            asked(GUEST_LIST, Access::Optional, None),
            asked(GUEST_LIST_COMMANDS, Access::Optional, None),
            asked(GUEST_LIST_READINESS, Access::Optional, None),
            asked(GUEST_LIST_REMOVE, Access::Optional, None),
            asked(GUEST_LIST_MERGE, Access::SignedIn, Some(SIGNED_OUT)),
            signed_in(SUMMARY, Waits::All),
            signed_in(CONFIRMATION, Waits::All),
            signed_in(SAVED, Waits::All),
            signed_in(SESSION, Waits::On(&["checkout.session-projection"])),
            asked(SESSIONS, Access::SignedIn, Some(SIGNED_OUT)),
            asked(SHIPPING, Access::SignedIn, Some(SIGNED_OUT)),
            asked(DESTINATION, Access::SignedIn, Some(SIGNED_OUT)),
            asked(AUTHENTICITY, Access::SignedIn, Some(SIGNED_OUT)),
            asked(GOAL, Access::SignedIn, Some(SIGNED_OUT)),
            asked(PREVIEW, Access::SignedIn, Some(SIGNED_OUT)),
            asked(CANCEL, Access::SignedIn, Some(SIGNED_OUT)),
            asked(CONFIRM_SESSION, Access::SignedIn, Some(SIGNED_OUT)),
            Rule {
                method: Method::GET,
                path: SUPPORT,
                access: Access::SignedIn,
                refusals: Refusals {
                    signed_out: Some(support::SIGNED_OUT),
                    forbidden: None,
                },
                waits: Waits::All,
            },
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
    // Ordering's preview is made from the first two and Checkout's own, and a hold is let go in the next two.
    // What a sale comes to is Marketplace's to say, by Commercial Terms and who the seller is, and how a
    // seller ships is Fulfillment's. Whether anything is held against one is Settlement's. To accept an offer
    // Marketplace asks Pricing too, and for that or a listing that goes on sale, Channels what may sell elsewhere.
    // The others are read by the routes a confirmation asks (`others::ASKED`), and Auth says whether a guest
    // can be reached.
    reads: &[
        "ordering",
        "commercial-terms",
        "inventory",
        "marketplace",
        "identity",
        "fulfillment",
        "pricing",
        "channels",
        "settlement",
        "payments",
        "control",
        "auth",
        "catalog",
    ],
    settings: &[
        Setting {
            name: PUBLISHABLE_KEY,
            is_needed: true,
        },
        // Without it nobody could tell whether a buyer may go on.
        Setting {
            name: launch::CLOSED,
            is_needed: true,
        },
        optional(for_checkout::SETTINGS[0]),
        optional(for_checkout::SETTINGS[1]),
        EASYPOST_KEY,
        EASYPOST_MODE,
        EASYPOST_BASE,
        // The rest is what the routes are set with that a confirmation asks.
        optional("MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL"),
        optional("MARKETPLACE_LISTING_PHOTO_STORAGE_KIND"),
        optional("DEPLOYMENT_ENVIRONMENT"),
        optional("CATALOG_ASSET_PUBLIC_BASE_URL"),
        optional("CHASE_SETS_RUNTIME_PROFILE"),
        optional("NODE_ENV"),
        optional("CHASE_SETS_OFFER_LIFECYCLE_OPEN"),
        optional("SETTLEMENT_PREPAID_BALANCE_ENABLED"),
        optional("PRODUCTION_WALLET_FUNDING_APPROVED"),
        optional("PRODUCTION_WALLET_FUNDING_REFERENCE"),
        optional("PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST"),
        TRUSTS_PROXY,
        MARKETPLACE,
        optional("CHASE_SETS_RATE_LIMITS_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_IP_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_IP_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_IP_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_DISABLED"),
        optional(sales::SETTINGS[0]),
        optional(sales::SETTINGS[1]),
        optional(sales::SETTINGS[2]),
        optional(sales::SETTINGS[3]),
        optional(sales::SETTINGS[4]),
        optional(sales::SETTINGS[5]),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_CARD_DECLINE_FINGERPRINT_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_CARD_DECLINE_FINGERPRINT_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_CARD_DECLINE_FINGERPRINT_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_DISABLED"),
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

/// Of `reads`, the databases that no read and no wait asks. Only a confirmed Sell List accepts an offer or puts
/// a listing on sale, and only a confirmed checkout makes an offer, for which the platform's own database says
/// whether that is open.
/// No test sees a read that does: whoever adds one takes its database out of this list.
pub const READ_BY_CHANGES: &[&str] = &["channels", "pricing", "control"];

/// The secret key of the account that addresses are checked with. Nothing says it, in an answer or a log.
const EASYPOST_KEY: Setting = optional("EASYPOST_API_KEY");
const EASYPOST_MODE: Setting = optional("EASYPOST_MODE");
const EASYPOST_BASE: Setting = optional("EASYPOST_API_BASE_URL");

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

/// The account the environment names, or None where it names none that can be used.
pub(crate) fn account(hosted: &Hosted) -> Option<EasyPost> {
    let setting = |setting: Setting| hosted.setting(setting.name);
    let mode = Mode::named(setting(EASYPOST_MODE).unwrap_or("test"))?;
    EasyPost::new(setting(EASYPOST_KEY)?, setting(EASYPOST_BASE), mode)
}

struct Routes {
    db: Pool,
    others: Others,
    asked: AskedRoutes,
    /// Who knows whether mail can be delivered to an address, where this host may ask.
    easypost: Option<EasyPost>,
    publishable_key: Option<String>,
    checkout: Checkout,
    signals: Signals,
    captures: Limiter,
    list_captures: Limiter,
    limits: Arc<Limits>,
    /// Whether the headers of the proxy in front say where a request comes from.
    is_trusted: bool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            others: Others::new(hosted),
            asked: AskedRoutes::new(hosted),
            easypost: account(hosted),
            publishable_key: hosted.setting(PUBLISHABLE_KEY).map(str::to_owned),
            checkout: Checkout::told(hosted.setting(launch::CLOSED)),
            signals: Signals::for_service(),
            captures: Limiter::new(CAPTURES, MOST_CAPTURES),
            list_captures: Limiter::new(CAPTURES, MOST_CAPTURES),
            limits: hosted.limits.clone(),
            is_trusted: hosted
                .setting(TRUSTED)
                .is_some_and(|value| value.trim().eq_ignore_ascii_case("true")),
        }
    }
}

impl Answers for Routes {
    /// It waits for its orders to become payable, for up to half a minute.
    fn is_slow(&self, rule: &Rule) -> bool {
        rule.path == CONFIRM_SESSION
    }

    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move { self.handle(rule, call, acting).await })
    }
}

impl Routes {
    async fn handle(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        let db = &self.db;
        // Without room for its rows it is the TypeScript API's to answer. A cart that could not be read for
        // that reason alone must not be told as closed. A confirmation changes more than databases: it stores its
        // preview before Ordering is asked for orders, and Payments records a payment before Stripe is asked to
        // make it. Where neither came first, the one that asks says `changes_elsewhere`. What EasyPost says of an
        // address changes nothing, so it may be asked again.
        if rule.method == Method::POST {
            changes_only_databases();
        }
        if rule.method == Method::POST
            && let Some((way, is_guest)) = way(rule.path)
        {
            return self.changed(way, is_guest, call).await;
        }
        if rule.method == Method::POST
            && let Some((way, is_guest)) = list_way(rule.path)
        {
            return self.list_changed(way, is_guest, call).await;
        }
        if is_closed_with_checkout(rule) {
            return match self.closed(rule, &call, acting.as_ref())? {
                Some(refused) => Ok(refused),
                None if rule.path == SESSIONS => self.entered(call, acting).await,
                None if rule.path == CONFIRM_SESSION => {
                    Box::pin(self.confirmed(call, acting)).await
                }
                None => self.session_changed(rule, call).await,
            };
        }
        match rule.path {
            GUEST_CART => return cart::guest(db, owner(&call, CART_OWNER)).await,
            GUEST_CART_READINESS => {
                let Some(owner) = owner(&call, CART_OWNER) else {
                    return Ok(unnamed());
                };
                return self.judged(&owner, None, Actor::Guest, call.body).await;
            }
            GUEST_LIST_READINESS => return self.list_judged(true, call).await,
            GUEST_LIST => return sell_list::guest(db, owner(&call, LIST_OWNER).as_deref()).await,
            GUEST_REVIEW => {
                let owner = owner(&call, LIST_OWNER);
                return list_review::guest(&self.reviewer(), owner.as_deref()).await;
            }
            GUEST_ATTEMPT => {
                let Some(owner) = attempt_owner(&call) else {
                    return Ok(unnamed());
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
            return Ok(forbidden(message));
        }
        let account = &caller.account_id;
        let named = |name| call.params.get(name);
        if rule.path == SUPPORT {
            if !support::may(caller, acting.as_ref()) {
                return Ok(forbidden(support::FORBIDDEN));
            }
            return support::lookup(db, named("supportReference")).await;
        }
        let actor = actor(acting.as_ref());
        match rule.path {
            CART => cart::account(db, account, owner(&call, CART_OWNER)).await,
            QUOTE => cart::quoted(db, &self.others, caller, owner(&call, CART_OWNER)).await,
            CART_READINESS => {
                let (account, presented) = (account.clone(), owner(&call, CART_OWNER));
                self.judged(&account, presented, actor, call.body).await
            }
            GUEST_CART_MERGE => {
                let Some(guest) = owner(&call, CART_OWNER) else {
                    return Ok(cart_merge::told(0));
                };
                let context = by(caller, &call);
                // Nothing in it counts, but only a request whose body was read can be handed on.
                if let Err(refused) = call.body.read().await {
                    return Ok(refused);
                }
                let merged = cart_merge::merge(db, &call.commits, &context, &guest);
                Ok(merged.await.unwrap_or_else(|failed| {
                    self.signals.unmerged(actor);
                    cart_merge::failed(&failed)
                }))
            }
            GUEST_LIST_MERGE => {
                let Some(guest) = owner(&call, LIST_OWNER) else {
                    return Ok(list_merge::none());
                };
                let context = by(caller, &call);
                // Nothing in it counts, but only a request whose body was read can be handed on.
                if let Err(refused) = call.body.read().await {
                    return Ok(refused);
                }
                let setups = &self.others.setups;
                list_merge::merge(db, setups, &call.commits, &context, &guest).await
            }
            LIST => sell_list::account(db, account).await,
            LIST_READINESS => self.list_judged(false, call).await,
            CONFIRM => self.list_confirmed(call).await,
            REVIEW => {
                let compares = call.query.get("includeStandardComparison") == Some("true");
                let path = call.query.get("sellListPath");
                let path = path.filter(|path| *path == list_screen::DESK_PATH);
                let path = path.unwrap_or(list_screen::USUAL_PATH);
                list_review::account(&self.reviewer(), account, compares, path).await
            }
            READINESS => sell_list::payout_readiness(db, account).await,
            ADDRESSES => sell_list::ship_from_addresses(db, account).await,
            MATCH => offer_match::read(db, account, named("offerId")).await,
            CONFIRMED => {
                let id = named("confirmationId");
                let confirmation = list_confirmation::read(db, account, id).await?;
                if let Some(confirmation) = &confirmation {
                    self.signals.sold(confirmation, actor);
                }
                Ok(found(confirmation, list_confirmation::NOT_FOUND))
            }
            SUMMARY => payments::summary(db, account, named("paymentId")).await,
            CONFIRMATION => {
                let key = self.publishable_key.as_deref();
                payments::confirmation(db, key, account, named("sessionId")).await
            }
            SAVED => payments::saved(db, account).await,
            SESSION => self.session(account, named("sessionId"), actor).await,
            ATTEMPT => attempts::lookup(db, account, named("attemptId"), &call.query).await,
            _ => Err(unhandled()),
        }
    }

    fn reviewer(&self) -> Reviewer<'_> {
        Reviewer {
            db: &self.db,
            quotes: &self.others.quotes,
        }
    }

    async fn session(&self, account: &str, session: &str, actor: Actor) -> Result<Answer, Failed> {
        match sessions::read(&self.db, account, session).await {
            Ok(session) => {
                if let Some(session) = &session {
                    self.signals.reviewed(session, actor);
                }
                Ok(found(session, NOT_FOUND))
            }
            Err(Stop::Refused { code, message }) => {
                if [sessions::STALE, sessions::REGROUPED].contains(&code) {
                    self.signals.stale(actor);
                }
                Ok(Answer::error(StatusCode::BAD_REQUEST, code, &message))
            }
            Err(Stop::Failed(failed)) => Err(failed),
        }
    }

    /// The refusal while nobody may check out yet: `createCheckoutClosedMiddleware`, which knows who asks
    /// and has not read what.
    fn closed(
        &self,
        rule: &Rule,
        call: &Call,
        acting: Option<&Acting>,
    ) -> Result<Option<Answer>, Failed> {
        call.signed_in()?;
        let refused = self.checkout.refusal();
        if refused.is_some() {
            let role = acting.map(|acting| acting.role_key.as_str());
            tracing::info!(
                r#type = launch::REFUSAL,
                route = rule.path.replace("{sessionId}", call.params.get("sessionId")),
                method = %rule.method,
                actorKind = role.unwrap_or_default(),
                "{}",
                launch::REFUSAL
            );
        }
        Ok(refused)
    }

    /// A checkout that begins, with a cart, a card that is bought at once or an Offer.
    async fn entered(&self, call: Call, acting: Option<Acting>) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        let context = by(&caller, &call);
        let presented = owner(&call, CART_OWNER);
        let headers = KEYS.map(|name| call.header(name));
        let body = match call.body.read().await {
            Ok(body) => coerce::parse(&body),
            Err(refused) => return Ok(refused),
        };
        let body = body.filter(|body| !body.is_null());
        let body = body.ok_or_else(|| Failed("a checkout begins with no JSON".into()))?;
        let entry = Entry::told(&body, presented)?;
        let actor = actor(acting.as_ref());
        if matches!(entry.source, Source::Offer { .. }) {
            if actor == Actor::Guest {
                let code = "account_registration_required";
                return Ok(Answer::error(StatusCode::FORBIDDEN, code, UNREGISTERED));
            }
            // A person may always offer. Marketplace asks the same of an agent once more.
            let is_agent = acting.is_some_and(|acting| acting.grant_id.is_some());
            if is_agent && !caller.may(OFFERS) {
                return Ok(forbidden(FORBIDDEN));
            }
        }
        let Ok(key) = session_entry::key(&body, headers, &entry.source)? else {
            let code = "checkout_attempt_required";
            return Ok(Answer::error(StatusCode::BAD_REQUEST, code, KEYLESS));
        };
        let who = Chooser {
            db: &self.db,
            commits: &call.commits,
            context: &context,
            session: "",
            buyer: &caller.account_id,
        };
        let is_guest = actor == Actor::Guest;
        match session_start::start(&who, is_guest, &self.others, &entry, key.as_deref()).await {
            Ok(started) => Ok(Answer::new(StatusCode::CREATED, started)),
            Err(Stop::Refused { code, message }) => {
                if code == sessions::UNRESOLVED {
                    self.signals.unassigned(actor);
                }
                let status = match code {
                    session_start::CONFLICT => StatusCode::CONFLICT,
                    _ => StatusCode::BAD_REQUEST,
                };
                Ok(Answer::error(status, code, &message))
            }
            Err(Stop::Failed(failed)) => Err(failed),
        }
    }

    /// What a buyer chooses for a session, asks it to come to, or ends it with.
    async fn session_changed(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        let context = by(&caller, &call);
        let chooser = Chooser {
            db: &self.db,
            commits: &call.commits,
            context: &context,
            session: call.params.get("sessionId"),
            buyer: &caller.account_id,
        };
        if rule.path == CANCEL {
            return session_cancel::cancel(&chooser, &caller, &self.others).await;
        }
        let body = match call.body.read().await {
            Ok(body) => coerce::parse(&body),
            Err(refused) => return Ok(refused),
        };
        match session_way(rule.path) {
            Some(way) => session_change::choose(&chooser, way, body).await,
            None if rule.path == DESTINATION => match &self.easypost {
                Some(easypost) => session_address::send(&chooser, easypost, body).await,
                // Where nobody can be asked about an address, the TypeScript API takes the request.
                None => Ok(Answer::relayed()),
            },
            None if rule.path == PREVIEW => {
                session_preview::preview(&chooser, &self.others, body).await
            }
            None => Err(unhandled()),
        }
    }

    /// A buyer confirms, and pays or offers.
    async fn confirmed(&self, call: Call, acting: Option<Acting>) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        let Some(easypost) = &self.easypost else {
            // Where nobody can be asked about an address, the TypeScript API takes the request.
            let read = call.body.read().await;
            return Ok(read.map_or_else(|refused| refused, |_| Answer::relayed()));
        };
        let actor = actor(acting.as_ref());
        if actor == Actor::Guest {
            // Before anything is read or stored.
            let known = self.asked.contacts.is_known(&call, acting.as_ref()).await;
            let is_known = known.unwrap_or_else(|failed| {
                tracing::warn!(
                    "nobody could tell whether a guest can be reached: {}",
                    failed.0
                );
                false
            });
            if !is_known {
                return Ok(confirm::unknown_guest());
            }
        }
        let context = by(&caller, &call);
        let asker = Asker::of(&call, acting.as_ref())?;
        let receipt = receipt_of(&call.headers);
        let body = match call.body.read().await {
            Ok(body) => coerce::parse(&body).unwrap_or_else(|| json!({})),
            Err(refused) => return Ok(refused),
        };
        let confirming = Confirming {
            who: Chooser {
                db: &self.db,
                commits: &call.commits,
                context: &context,
                session: call.params.get("sessionId"),
                buyer: &caller.account_id,
            },
            caller: &caller,
            acting: acting.as_ref(),
            actor,
            asker,
            others: &self.others,
            asked: &self.asked,
            easypost,
            signals: &self.signals,
            receipt,
        };
        confirming.confirm(&body).await
    }

    /// `guestWriter` and `accountWriter`, and then the change itself.
    async fn changed(&self, way: Way, is_guest: bool, call: Call) -> Result<Answer, Failed> {
        let owner = if is_guest {
            let Some(owner) = owner(&call, CART_OWNER) else {
                return Ok(unnamed());
            };
            if [Way::Add, Way::AddMany, Way::Commands].contains(&way) {
                let wait = self.captures.limited(&self.limits, &call.address()).await;
                if let Some(seconds) = wait {
                    return Ok(too_often(TOO_OFTEN, seconds));
                }
            }
            owner
        } else {
            let caller = call.signed_in()?;
            if caller.may(GUEST) {
                return Ok(forbidden(FORBIDDEN));
            }
            caller.account_id.clone()
        };
        let context = whoever(&call, GUEST_USER, GUEST_ACCOUNT);
        let body = match call.body.read().await {
            Ok(body) => cart_commands::body(&body),
            Err(refused) => return Ok(refused),
        };
        let buyer = Buyer {
            db: &self.db,
            commits: &call.commits,
            context: &context,
            owner: &owner,
            is_guest,
        };
        let line = match way {
            Way::Count | Way::Choose | Way::Remove => call.params.get("lineId"),
            _ => "",
        };
        buyer.change(way, &body, line).await
    }

    /// The same for a Sell List, which has words of its own.
    async fn list_changed(
        &self,
        way: list_change::Way,
        is_guest: bool,
        call: Call,
    ) -> Result<Answer, Failed> {
        let owner = if is_guest {
            let Some(owner) = owner(&call, LIST_OWNER) else {
                return Ok(unlisted(way));
            };
            if way == list_change::Way::Add {
                let address = call.address();
                let wait = self.list_captures.limited(&self.limits, &address).await;
                if let Some(seconds) = wait {
                    return Ok(too_often(LISTED_TOO_OFTEN, seconds));
                }
            }
            owner
        } else {
            let caller = call.signed_in()?;
            if caller.may(GUEST) {
                return Ok(forbidden(NOT_A_SELLER));
            }
            caller.account_id.clone()
        };
        let context = whoever(&call, GUEST_SELLER, GUEST_SELLER_ACCOUNT);
        let body = match call.body.read().await {
            Ok(body) => list_change::body(way, &body)?,
            Err(refused) => return Ok(refused),
        };
        let seller = Buyer {
            db: &self.db,
            commits: &call.commits,
            context: &context,
            owner: &owner,
            is_guest,
        };
        let line = match way {
            list_change::Way::Remove => call.params.get("lineId"),
            _ => "",
        };
        list_change::change(&seller, way, &body, line).await
    }

    /// The same for a Sell List, by who has it.
    async fn list_judged(&self, is_guest: bool, call: Call) -> Result<Answer, Failed> {
        let id = if is_guest {
            let Some(owner) = owner(&call, LIST_OWNER) else {
                return Ok(unlisted(list_change::Way::Add));
            };
            owner
        } else {
            call.signed_in()?.account_id.clone()
        };
        let context = whoever(&call, GUEST_SELLER, GUEST_SELLER_ACCOUNT);
        let body = match call.body.read().await {
            Ok(body) => coerce::parse(&body),
            Err(refused) => return Ok(refused),
        };
        let seller = Seller {
            db: &self.db,
            others: &self.others,
            commits: &call.commits,
            context: &context,
            id: &id,
        };
        match is_guest {
            true => list_checkout::guest(&seller, body.as_ref()).await,
            false => list_checkout::account(&seller, body.as_ref()).await,
        }
    }

    /// A seller confirms their list. Marketplace is asked for them from where they are.
    async fn list_confirmed(&self, call: Call) -> Result<Answer, Failed> {
        let context = by(call.signed_in()?, &call);
        let address = nearest_address(&call, self.is_trusted);
        let address = address.filter(|address| !address.is_empty());
        let body = match call.body.read().await {
            Ok(body) => coerce::parse(&body),
            Err(refused) => return Ok(refused),
        };
        let caller = call.caller.as_ref().ok_or_else(unhandled)?;
        let asking = Asking {
            caller,
            trace: call.trace.clone(),
            commits: Commits::default(),
            address: address.unwrap_or_else(|| "local".into()),
        };
        let seller = Seller {
            db: &self.db,
            others: &self.others,
            commits: &call.commits,
            context: &context,
            id: &caller.account_id,
        };
        list_confirm::confirm(&seller, &asking, body.as_ref()).await
    }

    /// Whether a cart can be checked out as its buyer has decided. A body nobody can read decides
    /// nothing.
    async fn judged(
        &self,
        cart: &str,
        presented: Option<String>,
        actor: Actor,
        body: Body,
    ) -> Result<Answer, Failed> {
        let body = match body.read().await {
            Ok(body) => coerce::parse(&body),
            Err(refused) => return Ok(refused),
        };
        let decisions = Decisions::told(body.as_ref());
        let snapshot = cart::readiness(&self.db, cart, presented, &decisions).await?;
        self.signals.judged(&snapshot, actor);
        Ok(Answer::ok(json!({ "readiness": snapshot.body })))
    }
}

fn actor(acting: Option<&Acting>) -> Actor {
    match acting {
        Some(acting) if acting.role_key == GUEST_BUYER => Actor::Guest,
        _ => Actor::SignedIn,
    }
}

/// Whoever is signed in, as who changes something.
fn by(caller: &Caller, call: &Call) -> store::Context {
    store::Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace: call.trace.clone(),
    }
}

/// Who changes something, or who does for whoever is not signed in.
fn whoever(call: &Call, guest: &str, account: &str) -> store::Context {
    match &call.caller {
        Some(caller) => by(caller, call),
        None => store::Context {
            tenant_id: GUEST_TENANT.into(),
            performed_by_user_id: guest.into(),
            for_account_id: account.into(),
            trace: None,
        },
    }
}

/// How a route changes a cart, and whether it is that of somebody without an account.
fn way(path: &str) -> Option<(Way, bool)> {
    Some(match path {
        CART => (Way::Add, false),
        CART_BULK => (Way::AddMany, false),
        CART_COMMANDS => (Way::Commands, false),
        CART_QUANTITY => (Way::Count, false),
        CART_FULFILLMENT => (Way::Choose, false),
        CART_REMOVE => (Way::Remove, false),
        GUEST_CART => (Way::Add, true),
        GUEST_CART_BULK => (Way::AddMany, true),
        GUEST_CART_COMMANDS => (Way::Commands, true),
        GUEST_CART_QUANTITY => (Way::Count, true),
        GUEST_CART_FULFILLMENT => (Way::Choose, true),
        GUEST_CART_REMOVE => (Way::Remove, true),
        _ => return None,
    })
}

/// The same for a Sell List.
fn list_way(path: &str) -> Option<(list_change::Way, bool)> {
    use list_change::Way;
    Some(match path {
        LIST => (Way::Add, false),
        LIST_COMMANDS => (Way::RemoveMany, false),
        LIST_REMOVE => (Way::Remove, false),
        GUEST_LIST => (Way::Add, true),
        GUEST_LIST_COMMANDS => (Way::RemoveMany, true),
        GUEST_LIST_REMOVE => (Way::Remove, true),
        _ => return None,
    })
}

/// `checkoutClosedRoutes`: whatever changes a checkout session. Reading one goes on.
fn is_closed_with_checkout(rule: &Rule) -> bool {
    rule.method != Method::GET && rule.path.starts_with(SESSIONS)
}

/// What a route lets a buyer choose for a checkout session.
fn session_way(path: &str) -> Option<session_change::Way> {
    use session_change::Way;
    Some(match path {
        SHIPPING => Way::Shipping,
        AUTHENTICITY => Way::Authenticity,
        GOAL => Way::Goal,
        _ => return None,
    })
}

fn too_often(message: &str, seconds: i64) -> Answer {
    let code = "anonymous_request_rate_limited";
    let refused = Answer::error(StatusCode::TOO_MANY_REQUESTS, code, message);
    refused.retry_after(seconds)
}

/// What a change of a Sell List is told that does not say whose it is.
fn unlisted(way: list_change::Way) -> Answer {
    if way == list_change::Way::RemoveMany {
        let error = json!({ "error": { "code": "authentication_required" } });
        return Answer::new(StatusCode::UNAUTHORIZED, error);
    }
    let code = "anonymous_sell_list_required";
    Answer::error(StatusCode::BAD_REQUEST, code, SIGNED_OUT)
}

/// What somebody without an account is told who does not say whose cart or list it is.
fn unnamed() -> Answer {
    let code = "anonymous_cart_required";
    Answer::error(StatusCode::BAD_REQUEST, code, SIGNED_OUT)
}

fn forbidden(message: &str) -> Answer {
    Answer::error(StatusCode::FORBIDDEN, "authorization_forbidden", message)
}

/// What a guest is told on a route that is not for guests. One may look up the entry it sent itself.
fn refused_to_a_guest(path: &str, kind: Option<&str>) -> Option<&'static str> {
    match path {
        LIST | REVIEW | LIST_READINESS | CONFIRM | READINESS | ADDRESSES | MATCH | CONFIRMED
        | GUEST_LIST_MERGE => Some(NOT_A_SELLER),
        QUOTE => Some(FORBIDDEN),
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
    coerce::is_guest(owner).then(|| owner.to_owned())
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Commits, Limits, Query};
    use http::{HeaderMap, HeaderValue};
    use std::time::Duration;

    const ATTEMPT_ID: &str = "attempt_0123456789-ABCDEF";

    async fn answered(
        rule: &'static Rule,
        permissions: &[&'static str],
        kind: &str,
        owner: Option<(&'static str, &'static str)>,
    ) -> Result<Answer, Failed> {
        answered_while(Some("false"), rule, permissions, kind, owner).await
    }

    /// What a route answers over a database that never does.
    async fn answered_while(
        closed: Option<&str>,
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
            CONTEXT
                .reads
                .iter()
                .chain([&NAME])
                .map(|name| (*name, pool.clone()))
                .collect(),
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
            permissions: permissions.to_vec(),
        };
        let mut headers = HeaderMap::new();
        if let Some((name, value)) = owner {
            headers.insert(name, HeaderValue::from_static(value));
        }
        let path = rule.path.replace("{attemptId}", ATTEMPT_ID);
        let body = json!({
            "attemptId": ATTEMPT_ID,
            "lines": [{}],
            "commands": [{ "type": "add" }],
            "lineIds": ["sll_1"],
        });
        let body = async move { Ok(body.to_string().into()) };
        let line = match list_way(rule.path) {
            Some(_) => "sll_1",
            None => "cli_1",
        };
        let query = format!("kind={kind}&target=session&requestHash={}", "a".repeat(64));
        let call = Call {
            caller: Some(caller),
            params: rule.params(&path.replace("{lineId}", line)),
            query: Query::parse(Some(&query)),
            headers,
            body: Body::new(body),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    #[test]
    fn whatever_the_asked_contexts_need_is_named() {
        let reads = |name: &str| name == NAME || CONTEXT.reads.contains(&name);
        for asked in crate::others::ASKED {
            let name = asked.mount.name;
            assert!(reads(name), "{name}");
            for read in asked.reads {
                assert!(reads(read), "{name} reads {read}");
            }
            // A confirmation opens no photo, so what only their store is set with is left to Marketplace.
            let is_store = |name: &str| {
                name.starts_with("MARKETPLACE_LISTING_PHOTO_S3_")
                    || name.starts_with("NATIVE_LISTING_PICTURE_")
            };
            for setting in asked.settings.iter().filter(|one| !is_store(one.name)) {
                let mut own = CONTEXT.settings.iter();
                let own = own.find(|own| own.name == setting.name);
                let is_enough = own.is_some_and(|own| own.is_needed || !setting.is_needed);
                assert!(is_enough, "{name} is set with {}", setting.name);
            }
        }
        for setting in chase_sets_auth_api::for_checkout::SETTINGS {
            let mut own = CONTEXT.settings.iter();
            assert!(own.any(|own| own.name == setting), "{setting}");
        }
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            // Whether a cart was claimed cannot be told either, which leaves it nothing to show, but its
            // lines are asked for all the same.
            let header = if rule.path.starts_with(GUEST_LIST) {
                LIST_OWNER
            } else {
                CART_OWNER
            };
            let told = answered(rule, &[], "cart.commands", Some((header, " anon_1"))).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            if rule.method == Method::POST && list_way(rule.path).is_some() {
                assert!(told.is_err(), "{}", rule.path);
            }
            // A cart that cannot be taken over has an answer of its own.
            let is_unmerged =
                told.is_ok_and(|told| told == cart_merge::failed(&Failed(String::new())));
            assert_eq!(is_unmerged, rule.path == GUEST_CART_MERGE, "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn a_guest_pays_and_looks_up_its_own_entry_and_no_more() {
        for (path, kind, message) in [
            (LIST, "", Some(NOT_A_SELLER)),
            (READINESS, "", Some(NOT_A_SELLER)),
            (ADDRESSES, "", Some(NOT_A_SELLER)),
            (MATCH, "", Some(NOT_A_SELLER)),
            (CONFIRMED, "", Some(NOT_A_SELLER)),
            (GUEST_LIST_MERGE, "", Some(NOT_A_SELLER)),
            (SUMMARY, "", None),
            (CONFIRMATION, "", None),
            (SAVED, "", None),
            (CART, "", None),
            (CART_READINESS, "", None),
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
    async fn nobody_goes_on_with_a_checkout_while_there_is_none() {
        for (closed, is_open) in [
            (None, false),
            (Some("true"), false),
            (Some("perhaps"), false),
            (Some("False"), true),
            (Some("0"), true),
            (Some("no"), true),
            (Some("off"), true),
        ] {
            for rule in CONTEXT.mount.rules {
                for permissions in [&[][..], &[GUEST]] {
                    let told = answered_while(closed, rule, permissions, "", None).await;
                    let is_refused = told.ok() == Checkout::Closed.refusal();
                    let is_change = is_closed_with_checkout(rule);
                    assert_eq!(
                        is_refused,
                        is_change && !is_open,
                        "{} {closed:?}",
                        rule.path
                    );
                }
            }
        }
    }

    #[test]
    fn a_session_begins_is_changed_in_seven_ways_and_read_in_two() {
        let of_sessions = CONTEXT.mount.rules.iter();
        let of_sessions = of_sessions.filter(|rule| rule.path.starts_with(SESSIONS));
        let changes = of_sessions
            .clone()
            .filter(|rule| is_closed_with_checkout(rule));
        let changes: Vec<&str> = changes.map(|rule| rule.path).collect();
        assert_eq!(
            changes,
            [
                SESSIONS,
                SHIPPING,
                DESTINATION,
                AUTHENTICITY,
                GOAL,
                PREVIEW,
                CANCEL,
                CONFIRM_SESSION
            ]
        );
        assert_eq!(of_sessions.count(), changes.len() + 2);
    }

    #[tokio::test]
    async fn a_guest_does_not_change_the_cart_of_an_account() {
        let changes = CONTEXT.mount.rules.iter();
        let changes = changes.filter(|rule| rule.method == Method::POST);
        for rule in changes.filter(|rule| matches!(way(rule.path), Some((_, false)))) {
            let told = answered(rule, &[GUEST], "", None).await;
            assert_eq!(told, Ok(forbidden(FORBIDDEN)), "{}", rule.path);
        }
        let changes = CONTEXT.mount.rules.iter();
        let changes = changes.filter(|rule| rule.method == Method::POST);
        for rule in changes.filter(|rule| matches!(list_way(rule.path), Some((_, false)))) {
            let told = answered(rule, &[GUEST], "", None).await;
            assert_eq!(told, Ok(forbidden(NOT_A_SELLER)), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn a_guest_changes_no_list_without_saying_whose_it_is() {
        let changes = CONTEXT.mount.rules.iter();
        let changes = changes.filter(|rule| rule.method == Method::POST);
        for rule in changes {
            let Some((way, true)) = list_way(rule.path) else {
                continue;
            };
            for owner in [
                None,
                Some((LIST_OWNER, "acc_1")),
                Some((CART_OWNER, "anon_1")),
            ] {
                let told = answered(rule, &[], "", owner).await;
                assert_eq!(told, Ok(unlisted(way)), "{}", rule.path);
            }
        }
        let told = unlisted(list_change::Way::RemoveMany);
        assert_eq!(told.status, StatusCode::UNAUTHORIZED);
        assert_eq!(
            told.body["error"],
            json!({ "code": "authentication_required" })
        );
        let told = unlisted(list_change::Way::Add);
        assert_eq!(told.status, StatusCode::BAD_REQUEST);
        assert_eq!(told.body["error"]["code"], "anonymous_sell_list_required");
    }

    #[tokio::test]
    async fn a_cart_without_an_owner_is_empty_and_is_not_judged() {
        for owner in [
            None,
            Some((CART_OWNER, "acc_1")),
            Some((LIST_OWNER, "anon_1")),
        ] {
            let told = answered(rule(GUEST_CART), &[], "", owner).await.unwrap();
            assert_eq!(
                (&told.body["items"], &told.body["count"]),
                (&json!([]), &json!(0))
            );
            assert_eq!(told.body["readiness"]["loaded"]["status"], "blocked");
            assert!(told.headers.is_empty());
            let told = answered(rule(GUEST_CART_READINESS), &[], "", owner)
                .await
                .unwrap();
            assert_eq!(told, unnamed());
        }
    }

    #[tokio::test]
    async fn a_list_without_an_owner_is_empty_and_an_attempt_without_one_is_refused() {
        for owner in [
            None,
            Some((LIST_OWNER, "acc_1")),
            Some((LIST_OWNER, " anon_ ")),
            Some((CART_OWNER, "anon_1")),
        ] {
            let told = answered(rule(GUEST_LIST), &[], "", owner).await.unwrap();
            assert_eq!(told.body.to_string(), r#"{"items":[],"count":0}"#);
        }
        for (kind, owner) in [
            ("cart.commands", None),
            ("cart.commands", Some((CART_OWNER, "anon_"))),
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
