//! The routes themselves: who may call each, and the read behind it. `api.ts` and `route.ts`.

use crate::{
    CHANNELS, CONTROL, IDENTITY, INVENTORY, NAME, ORDERING, PRICING, TERMS, account, authoring,
    batch_changes, batch_prepare, batches,
    changes::{Maker, limited},
    consent, drafts, evidence, evidence_policy, evidence_steps, fees, gate, listing_changes,
    listing_create, listing_photo_changes,
    listing_photo_files::{self, LARGEST_FORM, Photos},
    listing_stock, listings, metrics, offer_acceptance, offer_changes,
    offer_lifecycle::{self, Admission},
    offer_payment, offer_policies, offers,
    outside::Outside,
    payment_changes, policy_changes, previews, public,
    recovery::{self, Sent, Whose},
    reports::{self, Reporter},
    reviews,
    seller_settings::{self, Step},
    supply, targets, unlisted, unlisted_changes,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Call, Caller, Context, Failed, Hosted,
    Limit, Limiter, Limits, Mount, Projection, Refusals, Relayed, Rule, Setting, Subscription,
    Waits,
};
use chase_sets_event_store::{
    Pool,
    room::{self, Most},
};
use chase_sets_marketplace_public_gallery::{
    Base, CATALOG_BASE, ENVIRONMENT, PHOTO_BASE, PHOTO_STORAGE, PROFILE,
};
use chase_sets_policy_documents as policies;
use http::{Method, StatusCode};
use std::sync::Arc;

const DRAFT: &str = "/api/marketplace/guest/listing-draft-intents";
const CLAIM: &str = "/api/marketplace/account/listing-draft-intents/{id}/claim";
const PREVIEW: &str = "/api/marketplace/account/listings/preview";
const READINESS: &str = "/api/marketplace/account/listings/evidence-readiness/preview";
const STANDARD: &str = "/api/marketplace/terms/public-standard/listing-preview";
pub(crate) const LISTINGS: &str = "/api/marketplace/account/listings";
const TARGETS: &str = "/api/marketplace/account/listings/target-prices";
pub(crate) const FEE_LOCKS: &str = "/api/marketplace/account/listings/fee-lock-report";
pub(crate) const LISTING: &str = "/api/marketplace/account/listings/{id}";
const COVERAGE: &str = "/api/marketplace/account/listings/{id}/evidence-coverage";
const FEES: &str = "/api/marketplace/account/listings/{id}/fee-history";
const QUANTITY: &str = "/api/marketplace/account/listings/{id}/quantity-cap";
pub(crate) const PUBLISH: &str = "/api/marketplace/account/listings/{id}/publish";
pub(crate) const PRICE: &str = "/api/marketplace/account/listings/{id}/price";
const PURCHASE_LIMITS: &str = "/api/marketplace/account/listings/{id}/purchase-limits";
const CERTIFICATION: &str = "/api/marketplace/account/listings/{id}/certification-number";
pub(crate) const PAUSE_LISTING: &str = "/api/marketplace/account/listings/{id}/pause";
const WITHDRAW_LISTING: &str = "/api/marketplace/account/listings/{id}/withdraw";
const PHOTOS: &str = "/api/marketplace/account/listings/{id}/photos";
const PHOTO_REPLACED: &str = "/api/marketplace/account/listings/{id}/photos/{photoId}/replace";
const PHOTO_JPEG: &str = "/api/marketplace/account/listings/{id}/photos/{photoId}/jpeg";
const PHOTO_ORDER: &str = "/api/marketplace/account/listings/{id}/photos/reorder";
const PHOTO_SAID: &str = "/api/marketplace/account/listings/{id}/photos/{photoId}/classify";
const PHOTO_VIEWS: &str = "/api/marketplace/account/listings/{id}/photos/views";
const PHOTO: &str = "/api/marketplace/account/listings/{id}/photos/{photoId}";
const PRICES: &str = "/api/marketplace/account/listings/prices/bulk";
const BATCHED: &str = "/api/marketplace/account/listings/batch";
const PREPARE: &str = "/api/marketplace/account/listings/batch/prepare";
const RETRY: &str = "/api/marketplace/account/listings/batch/retry";
const BATCH: &str = "/api/marketplace/account/listings/batch/{batchId}";
pub(crate) const STOCK: &str = "/api/marketplace/account/listing-inventory";
const LOCATION: &str = "/api/marketplace/account/supply-locations/exists";
pub(crate) const AVAILABILITY: &str = "/api/marketplace/account/listing-availability";
const CAPACITY: &str = "/api/marketplace/account/order-capacity";
const LEAVE: &str = "/api/marketplace/account/listing-availability/disable";
const RETURN: &str = "/api/marketplace/account/listing-availability/enable";
const WINDOW: &str = "/api/marketplace/account/listing-availability/away-window";
pub(crate) const SUBMITTED: &str = "/api/marketplace/account/offers/submitted";
pub(crate) const SUBMITTED_ONE: &str = "/api/marketplace/account/offers/submitted/{id}";
pub(crate) const OFFER_PRICE: &str = "/api/marketplace/account/offers/submitted/{id}/price";
const PAUSE: &str = "/api/marketplace/account/offers/submitted/{id}/pause";
const RESUME: &str = "/api/marketplace/account/offers/submitted/{id}/resume";
const WITHDRAW_OFFER: &str = "/api/marketplace/account/offers/submitted/{id}/withdraw";
const BULK: &str = "/api/marketplace/account/offers/submitted/bulk";
const OFFER: &str = "/api/marketplace/account/offers/public/{id}";
pub(crate) const MATCHES: &str = "/api/marketplace/account/offers/matches";
pub(crate) const MATCH: &str = "/api/marketplace/account/offers/matches/{id}";
pub(crate) const DECLINE: &str = "/api/marketplace/account/offers/matches/{id}/decline";
pub(crate) const ACCEPT: &str = "/api/marketplace/account/offers/matches/{id}/accept";
const ACCEPT_TERMS: &str = "/api/marketplace/account/offers/matches/{id}/terms-preview";
const POLICIES: &str = "/api/marketplace/account/offer-policies";
const POLICY: &str = "/api/marketplace/account/offer-policies/{id}";
const COMMAND: &str = "/api/marketplace/account/offer-policies/{id}/commands";
const PAYMENT: &str = "/api/marketplace/account/offer-payment";
const PAYMENT_COMMAND: &str = "/api/marketplace/account/offer-payment/commands";
const SUMMARY: &str = "/api/marketplace/products/{productId}/market-summary";
const OFFERED: &str = "/api/marketplace/products/{productId}/listings";
pub(crate) const WRITTEN: &str = "/api/marketplace/reviews/written";
pub(crate) const RECEIVED: &str = "/api/marketplace/reviews/received";
const OPPORTUNITY: &str = "/api/marketplace/reviews/opportunities/orders/{orderId}";
pub(crate) const REVIEW: &str = "/api/marketplace/reviews/{id}";
const SUBMIT: &str = "/api/marketplace/reviews";
const UPDATE: &str = "/api/marketplace/reviews/{id}/update";
const WITHDRAW: &str = "/api/marketplace/reviews/{id}/withdraw";
const REPLY: &str = "/api/marketplace/reviews/{id}/reply";
const REPORT: &str = "/api/marketplace/reviews/{id}/report";
const REPORT_LISTING: &str = "/api/marketplace/listings/{id}/report";
pub(crate) const RATED: &str = "/api/marketplace/accounts/{accountId}/review-summary";
pub(crate) const REVIEWS: &str = "/api/marketplace/accounts/{accountId}/reviews";
const METRICS: &str = "/api/marketplace/account/seller-metrics";
const CHIPS: &str = "/api/marketplace/accounts/{accountId}/behavioral-metrics-chips";
pub(crate) const UNLISTED: &str = "/api/marketplace/account/unlisted-stock";
pub(crate) const UNLISTED_ITEMS: &str = "/api/marketplace/account/unlisted-stock/items";
pub(crate) const UNLISTED_PRICES: &str = "/api/marketplace/account/unlisted-stock/prices";
pub(crate) const UNLISTED_CONFIRM: &str = "/api/marketplace/account/unlisted-stock/confirm";
const ATTEMPT: &str = "/api/marketplace/mutation-attempts/{attemptId}";
const GATE: &str = "/api/marketplace/listing-gate-policy";
const GATE_ONE: &str = "/api/marketplace/listing-gate-policy/{id}";

