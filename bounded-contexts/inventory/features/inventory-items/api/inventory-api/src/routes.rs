//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files it
//! mounts.

use crate::{
    NAME, adjustments, allocations, attempts, cards, channel_sku_changes, channel_skus, checkouts,
    files, holds, import_commits, import_creates, import_rows, imports, items, listing_stock,
    location_changes, locations, new_items, offline_sales, printings, recovered, recovered_changes,
    restock, returned, seller_skus, slab_correction::Corrections, stock_intake, switching,
    switching_changes, turnaround,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Call, Context, Failed, Hosted, Mount,
    Projection, Refusals, Relayed, Rule, Setting, Subscription, Waits,
};
use chase_sets_event_store::{Pool, room::changes_only_databases};
use chase_sets_marketplace_api::for_inventory;
use http::Method;
use std::sync::Arc;

pub(crate) const ITEMS: &str = "/api/inventory/items";
pub(crate) const ITEM: &str = "/api/inventory/items/{id}";
const LISTING_STOCK: &str = "/api/inventory/items/listing-stock/ensure";
pub(crate) const ADJUSTMENTS: &str = "/api/inventory/items/{id}/adjustments";
const OFFLINE_SALES: &str = "/api/inventory/items/{id}/offline-sales";
const HOLDS: &str = "/api/inventory/items/{id}/holds";
const RELEASE: &str = "/api/inventory/holds/{id}/release";
const CHECKOUTS: &str = "/api/inventory/checkout-reservations";
const CHECKOUT_BATCH: &str = "/api/inventory/checkout-reservations/batch";
const CHECKOUT_MORE: &str = "/api/inventory/checkout-reservations/{id}/extend";
pub(crate) const CHECKOUT_RELEASE: &str = "/api/inventory/checkout-reservations/{id}/release";
const ALLOCATION: &str = "/api/inventory/items/{itemId}/channel-stock-allocation";
const CARD: &str = "/api/inventory/catalog-items/{id}";
pub(crate) const INTAKE_CARDS: &str = "/api/inventory/stock-intake/cards";
pub(crate) const INTAKE: &str = "/api/inventory/stock-intake";
pub(crate) const INTAKE_COST: &str = "/api/inventory/stock-intake/cost-preview";
pub(crate) const LOCATIONS: &str = "/api/inventory/storage-locations";
const LOCATION: &str = "/api/inventory/storage-locations/{id}";
const RESTOCK: &str = "/api/inventory/restock-decisions";
const RESTOCK_DECISION: &str = "/api/inventory/restock-decisions/{id}/decision";
pub(crate) const RECOVERED: &str = "/api/inventory/recovered-items";
pub(crate) const RECOVERED_METRICS: &str = "/api/inventory/recovered-items/metrics";
const RECOVERED_ITEM: &str = "/api/inventory/recovered-items/{id}";
pub(crate) const RECOVERED_ACTIONS: &str = "/api/inventory/recovered-items/{id}/actions";
pub(crate) const ATTEMPT: &str = "/api/inventory/mutation-attempts/{id}";
pub(crate) const IMPORTS: &str = "/api/inventory/import-batches";
pub(crate) const IMPORT_SOURCES: &str = "/api/inventory/import-batches/sources";
pub(crate) const IMPORT: &str = "/api/inventory/import-batches/{id}";
pub(crate) const IMPORT_COMMIT: &str = "/api/inventory/import-batches/{id}/commit";
const IMPORT_ROW: &str = "/api/inventory/import-batches/{id}/rows/{rowId}/resolve";
const IMPORT_JOB: &str = "/api/inventory/import-batches/jobs/{jobId}";
const IMPORT_JOB_EVENTS: &str = "/api/inventory/import-batches/jobs/{jobId}/events";
const IMPORT_TEMPLATE: &str = "/api/inventory/import-batches/templates/native-csv";
const EXPORT: &str = "/api/inventory/import-batches/exports/native-csv";
const SWITCHING: &str = "/api/inventory/switching-tools";
const LEDGER_TEMPLATE: &str = "/api/inventory/switching-tools/template.csv";
const ACTIVATE: &str = "/api/inventory/switching-tools/activate";
const SELLER_SKUS: &str =
    "/api/inventory/import-batches/account-sku-mappings/resolve-inventory-items";
const SKUS: &str = "/api/inventory/channel-skus";
const SKU_ITEMS: &str = "/api/inventory/channel-skus/items";
const SKU_FORM: &str = "/api/inventory/channel-skus/tcgplayer/form";
const SKU_PRINTINGS: &str = "/api/inventory/channel-skus/tcgplayer/confirm-printings";
const SKU_ANSWER: &str = "/api/inventory/channel-skus/tcgplayer/{skuId}/answer";
const SKU_IGNORE: &str = "/api/inventory/channel-skus/tcgplayer/{skuId}/ignore";
const SKU_START_OVER: &str = "/api/inventory/channel-skus/tcgplayer/{skuId}/start-over";
const TURNAROUND: &str = "/api/inventory/turnaround";
const CORRECTION: &str = "/api/inventory/items/{id}/slab-correction";
const CORRECTED_DRAFT: &str = "/api/inventory/items/{id}/slab-correction/draft";

