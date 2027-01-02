//! The routes themselves: who may call each, and what is behind it. `api.ts` and its routers.

use crate::{
    NAME,
    answers::{self, Choice},
    attention,
    closing::{Fence, MARKETPLACE},
    configuration::{self, Which},
    connections::{self, Changing, ebay},
    coverage, differences, drift,
    earnings::{self, Books},
    history, holds, made_by, manual, operations, publication, sale_changes, sales,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Asked, Call, Commits, Context, Failed, Hosted, Mount,
    Projection, Refusals, Relayed, Rule, Setting, Subscription, Waits,
};
use chase_sets_channels_ebay::{Custody, settings as of_ebay};
use chase_sets_event_store::{Context as By, Pool};
use http::Method;
use std::sync::Arc;

const CONNECTIONS: &str = "/api/channels/connections";
const PROVIDERS: &str = "/api/channels/connections/providers";
const HOLDS: &str = "/api/channels/connections/sync/holds";
const CONNECTION: &str = "/api/channels/connections/{id}";
const ACTIVATE: &str = "/api/channels/connections/{id}/activate";
const DISCONNECT: &str = "/api/channels/connections/{id}/disconnect";
const PAUSE: &str = "/api/channels/connections/{id}/pause";
const RESUME: &str = "/api/channels/connections/{id}/resume";
const ATTENTION: &str = "/api/channels/connections/{connectionId}/attention";
const RESOLVE: &str = "/api/channels/connections/{connectionId}/attention/resolve";
const DRIFT: &str = "/api/channels/connections/{connectionId}/drift";
const KEEP: &str = "/api/channels/connections/{connectionId}/drift/{channelListingId}/accept";
const RESTORE: &str = "/api/channels/connections/{connectionId}/drift/{channelListingId}/repush";
const DIFFERENCES: &str = "/api/channels/connections/{connectionId}/listing-differences";
const OPERATIONS: &str = "/api/channels/connections/{connectionId}/outbound-operations";
const COVERAGE: &str = "/api/channels/connections/{id}/market-coverage";
const SALES: &str = "/api/channels/connections/{connectionId}/automatic-sales";
const TO_CHECK: &str = "/api/channels/connections/{connectionId}/orders-to-check";
const PANEL: &str = "/api/channels/connections/{connectionId}/manual-sync";
const LISTINGS: &str = "/api/channels/connections/{connectionId}/manual-sync/resume-listings";
const COMPOSE: &str = "/api/channels/connections/{connectionId}/manual-sync/compose";
const INGEST: &str = "/api/channels/connections/{connectionId}/manual-sync/ingest";
const ATTEMPT: &str =
    "/api/channels/connections/{connectionId}/manual-sync/runs/{runId}/upload-attempt";
const DOWNLOAD: &str = "/api/channels/connections/{connectionId}/manual-sync/runs/{runId}/download";
const RETRY: &str = "/api/channels/connections/{connectionId}/manual-sync/runs/{runId}/retry-clamp";
const RELEASE: &str = "/api/channels/connections/{connectionId}/manual-sync/runs/{runId}/release";
const CANCEL: &str =
    "/api/channels/connections/{connectionId}/manual-sync/runs/{runId}/validation-cancelled";
const VERIFY: &str = "/api/channels/connections/{connectionId}/manual-sync/runs/{runId}/verify";
const HISTORY: &str = "/api/channels/order-history";
const PUBLICATIONS: &str = "/api/channels/publication";
const PUBLICATION: &str = "/api/channels/publication/{connectionId}";
const SETTINGS: &str = "/api/channels/publication/{connectionId}/settings";
const MESSAGE: &str = "/api/channels/publication/{connectionId}/shipped-message";
const MAPPING: &str =
    "/api/channels/publication/{connectionId}/mappings/{dimension}/{sourceKey}/decision";
pub(crate) const EARNINGS: &str = "/api/channels/sale-earnings";
const STAMP: &str = "/api/channels/sale-earnings/stamp-cost";

/// Who gives a seller's extension its access.
const AUTH: &str = "auth";
/// Whose data a sale's earnings are made of, besides its own.
pub(crate) const FULFILLMENT: &str = "fulfillment";
pub(crate) const INVENTORY: &str = "inventory";
pub(crate) const ORDERING: &str = "ordering";
pub(crate) const SETTLEMENT: &str = "settlement";

/// Which of a channel's two environments a new connection is to.
const DEPLOYMENT: &str = "DEPLOYMENT_ENVIRONMENT";
const NODE: &str = "NODE_ENV";

