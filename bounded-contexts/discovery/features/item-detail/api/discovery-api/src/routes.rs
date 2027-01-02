//! The routes themselves: who may call each, and the read or the change behind it. `api.ts` and the route files of
//! the features it mounts.

use crate::{
    NAME, account,
    alerts::{Alerts, Change},
    budget, card_sets, categories,
    counts::Counts,
    guest_alerts, items,
    maker::Maker,
    market, meaning, printings, refusal, search,
    searching::Searching,
    set_directory, shopping,
    shopping_jobs::{self, Work},
    similar,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Context, Failed, Hosted, Limiter, Limits,
    Mount, Projection, Refusals, Rule, Setting, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use discovery_seller_overlay::collation::EnglishOfferCollation;
use http::Method;
use serde_json::Value;
use std::sync::Arc;

const LISTING: &str = "/api/marketplace/listings/{slug}";
const ACCOUNT: &str = "/api/marketplace/accounts/{slug}";
const SITEMAP_COUNTS: &str = "/api/marketplace/sitemap-entity-counts";
const SITEMAP_PAGE: &str = "/api/marketplace/sitemap-entities/{kind}/{page}";
const CATEGORIES: &str = "/api/marketplace/categories";
const CATEGORY: &str = "/api/marketplace/categories/{slug}";
const SETS: &str = "/api/marketplace/sets";
const SET: &str = "/api/marketplace/sets/{slug}";
pub const ITEMS: &str = "/api/marketplace/items";
const SUGGEST: &str = "/api/marketplace/items/suggest";
const CART_PREVIEW: &str = "/api/marketplace/items/bulk-cart-preview";
const PRINTINGS: &str = "/api/marketplace/items/card-variants";
const CARD_SETS: &str = "/api/marketplace/items/cards/sets";
pub const ITEM: &str = "/api/marketplace/items/{id}";
const SIMILAR: &str = "/api/marketplace/items/{id}/similar";
const OVERLAY: &str = "/api/marketplace/items/{id}/seller-overlay";
const RECENT_LISTS: &str = "/api/marketplace/account/saved-lists/recent";
const ALERTS: &str = "/api/marketplace/account/product-alerts";
const PAUSE: &str = "/api/marketplace/account/product-alerts/{id}/pause";
const RESUME: &str = "/api/marketplace/account/product-alerts/{id}/resume";
const DELETE: &str = "/api/marketplace/account/product-alerts/{id}/delete";
const CLAIM: &str = "/api/marketplace/account/product-alert-intents/{id}/claim";
const GUEST_ALERTS: &str = "/api/marketplace/guest/product-alert-intents";

pub const FEED_ROWS: &str = "/api/marketplace/google-shopping/feed-rows";
const MAINTENANCE: &str = "/api/marketplace/google-shopping/maintenance/preview";
const DIAGNOSTICS: &str = "/api/marketplace/google-shopping/diagnostics/snapshot";
pub const SYNC_JOB: &str = "/api/marketplace/google-shopping/sync-jobs/{jobId}";
const SYNC_JOB_EVENTS: &str = "/api/marketplace/google-shopping/sync-jobs/{jobId}/events";
pub const SYNC: &str = "/api/marketplace/google-shopping/sync-jobs";
pub const MAINTAIN: &str = "/api/marketplace/google-shopping/maintenance/sync-jobs";
pub const REFRESH: &str = "/api/marketplace/google-shopping/diagnostics/refresh-jobs";

const ITEM_PAGES: Waits = Waits::On(&[
    "discovery-item-detail-projection",
    "discovery-market-projection",
]);
const SUGGESTIONS: Waits = Waits::On(&[
    "discovery-search-item-projection",
    "discovery-item-detail-projection",
    "discovery-market-projection",
]);

const RECENT: Waits = Waits::On(&["discovery-saved-list-picker-projection"]);

const fn read(path: &'static str, access: Access, refusals: Refusals, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals,
        waits,
    }
}

const NONE: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};

const fn open(path: &'static str, waits: Waits) -> Rule {
    read(path, Access::Open, NONE, waits)
}

const OWN: Access = Access::Permission("accounts.view");
const OWN_LISTS: Refusals = Refusals {
    signed_out: Some("Sign in to manage Saved Lists."),
    forbidden: Some("This account cannot manage Saved Lists."),
};
const OWN_ALERTS: Refusals = Refusals {
    signed_out: Some("Sign in to manage Product Alerts."),
    forbidden: Some("This account cannot manage Product Alerts."),
};
const OPERATORS: Access = Access::Permission("google-shopping.manage");
const NO_OPERATOR: Refusals = Refusals {
    signed_out: Some(shopping::SIGNED_OUT),
    forbidden: Some(shopping::FORBIDDEN),
};