pub(crate) const MARKETPLACE: &str = "marketplace";
pub(crate) const PRICING: &str = "pricing";
pub(crate) const CHECKOUT: &str = "checkout";
pub(crate) const CHANNELS: &str = "channels";
const TERMS: &str = "commercial-terms";
const IDENTITY: &str = "identity";

const REFUSALS: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some("Forbidden."),
};

const fn read(path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals: REFUSALS,
        waits,
    }
}

pub(crate) const fn change(method: Method, path: &'static str, access: Access) -> Rule {
    Rule {
        method,
        path,
        access,
        refusals: REFUSALS,
        waits: Waits::None,
    }
}

const STOCK: Access = Access::Permission("inventory.view");
const STOCK_CHANGES: Access = Access::Permission("inventory.manage");
const RETURNS: Access = Access::Permission("recovered-inventory.view");
const RETURN_CHANGES: Access = Access::Permission("recovered-inventory.manage");
/// A buyer's checkout reserves stock, and looks up what that came to.
const ATTEMPTS: Access =
    Access::AnyOf(&["inventory.view", "orders.manage", "guest-checkout.manage"]);

pub(crate) const BUYING: Access = Access::AnyOf(&["orders.manage", "guest-checkout.manage"]);

/// Each source a projection reads, with the version its checkpoint carries.
macro_rules! projections {
    ($($name:literal: $source:literal $version:literal;)+) => {
        &[$(Projection {
            context: NAME,
            name: $name,
            subscriptions: &[Subscription {
                source: $source,
                checkpoint: concat!($name, ":", $source, ":", $version),
            }],
        }),+]
    };
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(ITEMS, STOCK, Waits::All),
            read(
                ITEM,
                STOCK,
                Waits::On(&[
                    "inventory-item-projection",
                    "inventory-hold-projection",
                    "inventory-item-ledger-projection",
                ]),
            ),
            read(ALLOCATION, STOCK, Waits::All),
            read(CARD, STOCK, Waits::All),
            read(INTAKE_CARDS, STOCK, Waits::All),
            read(
                LOCATIONS,
                STOCK,
                Waits::On(&["inventory-storage-location-projection"]),
            ),
            read(
                RESTOCK,
                STOCK,
                Waits::On(&[
                    "inventory-restock-decision-projection",
                    "inventory-item-ledger-projection",
                    "inventory-item-projection",
                ]),
            ),
            read(RECOVERED, RETURNS, Waits::All),
            read(RECOVERED_METRICS, RETURNS, Waits::All),
            read(RECOVERED_ITEM, RETURNS, Waits::All),
            read(ATTEMPT, ATTEMPTS, Waits::All),
            read(IMPORTS, STOCK, Waits::All),
            read(IMPORT_SOURCES, STOCK, Waits::All),
            read(IMPORT, STOCK, Waits::All),
            read(IMPORT_JOB, STOCK, Waits::All),
            read(IMPORT_JOB_EVENTS, STOCK, Waits::All),
            read(IMPORT_TEMPLATE, STOCK, Waits::All),
            read(EXPORT, STOCK, Waits::All),
            read(SWITCHING, STOCK, Waits::All),
            read(LEDGER_TEMPLATE, STOCK, Waits::All),
            read(SKUS, STOCK, Waits::All),
            read(SKU_ITEMS, STOCK, Waits::All),
            read(TURNAROUND, STOCK, Waits::All),
            read(CORRECTION, STOCK, Waits::All),
            change(Method::POST, LOCATIONS, STOCK_CHANGES),
            change(Method::PATCH, LOCATION, STOCK_CHANGES),
            change(Method::POST, ITEMS, STOCK_CHANGES),
            change(Method::POST, LISTING_STOCK, STOCK_CHANGES),
            change(Method::POST, INTAKE, STOCK_CHANGES),
            change(Method::POST, INTAKE_COST, STOCK_CHANGES),
            change(Method::POST, ADJUSTMENTS, STOCK_CHANGES),
            change(Method::POST, OFFLINE_SALES, STOCK_CHANGES),
            change(Method::POST, HOLDS, STOCK_CHANGES),
            change(Method::POST, RELEASE, STOCK_CHANGES),
            change(Method::POST, CHECKOUTS, BUYING),
            change(Method::POST, CHECKOUT_BATCH, BUYING),
            change(Method::POST, CHECKOUT_MORE, BUYING),
            change(Method::POST, CHECKOUT_RELEASE, BUYING),
            change(Method::PUT, ALLOCATION, STOCK_CHANGES),
            change(Method::POST, RESTOCK_DECISION, STOCK_CHANGES),
            change(Method::POST, RECOVERED_ACTIONS, RETURN_CHANGES),
            change(Method::POST, SKU_FORM, STOCK_CHANGES),
            change(Method::POST, SKU_PRINTINGS, STOCK_CHANGES),
            change(Method::POST, SKU_ANSWER, STOCK_CHANGES),
            change(Method::POST, SKU_IGNORE, STOCK_CHANGES),
            change(Method::POST, SKU_START_OVER, STOCK_CHANGES),
            change(Method::POST, IMPORTS, STOCK_CHANGES),
            change(Method::POST, IMPORT_ROW, STOCK_CHANGES),
            change(Method::POST, IMPORT_COMMIT, STOCK_CHANGES),
            change(Method::POST, SWITCHING, STOCK_CHANGES),
            change(Method::POST, ACTIVATE, STOCK_CHANGES),
            change(Method::POST, SELLER_SKUS, STOCK_CHANGES),
            change(Method::POST, CORRECTION, STOCK_CHANGES),
            change(Method::POST, CORRECTED_DRAFT, STOCK_CHANGES),
        ],
        // A file that this host has no room for. The TypeScript API takes up to 18 MiB.
        relayed: &[Relayed {
            method: Method::POST,
            path: IMPORTS,
            asked: Some(Asked::Larger(import_creates::LARGEST)),
        }],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "inventory-storage-location-projection": "inventory" "v1";
            "inventory-item-ledger-projection": "inventory" "v1";
            "inventory-item-projection": "inventory" "v1";
            "inventory-hold-projection": "inventory" "v1";
            "inventory-hold-collision-projection": "inventory" "v1";
            "inventory-channel-stock-allocation-projection": "inventory" "v1";
            "inventory-reservation-projection": "inventory" "v1";
            "inventory-restock-decision-projection": "inventory" "v1";
            "inventory-recovered-item-projection": "inventory" "v1";
            "inventory-catalog-item-projection": "catalog" "v5";
            "inventory-turnaround-projection": "inventory" "v1";
            "inventory-order-reservation-workflow": "ordering" "v1";
            "inventory-fulfillment-restock-workflow": "fulfillment" "v1";
            "inventory-fulfillment-recovered-item-workflow": "fulfillment" "v1";
            "inventory-order-dispatch-workflow": "fulfillment" "v1";
            "inventory-turnaround-publication-projection": "marketplace" "v1";
        },
    },
    // Where the requests are that rest on a seller's stock and the listings of a card, what a card is
    // worth, what a buyer's checkout may keep, where else a card is for sale, and what its listing costs
    // the seller.
    reads: &[MARKETPLACE, PRICING, CHECKOUT, CHANNELS, TERMS, IDENTITY],
    settings: &SETTINGS,
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