pub(crate) const EVIDENCE: &str = "/api/marketplace/listing-evidence-policy";
pub(crate) const DRAFTS: &str = "/api/marketplace/listing-evidence-policy/drafts";
pub(crate) const ROLLBACK: &str =
    "/api/marketplace/listing-evidence-policy/documents/{id}/rollback-draft";
pub(crate) const VALIDATE: &str = "/api/marketplace/listing-evidence-policy/drafts/{id}/validate";
pub(crate) const REJECT: &str = "/api/marketplace/listing-evidence-policy/drafts/{id}/reject";
pub(crate) const PUT_IN_FORCE: &str =
    "/api/marketplace/listing-evidence-policy/drafts/{id}/activate";
pub(crate) const SELECTORS: &str = "/api/marketplace/listing-evidence-policy/selectors";
const ACTIVATE: &str = "/api/marketplace/policies/offer-payment-consent/activate";

const PAGES: Waits = Waits::On(&["marketplace-listing-projection"]);

const MATCHED: Waits = Waits::On(&[
    "marketplace-offer-projection",
    "marketplace-offer-policy-projection",
    "marketplace-managed-offer-projection",
]);

const REVIEWED: Waits = Waits::On(&["marketplace-review-projection"]);

pub const FORBIDDEN: &str = "Forbidden.";

const WORDS: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some(FORBIDDEN),
};

const fn permitted(
    path: &'static str,
    permission: &'static str,
    refusals: Refusals,
    waits: Waits,
) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Permission(permission),
        refusals,
        waits,
    }
}

/// A read of the seller's own.
const fn read(path: &'static str, waits: Waits) -> Rule {
    permitted(path, LISTINGS_VIEW, WORDS, waits)
}

pub const LISTINGS_VIEW: &str = "listings.view";
pub const LISTINGS_MANAGE: &str = "listings.manage";
pub const OFFERS_MANAGE: &str = "offers.manage";
pub const REPUTATION_VIEW: &str = "reputation.view";

/// Those of stock that is not on sale have a code for their words.
const CODES: Refusals = Refusals {
    signed_out: Some("authentication_required"),
    forbidden: Some("authorization_forbidden"),
};

const fn unlisted_read(path: &'static str) -> Rule {
    permitted(path, LISTINGS_VIEW, CODES, Waits::All)
}

const fn unlisted_change(path: &'static str) -> Rule {
    change(Method::POST, path, LISTINGS_MANAGE, CODES)
}

const OPERATORS: Refusals = Refusals {
    signed_out: Some("Authentication is required."),
    forbidden: Some("You do not have permission to manage Listing Evidence Policy."),
};

/// A read of an operator's.
const fn operator_read(path: &'static str, waits: Waits) -> Rule {
    permitted(path, "listing-evidence-policy.view", OPERATORS, waits)
}

/// A new draft of the policy of evidence, or the next step of one.
const fn drafted(path: &'static str, permission: &'static str) -> Rule {
    change(Method::POST, path, permission, OPERATORS)
}

const DRAFT_EVIDENCE: &str = "listing-evidence-policy.draft";

/// A change of what a seller sets for the whole account, or of a listing.
const fn seller_change(method: Method, path: &'static str) -> Rule {
    change(method, path, LISTINGS_MANAGE, WORDS)
}

/// What a guest keeps, whom a header names.
const DRAFTING: Rule = sent_by_anyone(DRAFT);

const fn sent_by_anyone(path: &'static str) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access: Access::Open,
        refusals: SILENT,
        waits: Waits::None,
    }
}

/// A change of how many drafts and photos a listing may have.
const fn gate_change(method: Method, path: &'static str) -> Rule {
    change(method, path, "platform-policy.manage", WORDS)
}

const fn change(
    method: Method,
    path: &'static str,
    permission: &'static str,
    refusals: Refusals,
) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission(permission),
        refusals,
        waits: Waits::None,
    }
}

/// A read of offers.
const fn offer_read(path: &'static str, waits: Waits) -> Rule {
    permitted(path, "offers.view", WORDS, waits)
}

/// What a buyer does with their own offers, which the handler lets some do who may not manage offers yet.
const fn offer_change(method: Method, path: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::SignedIn,
        refusals: WORDS,
        waits: Waits::None,
    }
}

/// A read of the reviews an account wrote or was given.
const fn review_read(path: &'static str, waits: Waits) -> Rule {
    permitted(path, REPUTATION_VIEW, WORDS, waits)
}

/// Writing a review, or in one.
const fn review_write(path: &'static str) -> Rule {
    change(Method::POST, path, "reputation.manage", WORDS)
}

/// Reporting a listing, which a visitor may too, whom a header names.
const REPORTING_LISTING: Rule = Rule {
    method: Method::POST,
    path: REPORT_LISTING,
    access: Access::Optional,
    refusals: SILENT,
    waits: Waits::None,
};

/// Reporting a review, which every account may.
const REPORTING: Rule = Rule {
    method: Method::POST,
    path: REPORT,
    access: Access::SignedIn,
    refusals: Refusals {
        signed_out: Some(reports::REPORTER_REQUIRED),
        forbidden: None,
    },
    waits: Waits::None,
};

/// A read of what the platform's operators decided.
const fn policy_read(path: &'static str) -> Rule {
    permitted(path, "platform-policy.view", WORDS, Waits::All)
}

/// A read of what the caller lets be done with offers, which nobody is refused with a word who is not
/// signed in.
const fn standing_read(path: &'static str) -> Rule {
    let refusals = Refusals {
        signed_out: None,
        forbidden: Some(FORBIDDEN),
    };
    permitted(path, "offers.view", refusals, Waits::All)
}

/// A change of the same, which the handler lets some make who may not manage offers yet.
const fn standing_change(path: &'static str) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access: Access::SignedIn,
        refusals: Refusals {
            signed_out: None,
            forbidden: Some(FORBIDDEN),
        },
        waits: Waits::None,
    }
}

/// What became of a change, which the handler tells only to who may send it.
const ATTEMPTED: Rule = Rule {
    method: Method::GET,
    path: ATTEMPT,
    access: Access::SignedIn,
    refusals: SILENT,
    waits: Waits::All,
};

/// Putting a text of consent in force, which the handler refuses in codes of its own.
const ACTIVATING: Rule = Rule {
    method: Method::POST,
    path: ACTIVATE,
    access: Access::SignedIn,
    refusals: SILENT,
    waits: Waits::None,
};

