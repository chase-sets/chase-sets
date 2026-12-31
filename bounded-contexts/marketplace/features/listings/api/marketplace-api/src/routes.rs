//! The routes themselves: who may call each, and the read behind it. `api.ts` and `route.ts`.

use crate::{
    IDENTITY, NAME, TERMS, account, authoring, batches,
    changes::{Maker, limited},
    drafts, evidence, evidence_policy, fees, gate, listings, metrics, offer_payment,
    offer_policies, offers, previews, public, reports, reviews,
    seller_settings::{self, Step},
    supply, targets, unlisted, unlisted_changes,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Limit, Limiter, Limits,
    Mount, Projection, Refusals, Rule, Setting, Subscription, Waits,
};
use chase_sets_event_store::Pool;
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
const LEAVE: &str = "/api/marketplace/account/listing-availability/disable";
const RETURN: &str = "/api/marketplace/account/listing-availability/enable";
const WINDOW: &str = "/api/marketplace/account/listing-availability/away-window";
const SUBMITTED: &str = "/api/marketplace/account/offers/submitted";
const SUBMITTED_ONE: &str = "/api/marketplace/account/offers/submitted/{id}";
const OFFER: &str = "/api/marketplace/account/offers/public/{id}";
const MATCHES: &str = "/api/marketplace/account/offers/matches";
const MATCH: &str = "/api/marketplace/account/offers/matches/{id}";
const POLICIES: &str = "/api/marketplace/account/offer-policies";
const POLICY: &str = "/api/marketplace/account/offer-policies/{id}";
const PAYMENT: &str = "/api/marketplace/account/offer-payment";
const SUMMARY: &str = "/api/marketplace/products/{productId}/market-summary";
const OFFERED: &str = "/api/marketplace/products/{productId}/listings";
const WRITTEN: &str = "/api/marketplace/reviews/written";
const RECEIVED: &str = "/api/marketplace/reviews/received";
const OPPORTUNITY: &str = "/api/marketplace/reviews/opportunities/orders/{orderId}";
const REVIEW: &str = "/api/marketplace/reviews/{id}";
const SUBMIT: &str = "/api/marketplace/reviews";
const UPDATE: &str = "/api/marketplace/reviews/{id}/update";
const WITHDRAW: &str = "/api/marketplace/reviews/{id}/withdraw";
const REPLY: &str = "/api/marketplace/reviews/{id}/reply";
const REPORT: &str = "/api/marketplace/reviews/{id}/report";
const RATED: &str = "/api/marketplace/accounts/{accountId}/review-summary";
const REVIEWS: &str = "/api/marketplace/accounts/{accountId}/reviews";
const METRICS: &str = "/api/marketplace/account/seller-metrics";
const CHIPS: &str = "/api/marketplace/accounts/{accountId}/behavioral-metrics-chips";
const UNLISTED: &str = "/api/marketplace/account/unlisted-stock";
const UNLISTED_ITEMS: &str = "/api/marketplace/account/unlisted-stock/items";
const UNLISTED_PRICES: &str = "/api/marketplace/account/unlisted-stock/prices";
const UNLISTED_CONFIRM: &str = "/api/marketplace/account/unlisted-stock/confirm";
const GATE: &str = "/api/marketplace/listing-gate-policy";
const GATE_ONE: &str = "/api/marketplace/listing-gate-policy/{id}";

const EVIDENCE: &str = "/api/marketplace/listing-evidence-policy";
const DRAFTS: &str = "/api/marketplace/listing-evidence-policy/drafts";
const ROLLBACK: &str = "/api/marketplace/listing-evidence-policy/documents/{id}/rollback-draft";
const SELECTORS: &str = "/api/marketplace/listing-evidence-policy/selectors";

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

const LISTINGS_VIEW: &str = "listings.view";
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
    change(Method::POST, path, "listings.manage", CODES)
}

const OPERATORS: Refusals = Refusals {
    signed_out: Some("Authentication is required."),
    forbidden: Some("You do not have permission to manage Listing Evidence Policy."),
};