/// Of `reads`, the databases that no wait asks, and no read but that of a card whose details can be corrected. It
/// goes with the changes: see [`corrections_left`].
pub const READ_BY_CHANGES: &[&str] = &[CHANNELS, TERMS, IDENTITY];

/// Where the photos are that a corrected card brings along.
const SETTINGS: [Setting; 8] = {
    let mut settings = [Setting {
        name: "",
        is_needed: false,
    }; 8];
    let mut at = 0;
    while at < settings.len() {
        settings[at].name = for_inventory::SETTINGS[at];
        at += 1;
    }
    settings
};

/// The routes of a card's correction, where this host can't answer them: without the bucket that the TypeScript API
/// keeps listings' photos in, or where that API makes all changes of this context.
pub fn corrections_left(
    makes_changes: bool,
    setting: impl Fn(&str) -> Option<String>,
) -> impl Iterator<Item = (Method, &'static str)> {
    let is_left = !makes_changes || !for_inventory::is_open(setting);
    let routes = [
        (Method::GET, CORRECTION),
        (Method::POST, CORRECTION),
        (Method::POST, CORRECTED_DRAFT),
    ];
    routes.into_iter().filter(move |_| is_left)
}

struct Routes {
    db: Pool,
    marketplace: Pool,
    pricing: Pool,
    checkout: Pool,
    corrections: Corrections,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            marketplace: hosted.database(MARKETPLACE),
            pricing: hosted.database(PRICING),
            checkout: hosted.database(CHECKOUT),
            corrections: Corrections::new(hosted),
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
        Box::pin(async move {
            if rule.method == Method::GET {
                self.read(rule, call).await
            } else {
                self.change(rule, call, acting).await
            }
        })
    }
}