const SILENT: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};

const fn open(path: &'static str) -> Rule {
    for_anyone(path, Access::Open)
}

/// A read for anyone, which may tell a caller who is known more.
const fn for_anyone(path: &'static str, access: Access) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals: SILENT,
        waits: Waits::All,
    }
}

/// A form with files that is larger than this host reads.
const fn too_large(path: &'static str) -> Relayed {
    Relayed {
        method: Method::POST,
        path,
        asked: Some(Asked::Larger(Most::fixed(LARGEST_FORM))),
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
            seller_change(Method::POST, CAPACITY),
            seller_change(Method::DELETE, CAPACITY),
            seller_change(Method::POST, LEAVE),
            seller_change(Method::POST, RETURN),
            seller_change(Method::POST, WINDOW),
            seller_change(Method::DELETE, WINDOW),
            seller_change(Method::POST, PREVIEW),
            seller_change(Method::POST, READINESS),
            read(FEE_LOCKS, PAGES),
            read(LISTING, PAGES),
            read(COVERAGE, Waits::All),
            read(FEES, Waits::All),
            seller_change(Method::POST, LISTINGS),
            seller_change(Method::POST, PRICE),
            seller_change(Method::POST, QUANTITY),
            seller_change(Method::POST, PUBLISH),
            seller_change(Method::POST, PURCHASE_LIMITS),
            seller_change(Method::POST, CERTIFICATION),
            seller_change(Method::POST, PAUSE_LISTING),
            seller_change(Method::POST, WITHDRAW_LISTING),
            seller_change(Method::POST, PHOTOS),
            seller_change(Method::POST, PHOTO_ORDER),
            seller_change(Method::POST, PHOTO_SAID),
            seller_change(Method::POST, PHOTO_VIEWS),
            seller_change(Method::POST, PHOTO_REPLACED),
            seller_change(Method::DELETE, PHOTO),
            read(PHOTO_JPEG, Waits::All),
            seller_change(Method::POST, PRICES),
            seller_change(Method::POST, BATCHED),
            seller_change(Method::POST, PREPARE),
            seller_change(Method::POST, RETRY),
            read(BATCH, Waits::All),
            offer_read(SUBMITTED, Waits::All),
            offer_change(Method::POST, SUBMITTED),
            offer_change(Method::POST, BULK),
            offer_change(Method::PATCH, OFFER_PRICE),
            offer_change(Method::POST, PAUSE),
            offer_change(Method::POST, RESUME),
            offer_change(Method::POST, WITHDRAW_OFFER),
            offer_read(SUBMITTED_ONE, Waits::On(&["marketplace-offer-projection"])),
            offer_read(OFFER, Waits::All),
            offer_read(MATCHES, MATCHED),
            offer_read(MATCH, MATCHED),
            offer_read(ACCEPT_TERMS, Waits::All),
            change(Method::POST, DECLINE, OFFERS_MANAGE, WORDS),
            change(Method::POST, ACCEPT, OFFERS_MANAGE, WORDS),
            standing_read(POLICIES),
            standing_read(POLICY),
            standing_change(COMMAND),
            standing_read(PAYMENT),
            standing_change(PAYMENT_COMMAND),
            open(SUMMARY),
            open(OFFERED),
            review_read(WRITTEN, REVIEWED),
            review_read(RECEIVED, REVIEWED),
            review_read(OPPORTUNITY, Waits::All),
            review_read(REVIEW, REVIEWED),
            review_write(SUBMIT),
            review_write(UPDATE),
            review_write(WITHDRAW),
            review_write(REPLY),
            REPORTING,
            REPORTING_LISTING,
            open(RATED),
            for_anyone(REVIEWS, Access::Optional),
            ATTEMPTED,
            read(METRICS, Waits::All),
            open(CHIPS),
            unlisted_read(UNLISTED),
            unlisted_read(UNLISTED_ITEMS),
            unlisted_change(UNLISTED),
            unlisted_change(UNLISTED_PRICES),
            unlisted_change(UNLISTED_CONFIRM),
            DRAFTING,
            seller_change(Method::POST, CLAIM),
            sent_by_anyone(STANDARD),
            policy_read(GATE),
            policy_read(GATE_ONE),
            gate_change(Method::POST, GATE),
            gate_change(Method::PUT, GATE_ONE),
            operator_read(
                EVIDENCE,
                Waits::On(&["platform-policy-document-projection"]),
            ),
            operator_read(SELECTORS, Waits::All),
            drafted(DRAFTS, DRAFT_EVIDENCE),
            drafted(ROLLBACK, DRAFT_EVIDENCE),
            drafted(VALIDATE, "listing-evidence-policy.validate"),
            drafted(REJECT, DRAFT_EVIDENCE),
            drafted(PUT_IN_FORCE, "listing-evidence-policy.activate"),
            ACTIVATING,
        ],
        relayed: &[
            // Photos this host never has room for.
            too_large(PHOTOS),
            too_large(PHOTO_REPLACED),
        ],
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
            "marketplace-channel-sale-quantity-reaction": "inventory" "v2";
            "marketplace-seller-metrics-payment-dispute-source-projection": "payments" "v1";
            "marketplace.buyer-payment-instrument-projection": "payments" "v1";
            "marketplace.offer-payment-authorization-projection": "marketplace" "v1";
            "marketplace.offer-payment-authorization-reconcile": "marketplace" "v1";
        },
    },
    reads: &[
        TERMS, IDENTITY, PRICING, INVENTORY, ORDERING, CHANNELS, CONTROL,
    ],
    settings: &[
        setting(PHOTO_BASE),
        setting(PHOTO_STORAGE),
        setting(ENVIRONMENT),
        setting(CATALOG_BASE),
        setting(PROFILE),
        setting(offer_lifecycle::OPEN),
        setting(listing_photo_files::BUCKET),
        setting(listing_photo_files::REGION),
        setting(listing_photo_files::ENDPOINT),
        setting(listing_photo_files::KEY_ID),
        setting(listing_photo_files::SECRET),
        setting(listing_photo_files::PATH_STYLE),
        setting(listing_photo_files::MAKER),
        setting(listing_photo_files::LIBRARY),
        setting("CHASE_SETS_RATE_LIMITS_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_DISABLED"),
        setting(offer_acceptance::SETTINGS[0]),
        setting(offer_acceptance::SETTINGS[1]),
        setting(offer_acceptance::SETTINGS[2]),
        setting(offer_acceptance::SETTINGS[3]),
        setting(offer_acceptance::SETTINGS[4]),
        setting(offer_acceptance::SETTINGS[5]),
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

/// Of `reads`, the databases that no read and no wait asks. Only who puts a listing on sale or accepts an offer
/// asks what may sell elsewhere. No test sees a read that does: whoever adds one takes its database out of this
/// list.
pub const READ_BY_CHANGES: &[&str] = &["channels"];

struct Routes {
    db: Pool,
    /// What products are worth.
    market: Pool,
    /// What sellers have in stock.
    stock: Pool,
    /// Where the orders of accepted offers take their places.
    orders: Pool,
    /// What may sell in a listing elsewhere.
    outside: Outside,
    terms: previews::Terms,
    photos: Option<Base>,
    /// What makes and keeps the photos sellers send.
    studio: Photos,
    /// The photos an account takes away.
    downloaded: Limiter,
    /// What an account writes in reviews.
    authored: Limiter,
    /// What an account or a visitor reports.
    reported: Limiter,
    /// What is kept for guests at one address.
    drafted: Limiter,
    /// What anyone at one address asks of the standard terms.
    quoted: Limiter,
    /// The offers an account makes, and those that come from one address.
    offering: Limiter,
    offered_from: Limiter,
    /// The same of the offers an account accepts, here and where it confirms a Sell List.
    accepting: offer_acceptance::Paced,
    /// Whether offers can be paused, resumed and withdrawn.
    admission: Admission,
    /// Where this runs.
    environment: Option<String>,
    limits: Arc<Limits>,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        const MINUTE: i64 = 60 * 1000;
        let within = |window_ms, max| Limit {
            max,
            window_ms,
            disabled: false,
        };
        let in_ten_minutes = |max| within(10 * MINUTE, max);
        let configured = |surface, key, limit: Limit| {
            Limiter::new(surface, limit.configured(key, |name| hosted.setting(name)))
        };
        Self {
            // These three a policy can change.
            downloaded: Limiter::new(listing_photo_files::SURFACE, in_ten_minutes(30)),
            drafted: Limiter::new(drafts::SURFACE, in_ten_minutes(30)),
            quoted: Limiter::new(previews::SURFACE, in_ten_minutes(previews::MOST)),
            limits: hosted.limits.clone(),
            authored: configured(authoring::SURFACE, authoring::LIMIT_KEY, in_ten_minutes(30)),
            reported: configured(reports::SURFACE, reports::LIMIT_KEY, in_ten_minutes(5)),
            offering: configured(
                offer_changes::BY_ACCOUNT,
                offer_changes::ACCOUNT_KEY,
                within(24 * 60 * MINUTE, 50),
            ),
            offered_from: configured(
                offer_changes::BY_ADDRESS,
                offer_changes::ADDRESS_KEY,
                within(60 * MINUTE, 20),
            ),
            accepting: offer_acceptance::Paced::new(hosted),
            admission: Admission {
                is_open: hosted.setting(offer_lifecycle::OPEN).is_some_and(is_on),
                control: hosted.database(CONTROL),
            },
            environment: hosted.setting(ENVIRONMENT).map(str::to_owned),
            db: hosted.database(NAME),
            market: hosted.database(PRICING),
            stock: hosted.database(INVENTORY),
            orders: hosted.database(ORDERING),
            outside: Outside::new(hosted),
            terms: previews::Terms {
                db: hosted.database(TERMS),
                accounts: hosted.database(IDENTITY),
            },
            photos: Base::configured(|name| hosted.setting(name)),
            studio: Photos::new(hosted),
        }
    }
}