const fn setting(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

/// A refusal of the mount says no more than its code, twice.
const REFUSALS: Refusals = Refusals {
    signed_out: Some("authentication_required"),
    forbidden: Some("authorization_forbidden"),
};

/// A read of the seller's own.
pub const fn read(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Permission("channels.view"),
        refusals: REFUSALS,
        waits,
    }
}

/// A change of the seller's own.
pub const fn change(method: Method, path: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission("channels.manage"),
        refusals: REFUSALS,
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

/// In the order the TypeScript API runs them, which is how it names those that are behind.
pub const PROJECTIONS: &[Projection] = projections! {
    "channel-connection-projection": "channels" "v1";
    "ebay-seller-setup-reconciliation": "channels" "v1";
    "platform-policy-document-projection": "channels" "v1";
    "channel-marketplace-publication-facts": "marketplace" "v1";
    "channel-catalog-publication-facts": "catalog" "v2";
    "channel-inventory-publication-facts": "inventory" "v2";
    "channel-fulfillment-item-facts": "inventory" "v1";
    "channel-owned-publication-state": "channels" "v1";
    "tcgplayer-csv-projection": "channels" "v1";
    "channel-tracking-writeback": "fulfillment" "v1";
    "channel-listing-desired-state-reaction":
        "marketplace" "v1", "catalog" "v1", "inventory" "v2", "channels" "v1";
    "channel-fulfillment-observation-retry": "inventory" "v1", "channels" "v1";
    "channel-seller-market-evidence-erasure": "identity" "v1";
    "channel-account-closure": "identity" "v1";
};

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(CONNECTIONS, Waits::All),
            read(PROVIDERS, Waits::On(&["channel-connection-projection"])),
            read(HOLDS, Waits::All),
            read(CONNECTION, Waits::On(&["channel-connection-projection"])),
            read(ATTENTION, Waits::All),
            read(DRIFT, Waits::All),
            read(DIFFERENCES, Waits::All),
            read(OPERATIONS, Waits::All),
            read(COVERAGE, Waits::All),
            read(SALES, Waits::All),
            read(HISTORY, Waits::All),
            read(PUBLICATIONS, Waits::All),
            read(PUBLICATION, Waits::On(&["channel-owned-publication-state"])),
            read(EARNINGS, Waits::All),
            read(
                PANEL,
                Waits::On(&["channel-connection-projection", "tcgplayer-csv-projection"]),
            ),
            change(Method::POST, CONNECTIONS),
            change(Method::POST, ACTIVATE),
            change(Method::POST, DISCONNECT),
            change(Method::POST, PAUSE),
            change(Method::POST, RESUME),
            change(Method::POST, RESOLVE),
            change(Method::POST, KEEP),
            change(Method::POST, RESTORE),
            change(Method::POST, DIFFERENCES),
            change(Method::POST, HISTORY),
            change(Method::POST, SALES),
            change(Method::POST, TO_CHECK),
            change(Method::PUT, SETTINGS),
            change(Method::PUT, MESSAGE),
            change(Method::POST, MAPPING),
            change(Method::PUT, STAMP),
            change(Method::POST, COMPOSE),
            change(Method::POST, INGEST),
            change(Method::POST, ATTEMPT),
            change(Method::POST, DOWNLOAD),
            change(Method::POST, RETRY),
            change(Method::POST, RELEASE),
            change(Method::POST, CANCEL),
            change(Method::POST, VERIFY),
            change(Method::POST, LISTINGS),
        ],
        relayed: &[Relayed {
            method: Method::POST,
            path: INGEST,
            asked: Some(Asked::Larger(manual::LARGEST)),
        }],
        projections: PROJECTIONS,
    },
    reads: &[
        AUTH,
        FULFILLMENT,
        INVENTORY,
        MARKETPLACE,
        ORDERING,
        SETTLEMENT,
    ],
    settings: &[
        setting(DEPLOYMENT),
        setting(NODE),
        setting(ebay::NAMED),
        setting(of_ebay::CLIENT_ID),
        setting(of_ebay::CLIENT_SECRET),
        setting(of_ebay::RU_NAME),
        setting(of_ebay::PRODUCTION),
        setting(of_ebay::KEYRING),
        setting(of_ebay::STAND_IN),
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    auth: Pool,
    /// Who holds the grants that rest on a connection.
    marketplace: Pool,
    environment: Option<&'static str>,
    /// None while the TypeScript API answers for what eBay has a say in.
    ebay: Option<Arc<Custody>>,
    books: Books,
}