const fn operators(path: &'static str) -> Rule {
    read(path, OPERATORS, NO_OPERATOR, Waits::All)
}

/// A change looks at what is stored now, and waits for nothing.
const fn change(path: &'static str, access: Access, refusals: Refusals) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access,
        refusals,
        waits: Waits::None,
    }
}

pub const fn may(name: &'static str) -> Setting {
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
        rules: &[
            open(LISTING, Waits::All),
            open(ACCOUNT, Waits::All),
            open(SITEMAP_COUNTS, Waits::All),
            open(SITEMAP_PAGE, Waits::All),
            open(CATEGORIES, Waits::All),
            open(CATEGORY, Waits::All),
            open(SETS, Waits::All),
            open(SET, Waits::All),
            read(ITEMS, Access::Optional, NONE, Waits::All),
            open(SUGGEST, SUGGESTIONS),
            open(CART_PREVIEW, ITEM_PAGES),
            open(PRINTINGS, ITEM_PAGES),
            open(CARD_SETS, Waits::All),
            open(ITEM, ITEM_PAGES),
            open(SIMILAR, Waits::All),
            read(OVERLAY, Access::Optional, NONE, ITEM_PAGES),
            read(RECENT_LISTS, OWN, OWN_LISTS, RECENT),
            read(ALERTS, OWN, OWN_ALERTS, Waits::All),
            operators(FEED_ROWS),
            operators(MAINTENANCE),
            operators(DIAGNOSTICS),
            operators(SYNC_JOB),
            operators(SYNC_JOB_EVENTS),
            change(ALERTS, OWN, OWN_ALERTS),
            change(PAUSE, OWN, OWN_ALERTS),
            change(RESUME, OWN, OWN_ALERTS),
            change(DELETE, OWN, OWN_ALERTS),
            change(CLAIM, OWN, OWN_ALERTS),
            change(GUEST_ALERTS, Access::Open, NONE),
            change(SYNC, OPERATORS, NO_OPERATOR),
            change(MAINTAIN, OPERATORS, NO_OPERATOR),
            change(REFRESH, OPERATORS, NO_OPERATOR),
        ],
        relayed: &[],
        // In the order the TypeScript API waits for them, and tells of them when it gives up.
        projections: projections! {
            "discovery.offer-standing-projection": "marketplace" "v1";
            "discovery-product-alert-page-projection": "discovery" "v1";
            "discovery-saved-list-picker-projection": "collections" "v1";
            "discovery-reference-artwork-projection": "catalog" "v1";
            "discovery-category-projection": "catalog" "v2";
            "discovery-item-detail-projection": "catalog" "v3";
            "discovery-search-item-projection": "catalog" "v9";
            "discovery-google-shopping-feed-row-projection": "catalog" "v2";
            "discovery-market-projection":
                "catalog" "v2", "checkout" "v1", "identity" "v2", "inventory" "v1",
                "marketplace" "v3", "ordering" "v1";
            "discovery-product-alert-notification-projection": "marketplace" "v2";
            "discovery-listing-photo-projection": "marketplace" "v1";
            "platform-policy-document-projection": "discovery" "v1";
        },
    },
    reads: &[],
    settings: &[
        may(similar::EMBEDDINGS),
        may(meaning::RESCUE),
        may(meaning::KEY),
        may(meaning::MODEL),
        may(meaning::MOST),
        may(meaning::LIFE),
        may(meaning::LIMIT),
        may(meaning::STAND_IN),
        may(budget::MOST),
        may(budget::WINDOW),
        may(budget::DISABLED),
        may(budget::ALL_DISABLED),
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    discovery: Pool,
    collation: Arc<EnglishOfferCollation>,
    searching: Arc<Searching>,
    by_meaning: bool,
    sets: Counts<Value>,
    /// How often guests ask, counted by this process alone.
    guests: Limiter,
    limits: Arc<Limits>,
}