impl Answers for Routes {
    /// A photo is made into a JPEG once for each request, and counted once.
    fn stores(&self, rule: &Rule) -> bool {
        rule.path == PHOTO_JPEG
    }

    /// Pictures are made one after the other. A new listing can come with some.
    fn is_slow(&self, rule: &Rule) -> bool {
        let is_new = rule.path == LISTINGS && rule.method == Method::POST;
        is_new || matches!(rule.path, PHOTOS | PHOTO_REPLACED | PHOTO_JPEG)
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
        let (db, query, photos) = (&self.db, &call.query, self.photos.as_ref());
        let named = |name| call.params.get(name);
        if let Some(step) = step(rule) {
            let caller = call.signed_in()?;
            let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
            return seller_settings::change(db, &maker, step, &call.headers, call.body).await;
        }
        if let Some(step) = listing_step(rule) {
            let caller = call.signed_in()?;
            let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
            let (id, headers) = (named("id"), &call.headers);
            return listing_changes::change(db, &maker, step, id, headers, call.body).await;
        }
        if let Some(step) = photo_step(rule) {
            let caller = call.signed_in()?;
            let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
            let (id, photo) = (named("id"), named("photoId"));
            return listing_photo_changes::change(db, &maker, step, id, photo, call.body).await;
        }
        if let PHOTOS | PHOTO_REPLACED | PHOTO_JPEG = rule.path {
            return self.photo(rule, call).await;
        }
        if let Some(step) = stock_step(rule) {
            let caller = call.signed_in()?;
            let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
            let (id, headers) = (named("id"), &call.headers);
            let of = listing_stock::Sources {
                terms: &self.terms,
                outside: &self.outside,
            };
            return listing_stock::change(db, of, &maker, step, id, headers, call.body).await;
        }
        match rule.path {
            LISTINGS if rule.method != Method::GET => {
                let caller = call.signed_in()?;
                let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
                let of = listing_create::Sources {
                    terms: &self.terms,
                    stock: &self.stock,
                };
                let (headers, body) = (&call.headers, call.body);
                return match listing_photo_files::form_kind(headers) {
                    None => listing_create::create(db, of, &maker, headers, body).await,
                    Some(kind) => {
                        let photos = &self.studio;
                        listing_create::sent(db, of, &maker, photos, headers, &kind, body).await
                    }
                };
            }
            PRICES | BATCHED | PREPARE | RETRY => {
                let caller = call.signed_in()?;
                let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
                let (headers, body) = (&call.headers, call.body);
                return match rule.path {
                    PRICES => batch_changes::price(db, &self.terms, &maker, headers, body).await,
                    BATCHED => batch_changes::change(db, &maker, headers, body).await,
                    PREPARE => batch_prepare::prepare(db, &maker, body).await,
                    _ => batch_changes::retry(db, &maker, body).await,
                };
            }
            SUBMITTED | BULK | OFFER_PRICE | PAUSE | RESUME | WITHDRAW_OFFER | DECLINE | ACCEPT
            | COMMAND | PAYMENT_COMMAND
                if rule.method != Method::GET =>
            {
                return self.offer(rule, call, acting).await;
            }
            GATE | GATE_ONE | DRAFTS | ROLLBACK | VALIDATE | REJECT | PUT_IN_FORCE
                if rule.method != Method::GET =>
            {
                return self.decide(rule, call).await;
            }
            ACTIVATE => {
                let caller = call.caller.clone().ok_or_else(unhandled)?;
                let maker = policies::Maker::new(&caller, call.trace, call.commits);
                let environment = self.environment.as_deref();
                let acting = acting.as_ref();
                let told = consent::activate(db, &maker, &caller, acting, environment, call.body);
                return Ok(told.await);
            }
            DRAFT | CLAIM => return self.draft(rule, call).await,
            PREVIEW => {
                let account = call.signed_in()?.account_id.clone();
                return previews::listing(db, &self.terms, &account, call.body).await;
            }
            READINESS => {
                let account = call.signed_in()?.account_id.clone();
                return previews::readiness(db, &account, call.body).await;
            }
            STANDARD => {
                let wait = self.quoted.limited(&self.limits, &call.address()).await;
                return match wait {
                    Some(seconds) => Ok(previews::limited(seconds)),
                    None => previews::standard(&self.terms, call.body).await,
                };
            }
            UNLISTED | UNLISTED_PRICES | UNLISTED_CONFIRM if rule.method != Method::GET => {
                let caller = call.signed_in()?;
                let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
                let step = match rule.path {
                    UNLISTED_PRICES => unlisted_changes::Step::Price,
                    UNLISTED_CONFIRM => unlisted_changes::Step::Confirm,
                    _ => unlisted_changes::Step::Start,
                };
                return unlisted_changes::change(db, &maker, step, call.body).await;
            }
            SUMMARY => return public::summary(db, named("productId")).await,
            OFFERED => return public::listings(db, photos, named("productId"), query).await,
            RATED => return reviews::summary(db, named("accountId")).await,
            REVIEWS => {
                let caller = call.caller.as_ref();
                return reviews::public(db, caller, named("accountId"), query).await;
            }
            CHIPS => return metrics::chips(db, named("accountId")).await,
            SUBMIT | UPDATE | WITHDRAW | REPLY => return self.write(rule, call).await,
            REPORT | REPORT_LISTING => return self.report(rule, call, acting).await,
            ATTEMPT => return self.became(call, acting.as_ref()).await,
            _ => {}
        }
        let caller = call.signed_in()?;
        let account = &caller.account_id;
        // A match tells of the seller's own listings and stock.
        if matches!(rule.path, MATCHES | MATCH | ACCEPT_TERMS) && !caller.may(LISTINGS_VIEW) {
            return Ok(forbidden());
        }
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
            SUBMITTED => offers::submitted(db, account, query).await,
            SUBMITTED_ONE => offers::submitted_one(db, account, named("id")).await,
            OFFER => offers::public_one(db, named("id")).await,
            MATCHES => offers::matched(db, account, query).await,
            MATCH => offers::matched_one(db, account, named("id")).await,
            ACCEPT_TERMS => {
                let (terms, id) = (&self.terms, named("id"));
                offer_acceptance::preview(db, terms, account, id, query).await
            }
            POLICIES => offer_policies::list(db, account, query).await,
            POLICY => Ok(offer_policies::single(db, account, named("id")).await),
            PAYMENT => offer_payment::read(db, account).await,
            WRITTEN => reviews::written(db, account, query).await,
            RECEIVED => reviews::received(db, account, query).await,
            OPPORTUNITY => reviews::opportunity(db, account, named("orderId")).await,
            REVIEW => reviews::single(db, account, named("id")).await,
            METRICS => metrics::own(db, account).await,
            UNLISTED => Ok(Answer::ok(unlisted::read(db, account).await?)),
            UNLISTED_ITEMS => unlisted::list(db, account, query).await,
            GATE => gate::in_force(db).await,
            GATE_ONE => gate::single(db, named("id")).await,
            EVIDENCE => evidence_policy::overview(db).await,
            SELECTORS => evidence_policy::selectors(db, &evidence_policy::Search::of(query)).await,
            _ => Err(unhandled()),
        }
    }

    /// What a buyer changes of their own offers, and what a seller says no to.
    async fn offer(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        let caller = call.signed_in()?;
        let may = match rule.path {
            DECLINE | ACCEPT => caller.may(LISTINGS_VIEW),
            SUBMITTED if acting.as_ref().is_some_and(is_guest) => return Ok(unregistered()),
            SUBMITTED => may_submit(caller, acting.as_ref()),
            _ => may_change_own(caller, acting.as_ref()),
        };
        if !may {
            return Ok(forbidden());
        }
        if rule.path == SUBMITTED {
            let key = format!("account:{}", caller.account_id);
            if let Some(seconds) = self.offering.limited_as_made(&key) {
                return Ok(limited(offer_changes::BY_ACCOUNT, seconds));
            }
            if let Some(seconds) = self.offered_from.limited_as_made(&call.address()) {
                return Ok(limited(offer_changes::BY_ADDRESS, seconds));
            }
        }
        if rule.path == ACCEPT
            && let Some(refused) = self.accepting.refuse(&caller.account_id, &call.address())
        {
            return Ok(refused);
        }
        let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
        let (db, admission, id) = (&self.db, &self.admission, call.params.get("id"));
        let step = match rule.path {
            SUBMITTED => return offer_changes::submit(db, &maker, call.body).await,
            OFFER_PRICE => return offer_changes::price(db, &maker, id, call.body).await,
            DECLINE => return offer_changes::decline(db, &maker, id, call.body).await,
            ACCEPT => {
                let market = offer_acceptance::Market {
                    db,
                    prices: &self.market,
                    terms: &self.terms,
                    orders: &self.orders,
                    outside: &self.outside,
                };
                return offer_acceptance::accept(market, &maker, id, call.body).await;
            }
            COMMAND => {
                let market = &self.market;
                return policy_changes::command(db, market, &maker, id, call.body).await;
            }
            PAYMENT_COMMAND => return payment_changes::command(db, &maker, call.body).await,
            BULK => return offer_lifecycle::many(db, admission, &maker, call.body).await,
            PAUSE => offer_lifecycle::Step::Pause,
            RESUME => offer_lifecycle::Step::Resume,
            WITHDRAW_OFFER => offer_lifecycle::Step::Withdraw,
            _ => return Err(unhandled()),
        };
        offer_lifecycle::change(db, admission, &maker, step, id).await
    }

    /// What became of a change, for whoever may send it.
    async fn became(&self, call: Call, acting: Option<&Acting>) -> Result<Answer, Failed> {
        let caller = call.signed_in()?;
        let sent = Sent::asked(&call.query);
        let may = match sent.map_or(Whose::Anyone, Sent::whose) {
            Whose::Submitter if acting.is_some_and(is_guest) => return Ok(unregistered()),
            Whose::Submitter => may_submit(caller, acting),
            Whose::Seller => caller.may(OFFERS_MANAGE),
            Whose::Buyer => may_change_own(caller, acting),
            Whose::Anyone => true,
        };
        if !may {
            return Ok(forbidden());
        }
        let (account, id) = (&caller.account_id, call.params.get("attemptId"));
        Ok(recovery::single(&self.db, account, id, sent, &call.query).await)
    }

    /// The photos a seller sends of a listing, or takes away.
    async fn photo(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let caller = call.signed_in()?;
        let (id, photo) = (call.params.get("id"), call.params.get("photoId"));
        if rule.path == PHOTO_JPEG {
            // Nothing is stored for one, so whatever can't be done here can be asked for again.
            room::changes_only_databases();
            let account = &caller.account_id;
            if !listing_photo_files::is_address(id, photo) {
                return Ok(previews::misnamed());
            }
            if !self.studio.is_open() {
                return Ok(Answer::relayed());
            }
            return match self.downloaded.limited(&self.limits, account).await {
                Some(seconds) => Ok(limited(listing_photo_files::SURFACE, seconds)),
                None => self.studio.jpeg(&self.db, account, id, photo).await,
            };
        }
        let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
        let step = match rule.path {
            PHOTO_REPLACED => listing_photo_files::Step::Replace(photo),
            _ => listing_photo_files::Step::Add,
        };
        let (db, headers) = (&self.db, &call.headers);
        listing_photo_files::change(db, &maker, &self.studio, step, id, headers, call.body).await
    }

    /// What an operator changes of the policies.
    async fn decide(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let caller = call.signed_in()?;
        let maker = policies::Maker::new(caller, call.trace.clone(), call.commits.clone());
        let (db, maker, id) = (&self.db, &maker, call.params.get("id"));
        match rule.path {
            GATE => gate::change(db, maker, None, call.body).await,
            GATE_ONE => gate::change(db, maker, Some(id), call.body).await,
            DRAFTS => evidence_policy::draft(db, maker, call.body).await,
            ROLLBACK => evidence_policy::rollback(db, maker, id).await,
            VALIDATE => evidence_steps::validate(db, maker, id).await,
            REJECT => evidence_steps::reject(db, maker, id).await,
            PUT_IN_FORCE => evidence_steps::activate(db, maker, id, call.body).await,
            _ => Err(unhandled()),
        }
    }

    /// What a guest would sell. Whoever claims it names the guest too.
    async fn draft(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let guest = match drafts::guest(&call) {
            Ok(guest) => guest,
            Err(refused) => return Ok(refused),
        };
        if rule.path == CLAIM {
            let account = &call.signed_in()?.account_id;
            return drafts::claim(&self.db, &guest, call.params.get("id"), account).await;
        }
        let wait = self.drafted.limited(&self.limits, &call.address()).await;
        match wait {
            Some(seconds) => Ok(drafts::limited(seconds)),
            None => drafts::keep(&self.db, &guest, call.body).await,
        }
    }

    async fn write(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let caller = call.signed_in()?;
        let key = format!("account:{}", caller.account_id);
        let limiter = (rule.path != WITHDRAW).then_some(&self.authored);
        if let Some(seconds) = limiter.and_then(|limiter| limiter.limited_as_made(&key)) {
            return Ok(limited(authoring::SURFACE, seconds));
        }
        let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
        let (db, id) = (&self.db, call.params.get("id"));
        match rule.path {
            SUBMIT => authoring::submit(db, &maker, call.body).await,
            UPDATE => authoring::update(db, &maker, id, call.body).await,
            WITHDRAW => authoring::withdraw(db, &maker, id).await,
            REPLY => authoring::reply(db, &maker, id, call.body).await,
            _ => Err(unhandled()),
        }
    }

    /// What somebody says is wrong with a review or a listing. Both are counted together.
    async fn report(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        // Whoever checks out without an account reports a listing as a visitor does.
        let is_guest = rule.path == REPORT_LISTING && acting.as_ref().is_some_and(is_checkout);
        let by = match &call.caller {
            Some(caller) if caller.account_id.is_empty() => return Err(unhandled()),
            Some(caller) if !is_guest => {
                let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
                Reporter::account(maker)
            }
            guest => {
                let guest = guest.as_ref().map(|guest| &*guest.account_id);
                match Reporter::visitor(&call, guest) {
                    Ok(visitor) => visitor,
                    Err(refused) => return Ok(refused),
                }
            }
        };
        let key = by.counted(&call.address());
        if let Some(seconds) = self.reported.limited_as_made(&key) {
            return Ok(limited(reports::SURFACE, seconds));
        }
        let about = match rule.path {
            REPORT => &reports::REVIEW,
            _ => &reports::LISTING,
        };
        reports::submit(&self.db, about, &by, call.params.get("id"), call.body).await
    }
}