impl Routes {
    async fn read(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let (db, query) = (&self.db, &call.query);
        let caller = call.signed_in()?;
        let account = &caller.account_id;
        let named = |name| call.params.get(name);
        match rule.path {
            ITEMS => items::list(db, account, query).await,
            ITEM => items::single(db, account, named("id")).await,
            ALLOCATION => items::allocation(db, account, named("itemId")).await,
            CARD => cards::single(db, named("id")).await,
            INTAKE_CARDS => cards::intake(db, account, query.get("catalogItemIds")).await,
            LOCATIONS => locations::list(db, account, query).await,
            RESTOCK => restock::pending(db, account, query).await,
            RECOVERED => recovered::list(db, caller, query).await,
            RECOVERED_METRICS => recovered::metrics(db).await,
            RECOVERED_ITEM => recovered::single(db, caller, named("id")).await,
            ATTEMPT => Ok(attempts::single(db, caller, named("id")).await),
            IMPORTS => imports::list(db, account, query).await,
            IMPORT_SOURCES => Ok(imports::sources()),
            IMPORT => imports::single(db, account, named("id"), query).await,
            IMPORT_JOB => imports::job(db, caller, named("jobId")).await,
            IMPORT_JOB_EVENTS => imports::watched(db, call).await,
            IMPORT_TEMPLATE => files::template(db, account).await,
            EXPORT => files::export(db, account).await,
            LEDGER_TEMPLATE => Ok(files::ledger()),
            SWITCHING => switching::summary(db, account, query).await,
            SKUS => channel_skus::review(db, account).await,
            SKU_ITEMS => channel_skus::items(db, caller, query).await,
            TURNAROUND => turnaround::report(db, account).await,
            CORRECTION => self.corrections.view(caller, named("id")).await,
            _ => Err(unhandled()),
        }
    }

    async fn change(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        let id = call.params.get("id").to_owned();
        let sku = call.params.get("skuId").to_owned();
        let role = acting.as_ref().map(|acting| acting.role_key.as_str());
        let dbs = [&self.db, &self.marketplace];
        // These go through a whole file, or ask several contexts. One that needs more than a request may
        // have is left to the TypeScript API as long as nothing of it is stored. A corrected card's photos are
        // also copied in the bucket; the other host writes the same files under the same keys.
        let large = [
            IMPORTS,
            IMPORT_ROW,
            IMPORT_COMMIT,
            SWITCHING,
            ACTIVATE,
            CORRECTION,
            CORRECTED_DRAFT,
        ];
        if large.contains(&rule.path) {
            changes_only_databases();
        }
        match (&rule.method, rule.path) {
            (&Method::POST, LOCATIONS) => location_changes::create(dbs, call).await,
            (&Method::PATCH, LOCATION) => location_changes::update(dbs, call, &id).await,
            (&Method::POST, ITEMS) => new_items::create(dbs, call).await,
            (&Method::POST, LISTING_STOCK) => listing_stock::ensure(dbs, call).await,
            (&Method::POST, INTAKE) => stock_intake::count_in(dbs, call).await,
            (&Method::POST, INTAKE_COST) => {
                stock_intake::preview([&self.db, &self.pricing], call).await
            }
            (&Method::POST, ADJUSTMENTS) => adjustments::adjust(dbs, call, &id, role).await,
            (&Method::POST, OFFLINE_SALES) => offline_sales::record(dbs, call, &id, role).await,
            (&Method::POST, HOLDS) => holds::place(dbs, call, &id).await,
            (&Method::POST, RELEASE) => holds::release(dbs, call, &id).await,
            (&Method::POST, CHECKOUTS) => checkouts::reserve(dbs, &self.checkout, call).await,
            (&Method::POST, CHECKOUT_BATCH) => {
                checkouts::reserve_all(dbs, &self.checkout, call).await
            }
            (&Method::POST, CHECKOUT_MORE) => {
                checkouts::extend(dbs, &self.checkout, call, &id).await
            }
            (&Method::POST, CHECKOUT_RELEASE) => {
                checkouts::release(dbs, &self.checkout, call, &id).await
            }
            (&Method::POST, RESTOCK_DECISION) => returned::decide(dbs, call, &id).await,
            (&Method::POST, RECOVERED_ACTIONS) => recovered_changes::act(dbs, call, &id).await,
            (&Method::PUT, ALLOCATION) => {
                let item = call.params.get("itemId").to_owned();
                allocations::set(dbs, call, &item).await
            }
            (&Method::POST, SKU_FORM) => channel_sku_changes::say(&self.db, call).await,
            (&Method::POST, SKU_PRINTINGS) => printings::confirm(&self.db, call).await,
            (&Method::POST, SKU_ANSWER) => channel_sku_changes::answer(&self.db, call, &sku).await,
            (&Method::POST, SKU_IGNORE) => channel_sku_changes::ignore(&self.db, call, &sku).await,
            (&Method::POST, SKU_START_OVER) => {
                channel_sku_changes::start_over(&self.db, call, &sku).await
            }
            (&Method::POST, IMPORTS) => import_creates::create(dbs, call).await,
            (&Method::POST, IMPORT_ROW) => import_rows::resolve(dbs, call).await,
            (&Method::POST, IMPORT_COMMIT) => import_commits::commit(dbs, call, &id).await,
            (&Method::POST, SWITCHING) => switching_changes::take(&self.db, call).await,
            (&Method::POST, ACTIVATE) => switching_changes::activate(&self.db, call).await,
            (&Method::POST, SELLER_SKUS) => seller_skus::resolve(&self.db, call).await,
            (&Method::POST, CORRECTION) => self.corrections.correct(call, &id).await,
            (&Method::POST, CORRECTED_DRAFT) => self.corrections.draft(call, &id).await,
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
    use crate::{mutations::NAMED, slab_correction};
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query, Unread};
    use http::{HeaderMap, HeaderValue, StatusCode};
    use std::{collections::HashMap, time::Duration};

    const ID: &str = "6f1e0f0a-1b2c-4d3e-8f90-0a1b2c3d4e5f";

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        sent(rule, query, Body::empty(), None).await
    }