impl Routes {
    /// # Panics
    /// On settings the host did not look at before, which it does when it starts.
    fn new(hosted: &Hosted) -> Self {
        let ebay = ebay::read(|name| hosted.setting(name));
        let ebay = ebay.unwrap_or_else(|(name, why)| panic!("{name} {why}"));
        Self {
            db: hosted.database(NAME),
            auth: hosted.database(AUTH),
            marketplace: hosted.database(MARKETPLACE),
            environment: connections::environment(hosted.setting(DEPLOYMENT), hosted.setting(NODE)),
            ebay: ebay.map(Arc::new),
            books: Books::of(hosted),
        }
    }
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move { self.handle(rule, call).await })
    }
}

impl Routes {
    /// The syncs by hand of a connection, for who asks.
    fn shown<'a>(
        &'a self,
        which: Which<'a>,
        context: &'a By,
        commits: &'a Commits,
    ) -> manual::Shown<'a> {
        manual::Shown {
            db: &self.db,
            auth: &self.auth,
            marketplace: &self.marketplace,
            inventory: &self.books.inventory,
            which,
            context,
            commits,
        }
    }

    async fn change(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let (db, caller, body) = (&self.db, call.signed_in()?.clone(), call.body);
        // As in the TypeScript, only a paused connection tells a caller what to wait for.
        let context = &made_by(&caller, call.trace);
        let id = call.params.get("connectionId");
        let which = Which {
            account: &caller.account_id,
            id,
        };
        let listing = call.params.get("channelListingId");
        match rule.path {
            CONNECTIONS | ACTIVATE | DISCONNECT | PAUSE | RESUME => {
                let changing = Changing {
                    fence: Fence {
                        db,
                        marketplace: &self.marketplace,
                    },
                    auth: &self.auth,
                    inventory: &self.books.inventory,
                    ebay: self.ebay.as_ref(),
                    which: Which {
                        id: call.params.get("id"),
                        ..which
                    },
                    context,
                    commits: &call.commits,
                };
                Ok(match rule.path {
                    ACTIVATE => changing.activate(body).await,
                    DISCONNECT => changing.disconnect(body).await,
                    PAUSE => changing.pause(body).await,
                    RESUME => changing.resume(body).await,
                    _ => changing.connect(body, self.environment).await,
                })
            }
            RESOLVE => attention::resolve(db, which, body, context).await,
            KEEP => answers::one(db, which, listing, Choice::Keep, body, context).await,
            RESTORE => answers::one(db, which, listing, Choice::Restore, body, context).await,
            DIFFERENCES => answers::many(db, which, body, context).await,
            HISTORY => history::upload(db, &caller, &call.headers, body).await,
            SALES => sale_changes::switch(db, &caller, id, body).await,
            TO_CHECK => sale_changes::answer(db, &caller, id, body).await,
            SETTINGS => configuration::settings(db, which, body, context).await,
            MESSAGE => configuration::message(db, which, body, context).await,
            MAPPING => configuration::mapping(db, which, &call.params, body, context).await,
            STAMP => earnings::stamp::save(db, &caller, body, context).await,
            INGEST => manual::ingest(db, which, &call.query, &call.headers, body).await,
            ATTEMPT => manual::attempted(db, which, call.params.get("runId"), body, context).await,
            LISTINGS | COMPOSE | DOWNLOAD | RETRY => {
                let shown = self.shown(which, context, &call.commits);
                let run = call.params.get("runId");
                match rule.path {
                    DOWNLOAD => shown.download(run, &call.query, body).await,
                    RETRY => shown.retry(run, &call.query, body).await,
                    COMPOSE => shown.compose(body).await,
                    _ => shown.resume(body).await,
                }
            }
            RELEASE | CANCEL | VERIFY => {
                let theirs = manual::Theirs {
                    db,
                    marketplace: &self.marketplace,
                    which,
                    run: call.params.get("runId"),
                    context,
                    commits: &call.commits,
                };
                match rule.path {
                    RELEASE => theirs.release(&call.query, body).await,
                    CANCEL => theirs.cancel(&call.query, body).await,
                    _ => theirs.verify(body).await,
                }
            }
            _ => Err(unhandled()),
        }
    }

    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        if rule.method != Method::GET {
            return self.change(rule, call).await;
        }
        let (db, query, caller) = (&self.db, &call.query, call.signed_in()?);
        let account = &caller.account_id;
        let named = |name| call.params.get(name);
        match rule.path {
            CONNECTIONS => connections::list(db, account, query).await,
            PROVIDERS => {
                let may_connect = caller.may("channels.manage");
                let ebay = self.ebay.as_deref();
                let ebay = ebay.map(|custody| ebay::environment(custody).unwrap_or("off"));
                Ok(connections::providers(
                    query,
                    may_connect,
                    self.environment,
                    ebay,
                ))
            }
            HOLDS => holds::sellers(db, account, query).await,
            CONNECTION => Ok(connections::committed(db, account, named("id")).await),
            ATTENTION => attention::open(db, account, named("connectionId"), query).await,
            DRIFT => Ok(drift::detail(db, account, named("connectionId"), query).await),
            DIFFERENCES => Ok(differences::waiting(db, account, named("connectionId")).await),
            OPERATIONS => operations::told_of(db, account, named("connectionId"), query).await,
            COVERAGE => coverage::today(db, caller, named("id")).await,
            SALES => sales::status(db, caller, named("connectionId")).await,
            HISTORY => history::orders(db, caller, query).await,
            PUBLICATIONS => publication::list(db, account).await,
            PUBLICATION => publication::single(db, account, named("connectionId"), query).await,
            EARNINGS => earnings::told_of(&self.books, caller, query).await,
            PANEL => {
                let id = named("connectionId");
                let context = made_by(caller, None);
                let shown = self.shown(Which { account, id }, &context, &call.commits);
                shown.read().await
            }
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
    use http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
    use serde_json::json;
    use std::{collections::HashMap, time::Duration};

    const ALL: [&str; 6] = [
        "channels.view",
        "orders.view",
        "orders.manage",
        "listings.view",
        "inventory.view",
        "payouts.view",
    ];

    const FILE: &str = "Order Number,Order Time,Status,SKU ID,Quantity,Unit Price USD\n\
        24A,2026-07-01T10:00:00Z,Shipped,,1,1.00";

    /// What a route answers over a database that never does.
    async fn answered(
        rule: &'static Rule,
        id: &str,
        query: &str,
        permissions: &[&'static str],
    ) -> Result<Answer, Failed> {
        let body = match rule.path {
            _ if rule.method == Method::GET => json!(null),
            DISCONNECT | PAUSE | RESUME | LISTINGS | COMPOSE => {
                return asked(rule, id, query, permissions, String::new()).await;
            }
            CONNECTIONS => json!({ "providerKey": "tcgplayer" }),
            ACTIVATE => json!({ "storageLocationIds": ["loc_1"] }),
            RESOLVE => json!({
                "reasonCode": "drift",
                "generation": 1,
                "resolutionReason": "reconnected",
            }),
            KEEP => json!({
                "operationId": "op_1",
                "expectedDecisionRevision": 0,
                "observedFingerprint": "a".repeat(64),
                "expectedMaterialFingerprint": "b".repeat(64),
            }),
            RESTORE => json!({ "operationId": "op_1", "expectedDecisionRevision": 0 }),
            DIFFERENCES => json!({ "decision": "keep", "keys": ["a"] }),
            HISTORY => return asked(rule, id, query, permissions, FILE.into()).await,
            SALES => json!({ "enabled": true }),
            TO_CHECK => json!({ "orderNumber": "24A", "outcome": "handled" }),
            SETTINGS => json!({ "expectedStreamVersion": 0, "settings": {
                "titlePrefix": "",
                "titleSuffix": "",
                "descriptionFooter": "",
                "categoryAllowlist": null,
                "excludedListingIds": [],
            } }),
            MESSAGE => json!({ "expectedStreamVersion": 0, "shippedMessage": {
                "enabled": true,
                "template": "{trackingLink}",
            } }),
            MAPPING => json!({
                "expectedStreamVersion": 0,
                "decision": "reject",
                "targetKey": null,
            }),
            STAMP => json!({ "amount": "0.78" }),
            INGEST => {
                return asked(rule, id, "surface=live", permissions, "a,b".into()).await;
            }
            ATTEMPT => json!({
                "expectedRevision": 1,
                "uploadAttemptedAt": "2026-07-01T10:00:00Z",
                "fileName": "import.csv",
            }),
            DOWNLOAD | RETRY | RELEASE | CANCEL => {
                return asked(rule, id, "expectedRevision=1", permissions, String::new()).await;
            }
            VERIFY => json!({
                "expectedRevision": 1,
                "verificationSnapshotId": "cis_1",
                "importSummary": {
                    "fileName": "import.csv",
                    "dateImportedText": "July 1",
                    "numberOfProducts": 1,
                    "recordedAt": "2026-07-01T10:00:00Z",
                },
            }),
            path => panic!("nothing is said of {path}"),
        };
        asked(rule, id, query, permissions, body.to_string()).await
    }

    async fn asked(
        rule: &'static Rule,
        id: &str,
        query: &str,
        permissions: &[&'static str],
        body: String,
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
                [
                    NAME,
                    AUTH,
                    FULFILLMENT,
                    INVENTORY,
                    MARKETPLACE,
                    ORDERING,
                    SETTLEMENT,
                ]
                .map(|name| (name, pool.clone())),
            ),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let path = rule.path.split('/').map(|segment| match segment {
            "{id}" | "{connectionId}" => id,
            "{dimension}" => "category",
            segment => segment,
        });
        let call = Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: permissions.to_vec(),
            }),
            params: rule.params(&path.collect::<Vec<_>>().join("/")),
            query: Query::parse(Some(query)),
            headers: HeaderMap::from_iter([
                (header::CONTENT_TYPE, HeaderValue::from_static("text/csv")),
                (
                    HeaderName::from_static("idempotency-key"),
                    HeaderValue::from_static("0aa1b2c3-d4e5-4f60-ab12-0123456789ab"),
                ),
                (
                    HeaderName::from_static("x-channel-export-file-name"),
                    HeaderValue::from_static("list.csv"),
                ),
            ]),
            body: Body::new(async move { Ok(body.into()) }),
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
            let told = answered(rule, "chn_1", "", &ALL).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            // Some routes answer whatever keeps them from reading.
            let failed = match rule.path {
                KEEP | RESTORE => (StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
                DIFFERENCES => (StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
                CONNECTION | ACTIVATE | DISCONNECT | PAUSE | RESUME => {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal-error")
                }
                CONNECTIONS if rule.method != Method::GET => {
                    (StatusCode::INTERNAL_SERVER_ERROR, "internal-error")
                }
                _ if rule.method != Method::GET => {
                    assert!(told.is_err(), "{} {}", rule.method, rule.path);
                    continue;
                }
                PROVIDERS => {
                    // It asks no database.
                    assert_eq!(told.unwrap().status, StatusCode::OK);
                    continue;
                }
                DRIFT => {
                    let told = told.unwrap();
                    assert_eq!(told.status, StatusCode::SERVICE_UNAVAILABLE);
                    assert_eq!(told.body["kind"], "unavailable");
                    continue;
                }
                path => {
                    assert!(told.is_err(), "{path}");
                    continue;
                }
            };
            let told = told.unwrap();
            let code = told.body["error"]["code"].as_str().unwrap();
            assert_eq!((told.status, code), failed);
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        let long = "a".repeat(129);
        for (path, id, query, code) in [
            (CONNECTIONS, "", "limit=0", "invalid-page"),
            (CONNECTIONS, "", "cursor=abc", "invalid-page"),
            (PROVIDERS, "", "a=1", "invalid-request"),
            (PROVIDERS, "", "=1", "invalid-request"),
            (HOLDS, "", "a=1", "invalid_request"),
            (HOLDS, "", "=1", "invalid_request"),
            (CONNECTION, long.as_str(), "", "invalid-request"),
            (ATTENTION, "chn 1", "", "invalid-health-contract"),
            (ATTENTION, long.as_str(), "", "invalid-health-contract"),
            (DRIFT, "chn_1", "limit=1", "invalid-command"),
            (DRIFT, "chn_1", "cursor=a&cursor=b", "invalid-command"),
            (HISTORY, "", "offset=-1", "invalid-input"),
            (HISTORY, "", "offset=1000001", "invalid-input"),
            (HISTORY, "", "offset=1.5", "invalid-input"),
            (EARNINGS, "", "days=8", "invalid-input"),
            (EARNINGS, "", "offset=10001", "invalid-input"),
        ] {
            let refused = answered(rule(path), id, query, &ALL).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {query}");
        }
        assert!(answered(rule(OPERATIONS), &long, "", &ALL).await.is_err());
    }

    #[tokio::test]
    async fn a_change_that_says_nothing_is_refused_without_the_database() {
        let mut changes = 0;
        for rule in CONTEXT.mount.rules {
            // These are what says nothing.
            if rule.method == Method::GET
                || matches!(rule.path, DISCONNECT | PAUSE | RESUME | LISTINGS | COMPOSE)
            {
                continue;
            }
            changes += 1;
            for body in ["", "{", "null", "[]", "{}", r#"{"more":1}"#] {
                let code = match rule.path {
                    SETTINGS | MESSAGE | MAPPING => "invalid_input",
                    KEEP | RESTORE | DIFFERENCES => "invalid-command",
                    HISTORY => "invalid-history-file",
                    CONNECTIONS | ACTIVATE => "invalid-request",
                    RESOLVE if ["", "{"].contains(&body) => "invalid-attention-contract",
                    RESOLVE => "invalid-health-contract",
                    _ => "invalid-input",
                };
                let refused = asked(rule, "chn_1", "", &ALL, body.into()).await.unwrap();
                assert_eq!(
                    refused.status,
                    StatusCode::BAD_REQUEST,
                    "{} {body}",
                    rule.path
                );
                assert_eq!(refused.body["error"]["code"], code, "{} {body}", rule.path);
            }
        }
        assert_eq!(changes, 20);
    }

    #[tokio::test]
    async fn a_pause_says_nothing_besides() {
        let long = "a".repeat(129);
        let cases = [
            ("chn_1", "", StatusCode::INTERNAL_SERVER_ERROR),
            ("chn_1", "\u{feff}", StatusCode::INTERNAL_SERVER_ERROR),
            ("chn_1", "\u{feff}\u{feff}", StatusCode::BAD_REQUEST),
            ("chn_1", " ", StatusCode::BAD_REQUEST),
            ("chn_1", "{}", StatusCode::BAD_REQUEST),
            (long.as_str(), "", StatusCode::BAD_REQUEST),
        ];
        for path in [DISCONNECT, PAUSE, RESUME] {
            for (id, body, status) in cases {
                let told = asked(rule(path), id, "", &ALL, body.into()).await.unwrap();
                assert_eq!(told.status, status, "{path} {id} {body:?}");
            }
        }
        for body in [" ", "{}", "\u{feff}\u{feff}"] {
            for path in [LISTINGS, COMPOSE] {
                let told = asked(rule(path), "chn_1", "", &ALL, body.into()).await;
                assert_eq!(told.unwrap().status, StatusCode::BAD_REQUEST, "{body:?}");
            }
        }
    }

    #[tokio::test]
    async fn a_change_may_ask_for_more_than_the_mount_does() {
        for (method, path, needs) in [
            (Method::POST, HISTORY, "orders.view"),
            (Method::POST, HISTORY, "listings.view"),
            (Method::POST, HISTORY, "orders.manage"),
            (Method::POST, SALES, "orders.view"),
            (Method::POST, SALES, "orders.manage"),
            (Method::POST, TO_CHECK, "orders.view"),
            (Method::POST, TO_CHECK, "orders.manage"),
            (Method::PUT, STAMP, "orders.view"),
            (Method::PUT, STAMP, "inventory.view"),
            (Method::PUT, STAMP, "payouts.view"),
        ] {
            let mut rules = CONTEXT.mount.rules.iter();
            let rule = rules.find(|rule| rule.path == path && rule.method == method);
            let mut permissions = ALL.to_vec();
            permissions.retain(|permission| *permission != needs);
            // Whoever may not change it is not told what is wrong with what they said.
            let refused = asked(rule.unwrap(), "chn_1", "", &permissions, "{".into()).await;
            let refused = refused.unwrap();
            assert_eq!(refused.status, StatusCode::FORBIDDEN, "{path} {needs}");
            assert!(refused.headers.is_empty(), "{path}");
        }
    }

    #[tokio::test]
    async fn some_reads_ask_for_more_than_the_mount_does() {
        for (path, permissions, message, is_unkept) in [
            (SALES, vec!["channels.view"], true, false),
            (HISTORY, vec!["channels.view", "orders.view"], true, false),
            (HISTORY, vec!["channels.view", "listings.view"], true, false),
            (COVERAGE, vec!["channels.view", "orders.view"], false, true),
            (
                EARNINGS,
                vec!["channels.view", "orders.view", "inventory.view"],
                true,
                false,
            ),
        ] {
            let refused = answered(rule(path), "chn_1", "", &permissions)
                .await
                .unwrap();
            assert_eq!(refused.status, StatusCode::FORBIDDEN, "{path}");
            assert_eq!(refused.body["error"]["code"], "authorization_forbidden");
            assert_eq!(refused.body["error"].get("message").is_some(), message);
            let unkept = refused
                .headers
                .iter()
                .any(|(name, _)| name == header::CACHE_CONTROL);
            assert_eq!(unkept, is_unkept, "{path}");
        }
    }
}