/// What a rule changes of the seller's settings.
fn step(rule: &Rule) -> Option<Step> {
    Some(match (rule.path, &rule.method) {
        (CAPACITY, &Method::POST) => Step::Limit,
        (CAPACITY, &Method::DELETE) => Step::Unlimit,
        (LEAVE, _) => Step::Leave,
        (RETURN, _) => Step::Return,
        (WINDOW, &Method::POST) => Step::Plan,
        (WINDOW, _) => Step::Stay,
        _ => return None,
    })
}

/// What a rule changes of a listing.
fn listing_step(rule: &Rule) -> Option<listing_changes::Step> {
    Some(match rule.path {
        PRICE => listing_changes::Step::Price,
        PURCHASE_LIMITS => listing_changes::Step::Limit,
        CERTIFICATION => listing_changes::Step::Certify,
        PAUSE_LISTING => listing_changes::Step::Pause,
        WITHDRAW_LISTING => listing_changes::Step::Withdraw,
        _ => return None,
    })
}

/// What a rule changes of a listing's photos.
fn photo_step(rule: &Rule) -> Option<listing_photo_changes::Step> {
    Some(match rule.path {
        PHOTO_ORDER => listing_photo_changes::Step::Reorder,
        PHOTO_SAID => listing_photo_changes::Step::Classify,
        PHOTO_VIEWS => listing_photo_changes::Step::View,
        PHOTO => listing_photo_changes::Step::Remove,
        _ => return None,
    })
}