    async fn sent(
        rule: &'static Rule,
        query: &str,
        body: Body,
        named: Option<&'static str>,
    ) -> Result<Answer, Failed> {
        let may = vec![
            "inventory.view",
            "recovered-inventory.view",
            "listings.manage",
        ];
        sent_by(may, rule, query, body, named).await
    }

    async fn sent_by(
        permissions: Vec<&'static str>,
        rule: &'static Rule,
        query: &str,
        body: Body,
        named: Option<&'static str>,
    ) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let hosted = Hosted::new(
            [NAME]
                .iter()
                .chain(CONTEXT.reads)
                .map(|name| (*name, pool.clone()))
                .collect(),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions,
        };
        let path = rule.path.split('/').map(|segment| match segment {
            "{id}" if rule.path == RELEASE => "hld_1",
            "{id}" | "{itemId}" | "{jobId}" | "{rowId}" => ID,
            "{skuId}" => "77",
            segment => segment,
        });
        let mut headers = HeaderMap::new();
        if let Some(named) = named {
            headers.insert(NAMED, HeaderValue::from_static(named));
        }
        let call = Call {
            caller: Some(caller),
            params: rule.params(&path.collect::<Vec<_>>().join("/")),
            query: Query::parse(Some(query)),
            headers,
            body,
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    fn changes() -> impl Iterator<Item = &'static Rule> {
        let rules = CONTEXT.mount.rules.iter();
        // These have no such name, and words of their own for a body they refuse.
        let unnamed = [
            OFFLINE_SALES,
            ALLOCATION,
            RECOVERED_ACTIONS,
            SKU_FORM,
            SKU_PRINTINGS,
            SKU_ANSWER,
            SKU_IGNORE,
            SKU_START_OVER,
            IMPORTS,
            IMPORT_ROW,
            IMPORT_COMMIT,
            SWITCHING,
            ACTIVATE,
            SELLER_SKUS,
            INTAKE_COST,
            CHECKOUT_MORE,
            CORRECTION,
            CORRECTED_DRAFT,
            // Each of its lines has a name.
            CHECKOUT_BATCH,
        ];
        let has_name = move |rule: &&Rule| !unnamed.contains(&rule.path);
        rules.filter(move |rule| rule.method != Method::GET && has_name(rule))
    }

    fn holding(text: &'static str) -> Body {
        Body::new(async move { Ok(text.into()) })
    }