/// The order of English text, once for a host.
///
/// # Panics
/// When it is not built in. The host builds every context it knows in its tests, so this never waits
/// for a request.
pub fn collation(hosted: &Hosted) -> Arc<EnglishOfferCollation> {
    hosted.shared(|| EnglishOfferCollation::try_new().expect("the order of English text"))
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            discovery: hosted.database(NAME),
            searching: Searching::shared(hosted),
            collation: collation(hosted),
            by_meaning: similar::by_meaning(hosted.setting(similar::EMBEDDINGS)),
            sets: Counts::new(),
            guests: guest_alerts::limiter(),
            limits: hosted.limits.clone(),
        }
    }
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
        if rule.method == Method::POST {
            return self.change(rule, call).await;
        }
        let (db, query) = (&self.discovery, &call.query);
        let collation = &*self.collation;
        let given = |name| call.params.get(name);
        match rule.path {
            LISTING => market::listing(db, given("slug")).await,
            ACCOUNT => market::account(db, given("slug"), query).await,
            SITEMAP_COUNTS => market::sitemap_counts(db).await,
            SITEMAP_PAGE => market::sitemap_page(db, given("kind"), given("page")).await,
            CATEGORIES => categories::all(db, query).await,
            CATEGORY => categories::single(db, given("slug")).await,
            SETS => set_directory::sets(db, &self.sets, self.searching.turns()).await,
            SET => search::set(db, given("slug"), query).await,
            ITEMS => {
                let who = (call.caller.as_ref(), acting.as_ref());
                self.searching.items(db, query, who, call.trace).await
            }
            SUGGEST => search::suggest(db, query).await,
            PRINTINGS => printings::printings(db, query).await,
            CARD_SETS => card_sets::card_sets(db, query).await,
            CART_PREVIEW => search::bulk_cart_preview(db, query).await,
            SIMILAR => {
                let (semantic, limit) = (self.by_meaning, query.get("limit"));
                similar::items(db, collation, semantic, given("id"), limit).await
            }
            ITEM => items::page(db, collation, given("id")).await,
            OVERLAY => {
                let selected = query.get("selectedListingId");
                items::overlay(db, collation, call.caller.as_ref(), given("id"), selected).await
            }
            RECENT_LISTS => account::recent_lists(db, &call.signed_in()?.account_id).await,
            ALERTS => account::alerts(db, &call.signed_in()?.account_id).await,
            FEED_ROWS => shopping::feed_rows(db, query).await,
            MAINTENANCE => shopping::maintenance_preview(db, query).await,
            DIAGNOSTICS => shopping::diagnostics(db, query).await,
            SYNC_JOB => shopping::job(db, given("jobId")).await,
            SYNC_JOB_EVENTS => shopping::watched(db, call).await,
            _ => Err(unhandled()),
        }
    }

    async fn change(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let (db, collation) = (&self.discovery, &*self.collation);
        if rule.path == GUEST_ALERTS {
            let kept = guest_alerts::keep(db, collation, &self.guests, &self.limits, call).await;
            return refusal::told(kept);
        }
        let maker = &Maker::new(call.signed_in()?, call.trace.clone(), call.commits.clone());
        let alerts = Alerts {
            db,
            collation,
            maker,
        };
        let alert = call.params.get("id");
        let made = match rule.path {
            SYNC => return shopping_jobs::request(db, maker, Work::Full, call.body).await,
            REFRESH => {
                return shopping_jobs::request(db, maker, Work::Diagnostics, call.body).await;
            }
            CLAIM => {
                let guest = guest_alerts::guest(&call);
                return refusal::told(guest_alerts::claim(&alerts, guest, alert).await);
            }
            MAINTAIN => return shopping_jobs::maintain(db, maker, call.body).await,
            ALERTS => alerts.create(call.body).await,
            PAUSE => alerts.change(alert, Change::Pause).await,
            RESUME => alerts.change(alert, Change::Resume).await,
            DELETE => alerts.change(alert, Change::Delete).await,
            _ => return Err(unhandled()),
        };
        refusal::told(made)
    }
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query};
    use http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(
        rule: &'static Rule,
        caller: Option<Caller>,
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
            HashMap::from([(NAME, pool.clone())]),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let call = Call {
            caller,
            params: rule.params(&filled(rule)),
            // Nothing is looked for when nothing is typed or named.
            query: Query::parse(Some("q=mew&catalogItemIds=itm_1")),
            headers: HeaderMap::from_iter([(
                HeaderName::from_static("x-discovery-anonymous-product-alert-id"),
                HeaderValue::from_static("anon_1"),
            )]),
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    fn caller() -> Option<Caller> {
        Some(Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec!["accounts.view"],
        })
    }

    /// The path of a rule with values its handler takes.
    fn filled(rule: &Rule) -> String {
        rule.path
            .replace("{kind}", "items")
            .replace("{page}", "1")
            .replace("{slug}", "a-name")
            .replace("{id}", "itm_1")
            .replace("{jobId}", "job_1")
    }

    /// A body that every change can be made of.
    const ASKING: &str = r#"{"catalogItemId":"cat_1","productId":"cat_1::","sourcePath":"/"}"#;

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let told = answered(rule, caller(), ASKING).await;
            assert_ne!(told, Err(unhandled()), "{} {}", rule.method, rule.path);
            assert!(told.is_err(), "{} {}", rule.method, rule.path);
        }
    }

    #[tokio::test]
    async fn seller_details_are_refused_without_a_caller_and_without_the_database() {
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.path == OVERLAY).unwrap();
        let told = answered(rule, None, "").await;
        let refused = told.unwrap();
        assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
        assert_eq!(refused.body["error"]["code"], "unauthenticated");
    }
}