/// What a rule changes of a listing beside its item's others.
fn stock_step(rule: &Rule) -> Option<listing_stock::Step> {
    Some(match rule.path {
        QUANTITY => listing_stock::Step::Quantity,
        PUBLISH => listing_stock::Step::Publish,
        _ => return None,
    })
}

/// The role of whoever checks out without an account.
const GUEST: &str = "guest-buyer";

/// `sessionProvenance` of `guest-checkout`: a person in that role has a session, and a checkout has none.
fn is_checkout(acting: &Acting) -> bool {
    is_guest(acting) && acting.session_id.is_none()
}

fn is_guest(acting: &Acting) -> bool {
    acting.role_key == GUEST
}

/// A person needs no more than an account to make an offer, and an agent does.
fn may_submit(caller: &Caller, acting: Option<&Acting>) -> bool {
    acting.is_some_and(|by| by.session_id.is_some()) || caller.may(OFFERS_MANAGE)
}

/// Those who made an offer before their email was verified may change it as well.
fn may_change_own(caller: &Caller, acting: Option<&Acting>) -> bool {
    caller.may(OFFERS_MANAGE) || acting.is_some_and(|by| by.withheld.contains(&OFFERS_MANAGE))
}

fn unregistered() -> Answer {
    Answer::error(
        StatusCode::FORBIDDEN,
        "account_registration_required",
        "Register or sign in before submitting an offer.",
    )
}

fn forbidden() -> Answer {
    Answer::error(StatusCode::FORBIDDEN, "authorization_forbidden", FORBIDDEN)
}