    #[tokio::test]
    async fn a_change_is_made_only_when_it_is_whole_and_named() {
        for rule in changes() {
            let (path, method) = (rule.path, &rule.method);
            for (body, named) in [
                ("{", Some(ID)),
                ("[]", Some(ID)),
                (r#"{"accountId":"acc_1"}"#, Some(ID)),
                (r#"{"isArchived":1}"#, Some(ID)),
                (r#"{"shipFromAddress":[]}"#, Some(ID)),
                (r#"{"receiptCost":{}}"#, Some(ID)),
                (r#"{"shipFromAddress":{"verification":null}}"#, Some(ID)),
                ("{}", None),
                ("{}", Some("again")),
            ] {
                let refused = sent(rule, "", holding(body), named).await.unwrap();
                assert_eq!(
                    refused.status,
                    StatusCode::BAD_REQUEST,
                    "{method} {path} {body}"
                );
                let code = &refused.body["error"]["code"];
                assert_eq!(code, "inventory_mutation_refused", "{method} {path} {body}");
            }
            // This one is made, if only there were a database.
            let whole = match path {
                HOLDS | LISTING_STOCK => r#"{"quantity":1}"#,
                ITEMS => r#"{"selectedOptions":[]}"#,
                INTAKE => r#"{"lines":[]}"#,
                RESTOCK_DECISION => r#"{"expectedVersion":1,"outcome":"restocked"}"#,
                CHECKOUTS => {
                    r#"{"checkoutSessionId":"chk_1","inventoryItemId":"inv_1","sellerAccountId":"acc_1"}"#
                }
                CHECKOUT_RELEASE => r#"{"checkoutSessionId":"chk_1"}"#,
                _ => "{}",
            };
            let made = sent(rule, "", holding(whole), Some(ID)).await;
            assert!(
                made.is_err_and(|failed| failed != unhandled()),
                "{method} {path}"
            );
        }
        assert_eq!(changes().count(), 11);
    }

    #[tokio::test]
    async fn a_batch_tells_of_every_line_once_it_is_whole() {
        let line = format!(
            r#"{{"mutationAttemptId":"{ID}","inventoryItemId":"inv_1","sellerAccountId":"acc_1"}}"#
        );
        let ask = async |body: String| {
            let body = Body::new(async move { Ok(body.into()) });
            sent(rule(CHECKOUT_BATCH), "", body, None).await.unwrap()
        };
        for body in [
            "{".to_owned(),
            "{}".to_owned(),
            r#"{"checkoutSessionId":"chk_1","lines":[]}"#.to_owned(),
            format!(r#"{{"checkoutSessionId":"chk_1","lines":[{line}],"lineKey":"1"}}"#),
        ] {
            let refused = ask(body.clone()).await;
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{body}");
            let code = &refused.body["error"]["code"];
            assert_eq!(code, "inventory_mutation_refused", "{body}");
        }
        let unnamed = ask(format!(r#"{{"lines":[{line}]}}"#)).await;
        assert_eq!(unnamed.status, StatusCode::BAD_REQUEST);
        // Without a database nobody can say what became of the first, and the second is not tried.
        let told = ask(format!(
            r#"{{"checkoutSessionId":"chk_1","lines":[{line},{line}]}}"#
        ));
        let results = serde_json::json!([{ "outcome": "unconfirmed" }, { "outcome": "not-tried" }]);
        let told = told.await;
        assert_eq!(told.status, StatusCode::OK);
        assert_eq!(told.body["results"], results);
    }

    #[tokio::test]
    async fn more_time_is_for_a_checkout_that_is_named() {
        for body in ["{", "null", "[]", r#"{"checkoutSessionId":" "}"#] {
            let missing = sent(rule(CHECKOUT_MORE), "", holding(body), None).await;
            assert_eq!(missing.unwrap().status, StatusCode::NOT_FOUND, "{body}");
        }
        let named = holding(r#"{"checkoutSessionId":"chk_1"}"#);
        let more = sent(rule(CHECKOUT_MORE), "", named, None).await;
        assert!(more.is_err_and(|failed| failed != unhandled()));
    }

    #[tokio::test]
    async fn an_action_on_a_returned_card_is_one_there_is() {
        for (body, message) in [
            ("{", recovered_changes::NO_ACTION),
            ("null", recovered_changes::NO_ACTION),
            (r#"{"intent":"sell"}"#, recovered_changes::NO_ACTION),
            (
                r#"{"intent":"record-value","recoveryType":"found"}"#,
                recovered_changes::NO_VALUE,
            ),
        ] {
            let refused = sent(rule(RECOVERED_ACTIONS), "", holding(body), None)
                .await
                .unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(refused.body["error"]["code"], "validation_failed", "{body}");
            assert_eq!(refused.body["error"]["message"], message, "{body}");
        }
        let made = sent(
            rule(RECOVERED_ACTIONS),
            "",
            holding(r#"{"intent":" merge "}"#),
            None,
        )
        .await;
        assert!(made.is_err_and(|failed| failed != unhandled()));
    }

    #[tokio::test]
    async fn an_answer_about_a_listing_names_the_revision_it_answers() {
        let form = r#"{"assertion":"all-raw","revision":0}"#;
        let answer = r#"{"optionId":"opt_1","revision":1}"#;
        let ignore = r#"{"ignored":true,"revision":1}"#;
        for (path, body, status, reason) in [
            (SKU_FORM, "{", 400, None),
            (SKU_FORM, "[]", 400, None),
            (SKU_FORM, r#"{"revision":0}"#, 400, None),
            (SKU_FORM, r#"{"assertion":null,"revision":"0"}"#, 400, None),
            (
                SKU_FORM,
                r#"{"assertion":null,"revision":0,"look":1}"#,
                400,
                None,
            ),
            (
                SKU_FORM,
                r#"{"assertion":"raw","revision":0}"#,
                400,
                Some("invalid"),
            ),
            (
                SKU_FORM,
                r#"{"assertion":null,"revision":-1}"#,
                400,
                Some("invalid"),
            ),
            (
                SKU_FORM,
                r#"{"assertion":null,"revision":0.5}"#,
                400,
                Some("invalid"),
            ),
            (SKU_PRINTINGS, r#"{"skus":"77"}"#, 400, None),
            (SKU_PRINTINGS, r#"{"skus":[]}"#, 400, Some("invalid")),
            (SKU_ANSWER, "null", 400, None),
            (SKU_ANSWER, r#"{"optionId":1,"revision":1}"#, 400, None),
            (SKU_ANSWER, r#"{"optionId":"opt_1"}"#, 400, None),
            // No listing has such a revision.
            (
                SKU_ANSWER,
                r#"{"optionId":"opt_1","revision":1.5}"#,
                409,
                Some("changed"),
            ),
            (SKU_IGNORE, r#"{"ignored":"yes","revision":1}"#, 400, None),
            (SKU_IGNORE, r#"{"ignored":true}"#, 400, None),
            (SKU_START_OVER, r#"{"revision":"1"}"#, 400, None),
            (SKU_START_OVER, r#"{"revision":1.5}"#, 409, Some("changed")),
        ] {
            let refused = sent(rule(path), "", holding(body), None).await.unwrap();
            assert_eq!(refused.status.as_u16(), status, "{path} {body}");
            assert_eq!(refused.body["error"]["code"], channel_skus::REFUSED);
            assert_eq!(refused.body["reason"].as_str(), reason, "{path} {body}");
        }
        let printings = r#"{"skus":[{"skuId":"77","revision":1}]}"#;
        for (path, body) in [
            (SKU_FORM, form),
            (SKU_PRINTINGS, printings),
            (SKU_ANSWER, answer),
            (SKU_IGNORE, ignore),
            (SKU_START_OVER, r#"{"revision":1}"#),
        ] {
            let made = sent(rule(path), "", holding(body), None).await;
            assert!(made.is_err_and(|failed| failed != unhandled()), "{path}");
        }
    }

    #[tokio::test]
    async fn a_row_is_corrected_only_by_all_of_a_named_fix() {
        const FIX: &str = r#"{"catalogItemId":"cat_1","selectedOptions":[],"storageLocationId":"loc_1","expectedRowVersion":"2026-12-01T10:00:00.123456Z","expectedRowFingerprint":"native-csv|1"}"#;
        const NO_FACT: &str = r#"{"catalogItemId":"cat_1","selectedOptions":[],"storageLocationId":"loc_1","expectedRowVersion":"","expectedRowFingerprint":"native-csv|1"}"#;
        const TWICE: &str = r#"{"catalogItemId":"cat_1","selectedOptions":[{"dimensionId":"a","optionId":"1"},{"dimensionId":"a","optionId":"2"}],"storageLocationId":"loc_1","expectedRowVersion":"2026-12-01T10:00:00.123456Z","expectedRowFingerprint":"native-csv|1"}"#;
        let rule = rule(IMPORT_ROW);
        for (body, named, code) in [
            ("{", Some(ID), "invalid_resolve_request"),
            ("{}", Some(ID), "invalid_resolve_request"),
            (FIX, None, "invalid_resolve_request"),
            (FIX, Some("again"), "invalid_resolve_request"),
            // What is wrong with the fix is told before what is wrong with its name.
            (NO_FACT, None, "missing_row_facts"),
            (TWICE, Some(ID), "validation_failed"),
        ] {
            let refused = sent(rule, "", holding(body), named).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(refused.body["error"]["code"], code, "{body}");
        }
        let made = sent(rule, "", holding(FIX), Some(ID)).await;
        assert!(made.is_err_and(|failed| failed != unhandled()));
    }

    #[tokio::test]
    async fn a_record_is_a_file_with_a_name() {
        let taking = change_of(SWITCHING);
        for (named, status, code) in [
            (None, 400, "invalid-attempt"),
            (Some("again"), 400, "invalid-attempt"),
            // The body of a test has no kind.
            (Some(ID), 415, "invalid-file"),
        ] {
            let refused = sent(taking, "", holding("a"), named).await.unwrap();
            assert_eq!(refused.status.as_u16(), status, "{named:?}");
            assert_eq!(refused.body["error"]["code"], code, "{named:?}");
        }
        let large = Body::new(async { Err(Unread::TooLarge) });
        let refused = sent(taking, "", large, None).await.unwrap();
        assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(refused.body["error"]["reason"], "file-limit");
    }

    /// The change a route makes, where a read has the same path.
    fn change_of(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.method != Method::GET && rule.path == path);
        rule.unwrap()
    }

    #[tokio::test]
    async fn a_card_is_corrected_by_two_options_and_maybe_a_number() {
        for body in [
            "{",
            "null",
            r#"{"companyOptionId":"psa"}"#,
            r#"{"companyOptionId":"psa","gradeOptionId":"ten","certificationNumber":1}"#,
            r#"{"companyOptionId":"psa","gradeOptionId":"ten","quantity":1}"#,
        ] {
            let refused = sent(change_of(CORRECTION), "", holding(body), None).await;
            let refused = refused.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{body}");
            let error = &refused.body["error"];
            assert_eq!(error["code"], "validation_failed", "{body}");
            assert_eq!(error["message"], slab_correction::NO_DETAILS, "{body}");
        }
        let whole = r#"{"companyOptionId":"psa","gradeOptionId":"ten"}"#;
        // A draft asks for nothing, so nothing of a body is looked at.
        for (path, body) in [(CORRECTION, whole), (CORRECTED_DRAFT, "{")] {
            let made = sent(change_of(path), "", holding(body), None).await;
            assert!(made.is_err_and(|failed| failed != unhandled()), "{path}");
        }
    }

    #[tokio::test]
    async fn a_card_is_corrected_by_who_may_change_its_listings() {
        for path in [CORRECTION, CORRECTED_DRAFT] {
            let may = vec!["inventory.manage", "listings.view"];
            let refused = sent_by(may, change_of(path), "", holding("{"), None).await;
            let refused = refused.unwrap();
            assert_eq!(refused.status, StatusCode::FORBIDDEN, "{path}");
            let error = &refused.body["error"];
            assert_eq!(error["code"], "authorization_forbidden", "{path}");
            assert_eq!(error["message"], slab_correction::FORBIDDEN, "{path}");
        }
    }

    #[tokio::test]
    async fn selling_begins_with_a_run_and_a_word() {
        for body in [
            "{",
            "null",
            "[]",
            r#"{"runId":1,"oldWriterStopped":true}"#,
            r#"{"runId":"a","oldWriterStopped":"yes"}"#,
        ] {
            let refused = sent(rule(ACTIVATE), "", holding(body), None).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(refused.body["error"]["code"], "invalid-cutover", "{body}");
        }
        let whole = r#"{"runId":"a","oldWriterStopped":true}"#;
        let made = sent(rule(ACTIVATE), "", holding(whole), None).await;
        assert!(made.is_err_and(|failed| failed != unhandled()));
    }

    #[tokio::test]
    async fn a_file_is_put_into_stock_only_by_a_named_attempt() {
        let rule = rule(IMPORT_COMMIT);
        for named in [None, Some("again")] {
            let refused = sent(rule, "", holding("{}"), named).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST);
            assert_eq!(refused.body["error"]["code"], "validation_failed");
            assert_eq!(refused.body["error"]["message"], import_commits::NO_NAME);
        }
        // Nothing of the body is looked at.
        for body in ["{", "", "[1]"] {
            let made = sent(rule, "", holding(body), Some(ID)).await;
            assert!(made.is_err_and(|failed| failed != unhandled()), "{body}");
        }
    }

    #[tokio::test]
    async fn every_read_has_a_handler_that_asks_the_database() {
        let rules = CONTEXT.mount.rules.iter();
        for rule in rules.filter(|rule| rule.method == Method::GET) {
            let told = answered(rule, "catalogItemIds=cat_1&group=needs-you").await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            match rule.path {
                IMPORT_SOURCES | LEDGER_TEMPLATE => {
                    assert_eq!(told.unwrap().status, StatusCode::OK)
                }
                // Whatever keeps a result from being told is answered alike.
                ATTEMPT => assert_eq!(told.unwrap().status, StatusCode::NOT_FOUND),
                path => assert!(told.is_err(), "{path}"),
            }
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        let many = (0..101).map(|n| format!("cat_{n}")).collect::<Vec<_>>();
        let many = format!("catalogItemIds={}", many.join(","));
        for (path, query, code) in [
            (ITEMS, "limit=ten", "invalid_query"),
            (ITEMS, "offset=1.5", "invalid_query"),
            (RECOVERED, "limit=ten", "invalid_query"),
            (IMPORTS, "offset=1.5", "invalid_query"),
            (IMPORTS, "limit=Infinity", "invalid_query"),
            (SKU_ITEMS, "group=excluded&limit=1.9", "invalid_query"),
            // Its limit is read before its cursor.
            (
                SKU_ITEMS,
                "group=excluded&limit=x&cursor=x",
                "invalid_query",
            ),
            (SKU_ITEMS, "group=excluded&cursor=x", "validation_failed"),
            (RESTOCK, "limit=0", "validation_failed"),
            (RESTOCK, "offset=-1", "validation_failed"),
            (INTAKE_CARDS, &many, "validation_failed"),
        ] {
            let refused = answered(rule(path), query).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {query}");
        }
    }
}
