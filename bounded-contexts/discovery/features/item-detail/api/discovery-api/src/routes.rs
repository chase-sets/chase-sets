//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files of
//! the features it mounts.

use crate::{NAME, account, categories, items, market};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Relayed, Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use discovery_seller_overlay::collation::EnglishOfferCollation;
use http::Method;
use std::sync::Arc;

const LISTING: &str = "/api/marketplace/listings/{slug}";
const ACCOUNT: &str = "/api/marketplace/accounts/{slug}";
const SITEMAP_COUNTS: &str = "/api/marketplace/sitemap-entity-counts";
const SITEMAP_PAGE: &str = "/api/marketplace/sitemap-entities/{kind}/{page}";
const CATEGORIES: &str = "/api/marketplace/categories";
const CATEGORY: &str = "/api/marketplace/categories/{slug}";
const ITEM: &str = "/api/marketplace/items/{id}";
const OVERLAY: &str = "/api/marketplace/items/{id}/seller-overlay";
const RECENT_LISTS: &str = "/api/marketplace/account/saved-lists/recent";
const ALERTS: &str = "/api/marketplace/account/product-alerts";

const ITEM_PAGES: Waits = Waits::On(&[
    "discovery-item-detail-projection",
    "discovery-market-projection",
]);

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

const fn own(
    path: &'static str,
    signed_out: &'static str,
    forbidden: &'static str,
    waits: Waits,
) -> Rule {
    let refusals = Refusals {
        signed_out: Some(signed_out),
        forbidden: Some(forbidden),
    };
    read(path, Access::Permission("accounts.view"), refusals, waits)
}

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
            open(LISTING, Waits::All),
            open(ACCOUNT, Waits::All),
            open(SITEMAP_COUNTS, Waits::All),
            open(SITEMAP_PAGE, Waits::All),
            open(CATEGORIES, Waits::All),
            open(CATEGORY, Waits::All),
            open(ITEM, ITEM_PAGES),
            read(OVERLAY, Access::Optional, NONE, ITEM_PAGES),
            own(
                RECENT_LISTS,
                "Sign in to manage Saved Lists.",
                "This account cannot manage Saved Lists.",
                Waits::On(&["discovery-saved-list-picker-projection"]),
            ),
            own(
                ALERTS,
                "Sign in to manage Product Alerts.",
                "This account cannot manage Product Alerts.",
                Waits::All,
            ),
        ],
        relayed: &[
            relayed("/api/marketplace/items/bulk-cart-preview"),
            relayed("/api/marketplace/items/card-variants"),
            relayed("/api/marketplace/items/suggest"),
        ],
        // In the order the TypeScript API waits for them, and tells of them when it gives up.
        projections: projections! {
            "discovery.offer-standing-projection": "marketplace" "v1";
            "discovery-product-alert-page-projection": "discovery" "v1";
            "discovery-saved-list-picker-projection": "collections" "v1";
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
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    discovery: Pool,
    collation: EnglishOfferCollation,
}

impl Routes {
    /// # Panics
    /// When the order of English text is not built in. The host builds every context it knows in
    /// its tests, so this never waits for a request.
    fn new(hosted: &Hosted) -> Self {
        Self {
            discovery: hosted.database(NAME),
            collation: EnglishOfferCollation::try_new().expect("the order of English text"),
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
        let (db, query) = (&self.discovery, &call.query);
        let given = |name| call.params.get(name);
        match rule.path {
            LISTING => market::listing(db, given("slug")).await,
            ACCOUNT => market::account(db, given("slug"), query).await,
            SITEMAP_COUNTS => market::sitemap_counts(db).await,
            SITEMAP_PAGE => market::sitemap_page(db, given("kind"), given("page")).await,
            CATEGORIES => categories::all(db, query).await,
            CATEGORY => categories::single(db, given("slug")).await,
            ITEM => items::page(db, &self.collation, given("id")).await,
            OVERLAY => {
                let selected = query.get("selectedListingId");
                items::overlay(
                    db,
                    &self.collation,
                    call.caller.as_ref(),
                    given("id"),
                    selected,
                )
                .await
            }
            RECENT_LISTS => account::recent_lists(db, &call.signed_in()?.account_id).await,
            ALERTS => account::alerts(db, &call.signed_in()?.account_id).await,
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
    async fn answered(path: &str, caller: Option<Caller>) -> Result<Answer, Failed> {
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
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| filled(rule) == path).unwrap();
        let call = Call {
            caller,
            params: rule.params(path),
            query: Query::default(),
            headers: HeaderMap::new(),
            body: Body::empty(),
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
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let told = answered(&filled(rule), caller()).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            assert!(told.is_err(), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn seller_details_are_refused_without_a_caller_and_without_the_database() {
        let told = answered("/api/marketplace/items/itm_1/seller-overlay", None).await;
        let refused = told.unwrap();
        assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
        assert_eq!(refused.body["error"]["code"], "unauthenticated");
    }
}