/// `getBooleanEnv`
fn is_on(setting: &str) -> bool {
    let setting = setting.trim().to_lowercase();
    matches!(setting.as_str(), "1" | "true" | "yes" | "on")
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Commits, Query};
    use http::HeaderMap;
    use serde_json::Value;
    use std::{collections::HashMap, time::Duration};

    const KEY: &str = "0123456789abcdefghijkl_pauseListing";

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        let permissions = vec!["listings.view", "offers.view", "offers.manage"];
        answered_to(rule, query, permissions).await
    }

    async fn answered_to(
        rule: &'static Rule,
        query: &str,
        permissions: Vec<&'static str>,
    ) -> Result<Answer, Failed> {
        let call = call(rule, query, permissions);
        (CONTEXT.answers)(&hosted(&[])).answer(rule, call).await
    }

    fn hosted(settings: &[(&'static str, &str)]) -> Hosted {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let settings = settings.iter();
        Hosted::new(
            HashMap::from(
                [
                    NAME, TERMS, IDENTITY, PRICING, INVENTORY, ORDERING, CHANNELS, CONTROL,
                ]
                .map(|name| (name, pool.clone())),
            ),
            settings
                .map(|(name, value)| (*name, (*value).to_owned()))
                .collect(),
            Arc::new(Limits::new(pool)),
        )
    }

    fn call(rule: &'static Rule, query: &str, permissions: Vec<&'static str>) -> Call {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions,
        };
        let path = rule.path.split('/').map(|segment| match segment {
            "{id}" if rule.path.contains("/offers/") => "off_1",
            "{id}" | "{productId}" => "lst_1",
            "{batchId}" => KEY,
            segment => segment,
        });
        Call {
            caller: (rule.access != Access::Open).then_some(caller),
            params: rule.params(&path.collect::<Vec<_>>().join("/")),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        }
    }

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        let query = "name=Shelf&family=listing.pause&bulk=false&targets=[{\"listingId\":\"lst_1\",\"target\":{\"kind\":\"native-marketplace\"}}]";
        for rule in CONTEXT.mount.rules {
            // It takes no name it does not know.
            let query = if rule.path == UNLISTED_ITEMS {
                ""
            } else {
                query
            };
            let told = answered(rule, query).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            match rule.path {
                // Whatever keeps a price or a batch from being read is answered alike.
                TARGETS => assert_eq!(told.unwrap().status, StatusCode::CONFLICT),
                BATCH => assert_eq!(told.unwrap().body["phase"], "ambiguous"),
                POLICY => {
                    let told = told.unwrap();
                    assert_eq!(told.status, StatusCode::CONFLICT);
                    assert_eq!(told.body["error"]["code"], "history_incomplete");
                }
                ACTIVATE => {
                    let told = told.unwrap();
                    assert_eq!(told.status, StatusCode::FORBIDDEN);
                    assert_eq!(told.body["error"]["code"], "permission_required");
                }
                // No setting opens them.
                PAUSE | RESUME | WITHDRAW_OFFER => {
                    let told = told.unwrap();
                    assert_eq!(told.status, StatusCode::SERVICE_UNAVAILABLE);
                }
                // No setting says where a photo is kept.
                PHOTOS | PHOTO_REPLACED => assert!(told.unwrap().is_relayed()),
                SUBMITTED if rule.method == Method::GET => assert!(told.is_err()),
                // Nobody has said anything yet.
                GATE | GATE_ONE | CAPACITY | UNLISTED | LISTINGS if rule.method == Method::GET => {
                    assert!(told.is_err())
                }
                GATE | GATE_ONE | SUBMIT | REPLY | REPORT | REPORT_LISTING | DRAFTS | CAPACITY
                | LEAVE | RETURN | WINDOW | UNLISTED | UNLISTED_PRICES | UNLISTED_CONFIRM
                | DRAFT | CLAIM | READINESS | PREVIEW | STANDARD | SUBMITTED | OFFER_PRICE
                | DECLINE | ACCEPT | ACCEPT_TERMS | BULK | COMMAND | PAYMENT_COMMAND | PRICE
                | PURCHASE_LIMITS | CERTIFICATION | PAUSE_LISTING | WITHDRAW_LISTING | QUANTITY
                | PUBLISH | LISTINGS | PRICES | BATCHED | PREPARE | RETRY | PUT_IN_FORCE
                | ATTEMPT | PHOTO_JPEG | PHOTO_VIEWS => {
                    let told = told.unwrap();
                    assert_eq!(told.status, StatusCode::BAD_REQUEST, "{}", rule.path);
                }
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
            (ATTEMPT, "kind=listing.pause", "invalid_attempt"),
            (SUBMITTED, "limit=ten", "invalid_query"),
            (MATCHES, "offset=1.5", "invalid_query"),
            (POLICIES, "after=a%20b", "invalid_authority"),
            (POLICIES, "limit=ten", "invalid_query"),
            (WRITTEN, "limit=ten", "invalid_query"),
            (RECEIVED, "offset=1.5", "invalid_query"),
            (REVIEWS, "offset=Infinity", "invalid_query"),
            (UNLISTED_ITEMS, "limit=0", "invalid-request"),
            (UNLISTED_ITEMS, "page=1", "invalid-request"),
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
    async fn a_match_is_told_to_who_may_see_the_listings_too() {
        for path in [MATCHES, MATCH, ACCEPT_TERMS] {
            let refused = answered_to(rule(path), "", vec!["offers.view"]).await;
            let refused = refused.unwrap();
            assert_eq!(refused.status, StatusCode::FORBIDDEN, "{path}");
            assert_eq!(refused.body["error"]["code"], "authorization_forbidden");
        }
    }

    /// A person makes an offer with an account alone, and an agent as the agent may. Whoever made one before
    /// their email was verified may change it too.
    #[tokio::test]
    async fn an_offer_is_made_and_changed_by_whoever_may() {
        let withheld = || Acting {
            withheld: vec![OFFERS_MANAGE],
            ..acting("owner", Some("ses_1"))
        };
        let (guest, person) = (acting(GUEST, None), acting("viewer", Some("ses_1")));
        let (none, manage) = (Vec::new, || vec![OFFERS_MANAGE]);
        for (path, acting, permissions, status) in [
            (SUBMITTED, guest, none(), 403),
            (SUBMITTED, person.clone(), none(), 400),
            (SUBMITTED, acting("owner", None), none(), 403),
            (SUBMITTED, acting("owner", None), manage(), 400),
            (OFFER_PRICE, person.clone(), none(), 403),
            (OFFER_PRICE, withheld(), none(), 400),
            (OFFER_PRICE, acting("owner", None), manage(), 400),
            (BULK, person.clone(), none(), 403),
            (BULK, withheld(), none(), 400),
            (PAUSE, person, none(), 403),
            (PAUSE, withheld(), none(), 503),
            // Declining is a seller's, who sees the listings too.
            (DECLINE, withheld(), manage(), 403),
            (DECLINE, withheld(), vec![LISTINGS_VIEW, OFFERS_MANAGE], 400),
            (ACCEPT, withheld(), manage(), 403),
            (ACCEPT, withheld(), vec![LISTINGS_VIEW, OFFERS_MANAGE], 400),
        ] {
            let rule = changing(path);
            let call = call(rule, "", permissions);
            let answers = (CONTEXT.answers)(&hosted(&[]));
            let told = answers.answer_acting(rule, call, Some(acting)).await;
            assert_eq!(told.unwrap().status, status, "{path}");
        }
        // What became of one is told to who may send it, and of anything else to every account.
        for (kind, acting, permissions, status) in [
            ("offer.submit", acting(GUEST, Some("ses_1")), manage(), 403),
            ("offer.submit", acting("viewer", Some("ses_1")), none(), 400),
            ("offer.submit", acting("owner", None), none(), 403),
            ("offer.decline", withheld(), none(), 403),
            ("offer.accept", withheld(), manage(), 400),
            ("offer.update-price", withheld(), none(), 400),
            (
                "offer-policy.command",
                acting("viewer", Some("ses_1")),
                none(),
                403,
            ),
            (
                "listing.pause",
                acting("viewer", Some("ses_1")),
                none(),
                400,
            ),
            ("nothing", acting("viewer", Some("ses_1")), none(), 400),
        ] {
            let call = call(rule(ATTEMPT), &format!("kind={kind}"), permissions);
            let answers = (CONTEXT.answers)(&hosted(&[]));
            let told = answers
                .answer_acting(rule(ATTEMPT), call, Some(acting))
                .await;
            assert_eq!(told.unwrap().status, status, "{kind}");
        }
        let call = call(changing(SUBMITTED), "", Vec::new());
        let answers = (CONTEXT.answers)(&hosted(&[]));
        let told = answers.answer_acting(changing(SUBMITTED), call, Some(acting(GUEST, None)));
        let told = told.await.unwrap();
        assert_eq!(told.body["error"]["code"], "account_registration_required");
    }

    fn acting(role: &str, session: Option<&str>) -> Acting {
        Acting {
            membership_id: "mbr_1".into(),
            role_key: role.into(),
            session_id: session.map(str::to_owned),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        }
    }

    fn changing(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules
            .find(|rule| rule.path == path && rule.method != Method::GET)
            .unwrap()
    }

    /// An account makes and accepts so many offers a day from wherever it is, and an address so many an hour for
    /// whomever.
    #[tokio::test]
    async fn offers_are_counted_by_account_and_by_address() {
        let few = [
            (
                "CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_MAX",
                "3",
            ),
            ("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_MAX", "2"),
            (
                "CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_ACCOUNT_MAX",
                "2",
            ),
            ("CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_IP_MAX", "4"),
        ];
        let making = [offer_changes::BY_ACCOUNT, offer_changes::BY_ADDRESS];
        let accepting = [offer_acceptance::BY_ACCOUNT, offer_acceptance::BY_ADDRESS];
        for (path, surfaces, settings, by_account, by_address) in [
            (SUBMITTED, making, &[][..], 50, 20),
            (SUBMITTED, making, &few, 3, 2),
            (ACCEPT, accepting, &[], 100, 60),
            (ACCEPT, accepting, &few, 2, 4),
        ] {
            let answers = (CONTEXT.answers)(&hosted(settings));
            let surface = async |account: &str, address: &str| {
                let rule = changing(path);
                let mut call = call(rule, "", vec![LISTINGS_VIEW, OFFERS_MANAGE]);
                call.headers
                    .insert("x-forwarded-for", address.parse().unwrap());
                call.caller.as_mut().unwrap().account_id = account.into();
                let told = answers.clone().answer(rule, call).await.unwrap();
                told.body["error"]["surface"].clone()
            };
            for n in 0..by_account {
                let address = format!("192.0.2.{n}");
                assert_eq!(surface("acc_1", &address).await, serde_json::Value::Null);
            }
            let refused = surface("acc_1", "192.0.2.200").await;
            assert_eq!(refused, surfaces[0]);
            for n in 0..by_address {
                let account = format!("acc_of_{n}");
                let told = surface(&account, "192.0.2.201").await;
                assert_eq!(told, serde_json::Value::Null);
            }
            let refused = surface("acc_2", "192.0.2.201").await;
            assert_eq!(refused, surfaces[1]);
            assert_eq!(
                surface("acc_2", "192.0.2.202").await,
                serde_json::Value::Null
            );
        }
    }

    /// What is written in reviews is counted together, and what is reported by itself.
    #[tokio::test]
    async fn an_account_writes_and_reports_so_often_in_ten_minutes() {
        let few = [
            (
                "CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_MAX",
                "3",
            ),
            (
                "CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_MAX",
                "1",
            ),
        ];
        let off = [("CHASE_SETS_RATE_LIMITS_DISABLED", "true")];
        for (settings, writes, reports) in [(&[][..], 30, 5), (&few, 3, 1), (&off, 40, 40)] {
            let answers = (CONTEXT.answers)(&hosted(settings));
            let status = async |path| {
                let call = call(rule(path), "", vec!["reputation.manage"]);
                match answers.clone().answer(rule(path), call).await {
                    Ok(told) => (told.status.as_u16(), told.body["error"]["surface"].clone()),
                    Err(_) => (500, Value::Null),
                }
            };
            for path in [SUBMIT, UPDATE, REPLY].into_iter().cycle().take(writes) {
                // A changed review is looked for before what it says is.
                let told = if path == UPDATE { 500 } else { 400 };
                assert_eq!(status(path).await.0, told, "{path}");
            }
            for path in [REPORT, REPORT_LISTING].into_iter().cycle().take(reports) {
                assert_eq!(status(path).await.0, 400);
            }
            if settings == off {
                continue;
            }
            for path in [SUBMIT, UPDATE, REPLY] {
                assert_eq!(
                    status(path).await,
                    (429, "marketplace.review.authoring".into())
                );
            }
            for path in [REPORT, REPORT_LISTING] {
                assert_eq!(
                    status(path).await,
                    (429, "marketplace.report-listing.submit".into())
                );
            }
            // Taking a review back is not limited. It asks the database.
            let call = call(rule(WITHDRAW), "", vec!["reputation.manage"]);
            assert!(answers.clone().answer(rule(WITHDRAW), call).await.is_err());
        }
    }

    /// What a guest keeps is counted by address, whoever the guest is, before it is read.
    #[tokio::test]
    async fn guests_at_one_address_keep_so_much_in_ten_minutes() {
        let answers = (CONTEXT.answers)(&hosted(&[]));
        let told = async |guest: &str, address: &str| {
            let mut call = call(rule(DRAFT), "", Vec::new());
            for (name, value) in [
                ("x-marketplace-anonymous-listing-draft-id", guest),
                ("x-forwarded-for", address),
            ] {
                call.headers.insert(name, value.parse().unwrap());
            }
            let told = answers.clone().answer(rule(DRAFT), call).await.unwrap();
            told.body["error"]["code"].as_str().unwrap().to_owned()
        };
        for n in 0..30 {
            let guest = format!("anon_{n}");
            let code = told(&guest, "192.0.2.1").await;
            assert_eq!(code, "listing_price_currency_invalid");
            // One who is not named is not counted.
            for nobody in ["somebody", "anon_", " anon_ "] {
                let code = told(nobody, "192.0.2.1").await;
                assert_eq!(code, "anonymous_listing_draft_required");
            }
        }
        let code = told("anon_1", "192.0.2.1").await;
        assert_eq!(code, "anonymous_request_rate_limited");
        let code = told("anon_1", "192.0.2.2").await;
        assert_eq!(code, "listing_price_currency_invalid");
    }

    /// A visitor reports as often as an account, by the name the page gave.
    #[tokio::test]
    async fn visitors_at_one_address_report_so_often_in_ten_minutes() {
        let answers = (CONTEXT.answers)(&hosted(&[]));
        let told = async |visitor: &str, address: &str| {
            let mut call = call(rule(REPORT_LISTING), "", Vec::new());
            call.caller = None;
            call.headers
                .insert("x-forwarded-for", address.parse().unwrap());
            let header = "x-marketplace-anonymous-report-id";
            call.headers.insert(header, visitor.parse().unwrap());
            let told = answers.clone().answer(rule(REPORT_LISTING), call).await;
            told.unwrap().body["error"]["code"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let (one, other) = ("192.0.2.1", "192.0.2.2");
        for visitor in 0..5 {
            // Another name is no other visitor.
            let named = format!(" anon_{visitor} ");
            assert_eq!(told(&named, one).await, "validation_failed");
            // One who is not named is not counted.
            for nobody in ["somebody", "anon_", " anon_ "] {
                assert_eq!(told(nobody, one).await, "reporter_required");
            }
        }
        assert_eq!(told("anon_9", one).await, "rate_limited");
        assert_eq!(told("anon_0", other).await, "validation_failed");
    }

    /// So is what anyone asks of the standard terms.
    #[tokio::test]
    async fn one_address_asks_for_the_standard_terms_so_often() {
        let answers = (CONTEXT.answers)(&hosted(&[]));
        let told = async |address: &str| {
            let mut call = call(rule(STANDARD), "", Vec::new());
            call.headers
                .insert("x-forwarded-for", address.parse().unwrap());
            let told = answers.clone().answer(rule(STANDARD), call).await;
            told.unwrap().status
        };
        for _ in 0..120 {
            // It has no price.
            assert_eq!(told("192.0.2.1").await, StatusCode::BAD_REQUEST);
        }
        assert_eq!(told("192.0.2.1").await, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(told("192.0.2.2").await, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn a_place_without_a_name_is_none_there_is() {
        let told = answered(rule(LOCATION), "name=%20").await.unwrap();
        assert_eq!(told.body["exists"], false);
    }
}