/// A read of an operator's.
const fn operator_read(path: &'static str, waits: Waits) -> Rule {
    permitted(path, "listing-evidence-policy.view", OPERATORS, waits)
}

/// A new draft of the policy of evidence.
const fn draft(path: &'static str) -> Rule {
    change(
        Method::POST,
        path,
        "listing-evidence-policy.draft",
        OPERATORS,
    )
}

/// A change of what a seller sets for the whole account.
const fn seller_change(method: Method, path: &'static str) -> Rule {
    change(method, path, "listings.manage", WORDS)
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

/// A read of the reviews an account wrote or was given.
const fn review_read(path: &'static str, waits: Waits) -> Rule {
    permitted(path, REPUTATION_VIEW, WORDS, waits)
}

/// Writing a review, or in one.
const fn review_write(path: &'static str) -> Rule {
    change(Method::POST, path, "reputation.manage", WORDS)
}

/// Reporting a review, which every account may.
const REPORTING: Rule = Rule {
    method: Method::POST,
    path: REPORT,
    access: Access::SignedIn,
    refusals: Refusals {
        signed_out: Some(REPORTER_REQUIRED),
        forbidden: None,
    },
    waits: Waits::None,
};

pub const REPORTER_REQUIRED: &str = "Start a new report session before reporting this listing.";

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
            read(BATCH, Waits::All),
            offer_read(SUBMITTED, Waits::All),
            offer_read(SUBMITTED_ONE, Waits::On(&["marketplace-offer-projection"])),
            offer_read(OFFER, Waits::All),
            offer_read(MATCHES, MATCHED),
            offer_read(MATCH, MATCHED),
            standing_read(POLICIES),
            standing_read(POLICY),
            standing_read(PAYMENT),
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
            open(RATED),
            for_anyone(REVIEWS, Access::Optional),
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
            draft(DRAFTS),
            draft(ROLLBACK),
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
            "marketplace-channel-sale-quantity-reaction": "inventory" "v2";
            "marketplace-seller-metrics-payment-dispute-source-projection": "payments" "v1";
            "marketplace.buyer-payment-instrument-projection": "payments" "v1";
            "marketplace.offer-payment-authorization-projection": "marketplace" "v1";
            "marketplace.offer-payment-authorization-reconcile": "marketplace" "v1";
        },
    },
    reads: &[TERMS, IDENTITY],
    settings: &[
        setting(PHOTO_BASE),
        setting(PHOTO_STORAGE),
        setting(ENVIRONMENT),
        setting(CATALOG_BASE),
        setting(PROFILE),
        setting("CHASE_SETS_RATE_LIMITS_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_DISABLED"),
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    terms: previews::Terms,
    photos: Option<Base>,
    /// What an account writes in reviews.
    authored: Limiter,
    /// What an account reports.
    reported: Limiter,
    /// What is kept for guests at one address.
    drafted: Limiter,
    /// What anyone at one address asks of the standard terms.
    quoted: Limiter,
    limits: Arc<Limits>,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        let in_ten_minutes = |max| Limit {
            max,
            window_ms: 10 * 60 * 1000,
            disabled: false,
        };
        let per_ten_minutes = |surface, key, max| {
            let limit = in_ten_minutes(max).configured(key, |name| hosted.setting(name));
            Limiter::new(surface, limit)
        };
        Self {
            // These two a policy can change.
            drafted: Limiter::new(drafts::SURFACE, in_ten_minutes(30)),
            quoted: Limiter::new(previews::SURFACE, in_ten_minutes(previews::MOST)),
            limits: hosted.limits.clone(),
            authored: per_ten_minutes(authoring::SURFACE, authoring::LIMIT_KEY, 30),
            reported: per_ten_minutes(reports::SURFACE, reports::LIMIT_KEY, 5),
            db: hosted.database(NAME),
            terms: previews::Terms {
                db: hosted.database(TERMS),
                accounts: hosted.database(IDENTITY),
            },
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
        if let Some(step) = step(rule) {
            let caller = call.signed_in()?;
            let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
            return seller_settings::change(db, &maker, step, &call.headers, call.body).await;
        }
        match rule.path {
            GATE | GATE_ONE | DRAFTS | ROLLBACK if rule.method != Method::GET => {
                return self.decide(rule, call).await;
            }
            DRAFT | CLAIM => return self.draft(rule, call).await,
            PREVIEW => {
                let account = call.signed_in()?.account_id.clone();
                return previews::listing(&self.terms, &account, call.body).await;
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
            SUBMIT | UPDATE | WITHDRAW | REPLY | REPORT => return self.write(rule, call).await,
            _ => {}
        }
        let caller = call.signed_in()?;
        let account = &caller.account_id;
        // A match tells of the seller's own listings and stock.
        if matches!(rule.path, MATCHES | MATCH) && !caller.may(LISTINGS_VIEW) {
            let refused =
                Answer::error(StatusCode::FORBIDDEN, "authorization_forbidden", FORBIDDEN);
            return Ok(refused);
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
            SELECTORS => evidence_policy::selectors(db).await,
            _ => Err(unhandled()),
        }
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
        let (surface, limiter) = match rule.path {
            REPORT => (reports::SURFACE, Some(&self.reported)),
            WITHDRAW => (authoring::SURFACE, None),
            _ => (authoring::SURFACE, Some(&self.authored)),
        };
        if let Some(seconds) = limiter.and_then(|limiter| limiter.limited_as_made(&key)) {
            return Ok(limited(surface, seconds));
        }
        let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
        let (db, id) = (&self.db, call.params.get("id"));
        match rule.path {
            SUBMIT => authoring::submit(db, &maker, call.body).await,
            UPDATE => authoring::update(db, &maker, id, call.body).await,
            WITHDRAW => authoring::withdraw(db, &maker, id).await,
            REPLY => authoring::reply(db, &maker, id, call.body).await,
            REPORT => reports::submit(db, &maker, id, call.body).await,
            _ => Err(unhandled()),
        }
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

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Caller, Commits, Query};
    use http::HeaderMap;
    use serde_json::Value;
    use std::{collections::HashMap, time::Duration};

    const KEY: &str = "0123456789abcdefghijkl_pauseListing";

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        answered_to(rule, query, vec!["listings.view", "offers.view"]).await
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
            HashMap::from([NAME, TERMS, IDENTITY].map(|name| (name, pool.clone()))),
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
                // Nobody has said anything yet.
                GATE | GATE_ONE | CAPACITY | UNLISTED if rule.method == Method::GET => {
                    assert!(told.is_err())
                }
                GATE | GATE_ONE | SUBMIT | REPLY | REPORT | DRAFTS | CAPACITY | LEAVE | RETURN
                | WINDOW | UNLISTED | UNLISTED_PRICES | UNLISTED_CONFIRM | DRAFT | CLAIM
                | READINESS | PREVIEW | STANDARD => {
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
        for path in [MATCHES, MATCH] {
            let refused = answered_to(rule(path), "", vec!["offers.view"]).await;
            let refused = refused.unwrap();
            assert_eq!(refused.status, StatusCode::FORBIDDEN, "{path}");
            assert_eq!(refused.body["error"]["code"], "authorization_forbidden");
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
            for _ in 0..reports {
                assert_eq!(status(REPORT).await.0, 400);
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
            assert_eq!(
                status(REPORT).await,
                (429, "marketplace.report-listing.submit".into())
            );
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
            let code = told("somebody", "192.0.2.1").await;
            assert_eq!(code, "anonymous_listing_draft_required");
        }
        let code = told("anon_1", "192.0.2.1").await;
        assert_eq!(code, "anonymous_request_rate_limited");
        let code = told("anon_1", "192.0.2.2").await;
        assert_eq!(code, "listing_price_currency_invalid");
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
