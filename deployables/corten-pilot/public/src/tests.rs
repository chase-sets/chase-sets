//! Router tests against a stand-in Pricing API: what each page draws, what caches may keep, and
//! that nothing about the visitor reaches the API.
use std::sync::{Arc, Mutex};

// The stand-in API is a server of its own, a plain axum router (a dev-dependency) with axum's
// `State`, `Json` and `Response`; the app under test is a `corten::Router`, and the rest names Corten.
use axum::{
    Json, Router,
    extract::State,
    response::{IntoResponse, Response},
};
use corten::http::{Body, Bytes, HeaderMap, Request, StatusCode, Uri, header};
use http_body_util::BodyExt;
use serde_json::json;
use tower::ServiceExt;

use crate::{
    api::Platform,
    app::{Config, app},
};

/// What the stand-in received: each call's path and headers.
type Calls = Arc<Mutex<Vec<(String, HeaderMap)>>>;

/// Pricing's public market pages: `twilight` has a last sale and asks, and a revised display
/// policy's `s-maxage` (an hour), `charizard` a series in two currencies and no cache header,
/// `lugia` asks in two currencies, `pikachu` nothing for sale, `down` fails, anything else is not
/// found.
async fn pricing(State(calls): State<Calls>, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    calls.lock().unwrap().push((uri.path().to_owned(), headers.clone()));
    if uri.path() == "/api/marketplace/items" {
        assert_eq!(uri.query(), Some("sort=newest&limit=24"));
        if headers.get("x-forwarded-host").is_some_and(|host| host == "catalog.example.test") {
            // The long name and the wide box are the shapes that stretch a phone's gallery.
            let item = |id: &str, slug: &str, title: &str, subtitle: &str, blueprint: &str, size: (u32, u32)| {
                json!({
                    "catalog_item_id":id,"slug":slug,"title":title,"subtitle":subtitle,"blueprint_name":blueprint,
                    "product_asset_sets":[{"sourcePolicy":{"approval":"catalog-owned-rehost-approved"},
                        "variants":[{"role":"search-card","width":size.0,"height":size.1,
                        "publicUrl":format!("https://assets.chasesets.com/catalog/items/{id}/product-image/front.webp")}]}]
                })
            };
            return Json(json!({"items":[
                item("cat_001", "bulbasaur", "Bulbasaur", "Base Set 44/102", "Pokemon Card Single", (160, 224)),
                item(
                    "cat_002",
                    "gantu",
                    "Gantu - Galactic Federation Captain",
                    "The First Chapter #178",
                    "Disney Lorcana Card Single",
                    (160, 224),
                ),
                item(
                    "cat_003",
                    "twilight-box",
                    "Twilight Masquerade Booster Box",
                    "Twilight Masquerade",
                    "Pokemon Sealed Product",
                    (224, 160),
                ),
            ]}))
            .into_response();
        }
        return Json(json!({"items":[]})).into_response();
    }
    if uri.path().starts_with("/api/public-presence/") {
        return presence(uri.path(), &headers, &body);
    }
    if let Some(slug) = uri.path().strip_prefix("/api/marketplace/public/market-pages/sweep-") {
        let name = format!("sweep-{slug}");
        return ([(header::CACHE_CONTROL, "public, s-maxage=3600")], Json(json!({ "slug": name, "title": name })))
            .into_response();
    }
    let point = |currency: &str, day: &str, median: Option<&str>, last: &str, low: &str, high: &str| json!({ "currencyCode": currency, "day": day, "firstPriceAmount": last, "lastPriceAmount": last, "minPriceAmount": low, "maxPriceAmount": high, "medianPriceAmount": median, "unitVolume": 1 });
    let aggregate = |currency: &str, last: &str, median: Option<&str>, trades: u64, rate: &str| json!({ "currencyCode": currency, "lastSoldAt": "2026-03-20T11:35:00.000Z", "lastSoldPriceAmount": last, "medianPrice30d": median, "volume30d": trades, "tradeCount30d": trades, "medianPrice90d": median, "volume90d": trades, "tradeCount90d": trades, "sellThroughRate": rate });
    match uri.path() {
        "/api/marketplace/public/market-pages/twilight" => (
            [(header::CACHE_CONTROL, "public, max-age=60, s-maxage=3600, stale-while-revalidate=3600")],
            Json(json!({
            "catalogItemId": "cat_twilight", "title": "Twilight Masquerade Elite Trainer Box", "subtitle": "Sealed Elite Trainer Box",
            "slug": "twilight", "productId": "cat_twilight::", "series": [],
            "aggregates": [aggregate("USD", "44.50", None, 0, "0.0000")],
            "marketState": { "day": "2026-10-26", "activeListingCount": 3, "minAskAmount": "43.25", "openOfferCount": 2, "maxBidAmount": "42.25", "spreadAmount": "1.00" },
            "liveAsks": [{ "currencyCode": "USD", "minAskAmount": "43.25", "buyableListingCount": 3 }],
            "unpricedBuyableListingCount": 0,
            })),
        )
            .into_response(),
        "/api/marketplace/public/market-pages/charizard" => Json(json!({
            "catalogItemId": "cat_charizard", "title": "Charizard", "subtitle": null, "slug": "charizard", "productId": "p",
            "series": [
                point("USD", "2026-09-02", Some("390.00"), "395.00", "380.00", "400.00"),
                point("USD", "2026-09-01", None, "380.00", "380.00", "380.00"),
                point("CAD", "2026-09-01", Some("520.00"), "520.00", "520.00", "520.00"),
            ],
            "aggregates": [aggregate("USD", "395.00", Some("390.00"), 3, "0.4567"), aggregate("CAD", "520.00", None, 1, "0.1000")],
            "marketState": { "day": "2026-10-26", "activeListingCount": 0, "minAskAmount": null, "openOfferCount": 0, "maxBidAmount": null, "spreadAmount": null },
            "liveAsks": [], "unpricedBuyableListingCount": 1,
        }))
        .into_response(),
        "/api/marketplace/public/market-pages/lugia" => Json(json!({
            "catalogItemId": "cat_lugia", "title": "Lugia", "subtitle": null, "slug": "lugia", "productId": "p", "series": [], "aggregates": [],
            "liveAsks": [
                { "currencyCode": "CAD", "minAskAmount": "18.00", "buyableListingCount": 1 },
                { "currencyCode": "USD", "minAskAmount": "12.50", "buyableListingCount": 2 },
            ],
            "unpricedBuyableListingCount": 1,
        }))
        .into_response(),
        "/api/marketplace/public/market-pages/pikachu" => Json(json!({
            "catalogItemId": "cat_pikachu", "title": "Pikachu", "subtitle": null, "slug": "pikachu", "productId": "p", "series": [], "aggregates": [],
            "liveAsks": [], "unpricedBuyableListingCount": 0,
        }))
        .into_response(),
        "/api/marketplace/public/market-pages/down" => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        "/api/marketplace/public/market-pages" => Json(json!({ "items": [
            { "slug": "twilight", "updatedAt": "2026-10-26T17:18:39.931Z" },
            { "slug": "a&b", "updatedAt": "2026-10-01T00:00:00.000Z" },
        ], "count": 2 }))
        .into_response(),
        _ => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "not_found", "message": "Market page not found." } }))).into_response(),
    }
}

/// What the stand-in's waitlist received: each signup's body and the address it was sent for.
static SIGNUPS: Mutex<Vec<(serde_json::Value, Option<String>)>> = Mutex::new(Vec::new());

/// What the stand-in's cohort-quality saves received: each body and the address it was sent for.
static COHORTS: Mutex<Vec<(serde_json::Value, Option<String>)>> = Mutex::new(Vec::new());

/// What the stand-in was asked about waitlist emails: each body and the address it was sent for.
static CHOICES: Mutex<Vec<(serde_json::Value, Option<String>)>> = Mutex::new(Vec::new());

/// Public Presence: live fee terms (card 3.25% + $0.30, bank 0%), two titled promo messages and an
/// untitled one, a counter of 1200, and a waitlist that refuses `refused@`, limits `limited@`
/// and fails `down@`, knows `again@` already and answers `before@` without a key; `wls_01`'s referral summary (12th of 40, one of three referrals) and
/// cohort-quality saves, `wls_goal`'s summary (the goal reached, the place not caught up),
/// `wls_other`'s (just signed up) and `wls_down`'s, which fails; any other signup is not found.
fn presence(path: &str, headers: &HeaderMap, body: &[u8]) -> Response {
    match path {
        "/api/public-presence/policy-values" => Json(policy_values()).into_response(),
        "/api/public-presence/promo-bar-messages" => Json(json!({ "items": [
            { "id": "a", "title": "See how orders are protected.", "description": "What happens when a card does not arrive as described.", "href": "/order-protection", "link_label": "Order protection", "tone": "success" },
            { "id": "b", "title": "", "tone": "info" },
            { "id": "c", "title": "See your sales fee before you confirm a listing.", "description": null, "href": null, "link_label": null, "tone": "danger" },
        ] }))
        .into_response(),
        "/api/public-presence/waitlist/count" => Json(json!({ "displayCount": 1200 })).into_response(),
        "/api/public-presence/waitlist/wls_01/referral-summary" => Json(json!({
            "referralCount": 1, "referralGoal": 3, "queuePosition": 12, "totalSignups": 40, "positionsAdvanced": 2,
        }))
        .into_response(),
        "/api/public-presence/waitlist/wls_goal/referral-summary" => {
            Json(json!({ "referralCount": 4, "referralGoal": 3, "queuePosition": null, "totalSignups": 40, "positionsAdvanced": 0 }))
                .into_response()
        }
        "/api/public-presence/waitlist/wls_other/referral-summary" => {
            Json(json!({ "referralCount": 0, "referralGoal": 3, "queuePosition": null, "totalSignups": 40, "positionsAdvanced": 0 }))
                .into_response()
        }
        "/api/public-presence/waitlist/wls_down/referral-summary" => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        "/api/public-presence/waitlist/wls_01/cohort-quality" => {
            let client = headers.get("x-forwarded-for").map(|v| v.to_str().unwrap().to_owned());
            COHORTS.lock().unwrap().push((serde_json::from_slice(body).unwrap(), client));
            Json(json!({ "id": "wls_01", "version": 2, "status": "saved" })).into_response()
        }
        "/api/public-presence/waitlist/emails" => {
            let choice: serde_json::Value = serde_json::from_slice(body).unwrap();
            let client = headers.get("x-forwarded-for").map(|v| v.to_str().unwrap().to_owned());
            let status = match choice["key"].as_str().unwrap() {
                "down" => StatusCode::INTERNAL_SERVER_ERROR,
                "limited" => StatusCode::TOO_MANY_REQUESTS,
                "nobody" | "k-1 cut" => StatusCode::NOT_FOUND,
                _ => StatusCode::OK,
            };
            CHOICES.lock().unwrap().push((choice, client));
            (status, Json(json!({ "status": "off" }))).into_response()
        }
        "/api/public-presence/waitlist" => {
            let signup: serde_json::Value = serde_json::from_slice(body).unwrap();
            let client = headers.get("x-forwarded-for").map(|v| v.to_str().unwrap().to_owned());
            let email = signup["email"].as_str().unwrap_or("").to_owned();
            SIGNUPS.lock().unwrap().push((signup, client));
            if email.starts_with("refused@") {
                (StatusCode::BAD_REQUEST, Json(json!({ "error": { "code": "validation_failed", "message": "Enter a valid email." } }))).into_response()
            } else if email.starts_with("limited@") {
                (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": { "code": "rate_limited", "message": "Too many requests." } }))).into_response()
            } else if email.starts_with("down@") {
                StatusCode::INTERNAL_SERVER_ERROR.into_response()
            } else if email.starts_with("again@") {
                Json(json!({ "id": "wls_01", "version": 3, "status": "already-joined" })).into_response()
            } else if email.starts_with("before@") {
                (StatusCode::CREATED, Json(json!({ "id": "wls_01", "version": 1, "status": "joined" }))).into_response()
            } else {
                (StatusCode::CREATED, Json(json!({ "id": "wls_01", "version": 1, "status": "joined", "answersKey": "k-1" })))
                    .into_response()
            }
        }
        _ => (StatusCode::NOT_FOUND, Json(json!({ "error": { "code": "not_found", "message": "Not found." } }))).into_response(),
    }
}

/// The policy values envelope: every whitelisted value but the high-value clearance threshold, and
/// the standard sales fee dropping to 7.5% on November 15 (within the 30-day callout).
fn policy_values() -> serde_json::Value {
    let plain =
        |kind: &str, value: serde_json::Value| json!({ "type": kind, "value": value, "effectiveFrom": null, "upcoming": [] });
    let usd = |amount: &str| json!({ "type": "money", "value": amount, "currency": "USD", "effectiveFrom": "2026-01-01T00:00:00.000Z", "upcoming": [] });
    let mut values = serde_json::Map::new();
    values.insert(
        "marketplace-sales-fee.standard.bps".into(),
        json!({ "type": "bps", "value": 800, "effectiveFrom": null, "upcoming": [{ "value": 750, "effectiveFrom": "2026-11-15T00:00:00.000Z" }] }),
    );
    for (key, value) in [
        ("marketplace-sales-fee.standard.fixed", usd("0.30")),
        ("marketplace-sales-fee.standard.cap", usd("50.00")),
        ("marketplace-sales-fee.shipping-allowance.bps", plain("bps", json!(500))),
        ("checkout-processing-fee.card.bps", plain("bps", json!(325))),
        ("checkout-processing-fee.card.fixed", usd("0.30")),
        ("checkout-processing-fee.bank-account.bps", plain("bps", json!(0))),
        ("checkout-processing-fee.bank-account.fixed", usd("0.00")),
        ("checkout-processing-fee.platform-credit.bps", plain("bps", json!(0))),
        ("checkout-processing-fee.platform-credit.fixed", usd("0.00")),
        ("settlement.clearance.base.days", plain("days", json!(3))),
        ("settlement.clearance.extended.days", plain("days", json!(14))),
        ("settlement.payout.minimum", usd("1.00")),
        ("settlement.payout.maximum", usd("25000.00")),
        ("settlement.payout-fee.bps", plain("bps", json!(25))),
        ("settlement.payout-fee.fixed", usd("0.25")),
        ("settlement.payout-fee.monthly", usd("2.00")),
        ("support-deadlines.product-not-received.seller-response.hours", plain("hours", json!(48))),
        ("support-deadlines.product-not-received.support-review.hours", plain("hours", json!(72))),
        ("support-deadlines.item-problem.post-delivery-open.days", plain("days", json!(30))),
        ("support-deadlines.product-not-as-described.seller-response.hours", plain("hours", json!(48))),
        ("support-deadlines.product-damaged.seller-response.hours", plain("hours", json!(48))),
        ("support-deadlines.wrong-product-received.seller-response.hours", plain("hours", json!(48))),
        ("support-deadlines.missing-products.seller-response.hours", plain("hours", json!(48))),
        ("support-deadlines.return-request.seller-response.hours", plain("hours", json!(48))),
        ("support-deadlines.buyer-cancel-request.seller-response.hours", plain("hours", json!(24))),
    ] {
        values.insert(key.into(), value);
    }
    json!({ "values": values, "resolvedAt": "2026-10-28T12:00:00.000Z", "propagationSeconds": 60, "changeCalloutDays": 30 })
}

struct Site {
    router: corten::Router,
    calls: Calls,
}

#[tokio::test]
#[ignore = "requires Playwright Chromium; run explicitly for public landing changes"]
async fn collector_landing() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (mut config, _calls) = Site::fixture(false, &origin, false).await;
    config.discord = Some(format!("{origin}/community"));
    let server = tokio::spawn(corten::serve_on(vec![listener], app(config)));
    // The same page once Catalog has promoted art, as staging and production draw it.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let catalog = format!("http://{}", listener.local_addr().unwrap());
    let (mut config, _calls) = Site::fixture(false, "http://catalog.example.test", false).await;
    config.discord = Some(format!("{catalog}/community"));
    let populated = tokio::spawn(corten::serve_on(vec![listener], app(config)));
    let status = tokio::task::spawn_blocking(move || {
        std::process::Command::new("node").args(["../scripts/smoke-collector-home.mjs", &origin, &catalog]).status()
    })
    .await
    .unwrap()
    .unwrap();
    server.abort();
    populated.abort();
    assert!(status.success(), "collector landing smoke: {status}");
}

/// Pictures whose files do not load, among Catalog's promoted prints and among the examples.
#[tokio::test]
#[ignore = "requires Playwright Chromium; run explicitly for changes to pictures"]
async fn lost_pictures() {
    for (pictures, catalog) in [("public", Some("http://catalog.example.test")), ("public-examples", None)] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (config, _calls) = Site::fixture(false, catalog.unwrap_or(&origin), false).await;
        let server = tokio::spawn(corten::serve_on(vec![listener], app(config)));
        let status = tokio::task::spawn_blocking(move || {
            std::process::Command::new("node").args(["../scripts/smoke-lost-pictures.mjs", &origin, pictures]).status()
        })
        .await
        .unwrap()
        .unwrap();
        server.abort();
        assert!(status.success(), "lost pictures, {pictures}: {status}");
    }
}

/// Draws the landing page's states in the route visual contract and keeps the pictures
/// (`scripts/capture-routes.mjs`): once Catalog has promoted art, and before.
#[tokio::test]
#[ignore = "requires Playwright Chromium; run explicitly for the route visual evidence"]
async fn route_evidence() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ready = format!("http://{}", listener.local_addr().unwrap());
    let (config, _calls) = Site::fixture(false, "http://catalog.example.test", false).await;
    let populated = tokio::spawn(corten::serve_on(vec![listener], app(config)));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let empty = format!("http://{}", listener.local_addr().unwrap());
    let (config, _calls) = Site::fixture(false, &empty, false).await;
    let bare = tokio::spawn(corten::serve_on(vec![listener], app(config)));
    let status = tokio::task::spawn_blocking(move || {
        std::process::Command::new("node").args(["../scripts/capture-routes.mjs", "public", &ready, &empty]).status()
    })
    .await
    .unwrap()
    .unwrap();
    populated.abort();
    bare.abort();
    assert!(status.success(), "route evidence: {status}");
}

/// The landing page's new words reach the route visual contract in the change that makes them.
#[tokio::test]
async fn the_route_visual_contract_says_what_the_landing_page_says() {
    let contract: serde_json::Value =
        serde_json::from_str(include_str!("../../../../packages/design-system/ROUTE_VISUAL_CONTRACT.json")).unwrap();
    let route = contract["routes"].as_array().unwrap().iter().find(|route| route["host"] == "public").unwrap();
    for (state, how) in route["states"].as_object().unwrap() {
        let Some(address) = how["address"].as_str() else { continue };
        let origin = if how["catalog"] == "empty" { "https://chasesets.com" } else { "https://catalog.example.test" };
        let (status, _, page) = Site::new(false, origin).await.get(address, None).await;
        assert_eq!(status, StatusCode::OK, "{state}");
        // The words as read: the headline marks one of its own.
        let words: String = page.split('<').map(|part| part.split_once('>').map_or(part, |(_, after)| after)).collect();
        for said in ["heading", "shows", "action"] {
            let said = how[said].as_str().unwrap();
            assert!(words.contains(said), "ROUTE_VISUAL_CONTRACT.json, landing {state}: no {said:?}");
        }
    }
}

impl Site {
    async fn new(indexing: bool, origin: &str) -> Self {
        Site::with(indexing, origin, false).await
    }

    /// A site whose developer portal is open or not.
    async fn with(indexing: bool, origin: &str, developers: bool) -> Self {
        let (config, calls) = Self::fixture(indexing, origin, developers).await;
        Site { router: app(config).router(), calls }
    }

    async fn fixture(indexing: bool, origin: &str, developers: bool) -> (Config, Calls) {
        Self::fixture_with(indexing, origin, developers, Router::new()).await
    }

    async fn fixture_with(indexing: bool, origin: &str, developers: bool, routes: Router<Calls>) -> (Config, Calls) {
        let calls = Calls::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api = format!("http://{}", listener.local_addr().unwrap());
        let stand_in = routes.fallback(pricing).with_state(calls.clone());
        tokio::spawn(async move { axum::serve(listener, stand_in).await.unwrap() });
        let config = Config {
            platform: Platform::new(&api),
            now: std::time::SystemTime::now,
            origin: origin.into(),
            marketplace: "https://marketplace.chasesets.com".into(),
            indexing,
            discord: None,
            developers,
            home: Default::default(),
            showcase: Default::default(),
            prices: Default::default(),
        };
        (config, calls)
    }

    /// A form post; `from` is the connection's address and the `X-Forwarded-For` it sends (a
    /// `oneshot` request has no address of its own).
    async fn post(&self, path: &str, form: &str, from: Option<(&str, &str)>) -> (StatusCode, HeaderMap, String) {
        let mut req = Request::post(path)
            .header(header::HOST, "localhost:7797")
            .header(header::ACCEPT, "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
            .header(header::ORIGIN, "http://localhost:7797")
            .header("sec-fetch-site", "same-origin")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
        if let Some((_, forwarded)) = from {
            req = req.header("x-forwarded-for", forwarded);
        }
        let mut req = req.body(Body::from(form.to_owned())).unwrap();
        if let Some((peer, _)) = from {
            let peer: std::net::SocketAddr = format!("{peer}:50000").parse().unwrap();
            req.extensions_mut().insert(corten::PeerAddr(peer));
        }
        let res = self.router.clone().oneshot(req).await.unwrap();
        let (status, headers) = (res.status(), res.headers().clone());
        let body = res.into_body().collect().await.unwrap().to_bytes();
        (status, headers, String::from_utf8(body.to_vec()).unwrap())
    }

    async fn get(&self, path: &str, cookie: Option<&str>) -> (StatusCode, HeaderMap, String) {
        let mut req = Request::get(path).header(header::HOST, "localhost:7797");
        if let Some(cookie) = cookie {
            req = req.header(header::COOKIE, cookie);
        }
        let res = self.router.clone().oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
        let (status, headers) = (res.status(), res.headers().clone());
        let body = res.into_body().collect().await.unwrap().to_bytes();
        (status, headers, String::from_utf8(body.to_vec()).unwrap())
    }
}

fn cache(headers: &HeaderMap) -> &str {
    headers.get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()).unwrap_or("")
}

#[test]
fn browser_colors_match_the_design_system_exports() {
    for (source, color) in [
        (include_str!("../../platform/tokens/base.tokens.json"), crate::site::LIGHT_BACKGROUND),
        (include_str!("../../platform/tokens/dark.tokens.json"), crate::site::DARK_BACKGROUND),
    ] {
        let tokens: serde_json::Value = serde_json::from_str(source).unwrap();
        assert_eq!(tokens["color"]["background"]["$value"]["hex"], color);
    }
}

#[tokio::test]
async fn a_second_market_sweep_reuses_public_prices_across_themes() {
    let site = Site::new(true, "https://chasesets.com").await;
    for choice in [None, Some("chase_sets_color_mode=light")] {
        for i in 0..128 {
            let (status, headers, page) = site.get(&format!("/market/sweep-{i}"), choice).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(cache(&headers), "private, no-cache");
            assert!(page.contains(&format!("sweep-{i}</h1>")));
        }
        assert_eq!(site.calls.lock().unwrap().len(), 128);
    }
}

#[tokio::test]
async fn simultaneous_market_visitors_share_a_cold_read_not_their_theme() {
    let site = Site::new(true, "https://chasesets.com").await;
    let site = &site;
    let visit = |theme| async move {
        let (status, headers, page) = site.get("/market/twilight", Some(&format!("chase_sets_color_mode={theme}"))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(cache(&headers), "private, no-cache");
        assert!(page.contains(&format!(r#"data-theme="{theme}""#)));
    };
    tokio::join!(visit("light"), visit("dark"), visit("light"), visit("dark"));
    assert_eq!(site.calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn only_the_data_is_shared_between_themed_pages() {
    for light_first in [true, false] {
        let site = Site::with(true, "https://chasesets.com", true).await;
        for path in [
            "/",
            "/help",
            "/privacy",
            "/compare/ebay",
            "/developers",
            "/market/twilight",
            "/missing",
            "/market/nope",
            "/market/down",
        ] {
            let light = Some("chase_sets_color_mode=light");
            let choices = if light_first { [light, None] } else { [None, light] };
            for cookie in choices {
                let (status, headers, page) = site.get(path, cookie).await;
                let expected = match path {
                    "/missing" | "/market/nope" => StatusCode::NOT_FOUND,
                    "/market/down" => StatusCode::BAD_GATEWAY,
                    _ => StatusCode::OK,
                };
                assert_eq!(status, expected, "{path}");
                assert_eq!(cache(&headers), "private, no-cache", "{path}");
                assert!(!headers.contains_key(header::SET_COOKIE));
                let theme = if cookie.is_some() { "light" } else { "dark" };
                let root = page.split_once("<html ").unwrap().1.split('>').next().unwrap();
                assert!(root.contains(&format!(r#"data-theme="{theme}""#)), "{path}: {root}");
            }
        }
        let calls = site.calls.lock().unwrap();
        assert!(calls.iter().all(|(_, h)| !h.contains_key(header::COOKIE)));
        assert_eq!(calls.iter().filter(|(p, _)| p.ends_with("/twilight")).count(), 1);
        assert_eq!(calls.iter().filter(|(p, _)| p.ends_with("/nope")).count(), 1, "only the miss is shared");
        assert_eq!(calls.iter().filter(|(p, _)| p.ends_with("/down")).count(), 2, "failures are not kept");
    }
}

#[tokio::test]
async fn appearance_posts_a_host_only_choice_and_redirects_only_to_local_pages() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (_, _, page) = site.get("/?game=magic", None).await;
    assert!(page.contains(r#"name="return_to" value="/?game=magic""#), "the form comes back to this page: {page}");
    site.calls.lock().unwrap().clear();
    for value in ["light", "dark", "system"] {
        let (status, headers, _) = site.post("/appearance", &format!("choice={value}&return_to=%2F%3Fgame%3Dmagic"), None).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(headers[header::LOCATION], "/?game=magic");
        let cookie = headers[header::SET_COOKIE].to_str().unwrap();
        assert!(cookie.starts_with(&format!("chase_sets_color_mode={value};")));
        for attr in ["Path=/", "Secure", "HttpOnly", "SameSite=Lax", "Max-Age=34560000"] {
            assert!(cookie.split("; ").any(|part| part == attr), "{attr}");
        }
        assert!(!cookie.to_ascii_lowercase().contains("domain="));
    }
    for body in [
        "choice=blue&return_to=%2F",
        "choice=light&return_to=%2F%2Fexample.test",
        "choice=system&return_to=%2F%5Cexample.test",
        "choice=dark&return_to=https%3A%2F%2Fexample.test",
        "choice=light&return_to=%2Fnot-a-route",
    ] {
        let (status, headers, _) = site.post("/appearance", body, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(!headers.contains_key(header::SET_COOKIE));
    }
    let request = Request::post("/appearance")
        .header(header::HOST, "localhost:7797")
        .header(header::ORIGIN, "https://other.example")
        .header("sec-fetch-site", "cross-site")
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(Body::from("choice=dark&return_to=%2F"))
        .unwrap();
    let response = site.router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(!response.headers().contains_key(header::SET_COOKIE));
    assert!(site.calls.lock().unwrap().is_empty(), "a preference never calls the API");
}

#[tokio::test]
async fn a_market_page_draws_the_items_stats_and_links_with_a_private_theme() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/market/twilight", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("<title>Twilight Masquerade Elite Trainer Box Price History | Chase Sets</title>"), "{page}");
    assert!(page.contains(r#"<link rel="canonical" href="https://chasesets.com/market/twilight""#), "{page}");
    assert!(page.contains(r#"<meta property="og:url" content="https://chasesets.com/market/twilight""#), "{page}");
    assert!(!page.contains("noindex"), "{page}");
    assert!(page.contains(r#"<h1 class="page-title__reading-title">Twilight Masquerade Elite Trainer Box</h1>"#), "{page}");
    assert_eq!(page.matches("<h1").count(), 1, "{page}");
    // The stats are a list, not headings, and say what public-web says.
    for text in [
        "Last sold",
        "$44.50",
        "Mar 20, 2026",
        "Median (30 days)",
        "No data yet",
        "0 trades",
        "Active listings",
        ">3<",
        "Starting at $43.25",
        "0% sell-through (30 days)",
    ] {
        assert!(page.contains(text), "{text} in {page}");
    }
    // Price history, Market stats and Buy or sell: public-web's stat values are headings too.
    assert_eq!(page.matches("<h2").count(), 3, "{page}");
    assert!(page.contains(r#"<dd class="stats__value">$44.50</dd>"#));
    assert_eq!(
        page.matches(r#"<dd class="stats__value"><span class="numeric-value__words">No data yet</span></dd>"#).count(),
        2,
        "{page}"
    );
    assert!(page.contains(r#"<dd class="stats__value">3</dd>"#), "{page}");
    assert!(page.contains("Starting at $43.25</li>"), "{page}");
    // No trades in the series: the empty chart.
    assert!(page.contains("Data will appear here once activity accumulates."), "{page}");
    assert!(!page.contains("<svg viewBox=\"0 0 640 220\""), "{page}");
    assert_eq!(page.matches(r#"href="https://marketplace.chasesets.com/items/twilight""#).count(), 3, "{page}");
    // The lowest ask as a Product, on the production site.
    assert!(page.contains(r#""lowPrice":"43.25""#), "{page}");
    // The API was asked for the page with nothing of the visitor's.
    let calls = site.calls.lock().unwrap();
    let (path, sent) = &calls[0];
    assert_eq!(path, "/api/marketplace/public/market-pages/twilight");
    assert!(sent.get(header::COOKIE).is_none());
    assert_eq!(sent["x-forwarded-host"], "chasesets.com");
    assert_eq!(sent["chase-sets-read-target-context"], "pricing");
}

#[tokio::test]
async fn a_visitor_with_a_cookie_gets_the_same_page_kept_by_their_browser_only() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/market/twilight", Some("chase_sets_session=s")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("Starting at $43.25"));
    assert!(site.calls.lock().unwrap().iter().all(|(_, sent)| sent.get(header::COOKIE).is_none()));
}

#[tokio::test]
async fn each_currency_has_its_chart_and_stats_and_a_single_day_is_not_a_trend() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/market/charizard", None).await;
    assert_eq!(cache(&headers), "private, no-cache");
    assert_eq!(status, StatusCode::OK, "{page}");
    for text in [
        "Price history (USD)",
        "Market stats (USD)",
        "Price history (CAD)",
        "Market stats (CAD)",
        "46% sell-through (30 days)",
        "10% sell-through (30 days)",
        "Price unavailable",
        "3 trades",
        "1 trade<",
    ] {
        assert!(page.contains(text), "{text} in {page}");
    }
    // USD: two days, the median or else the last price, a band from each day's low to high.
    assert_eq!(
        page.matches(r#"<svg viewBox="0 0 640 220" role="img" aria-label="Price history for Charizard""#).count(),
        1,
        "{page}"
    );
    assert!(page.contains("Charizard: 2 points, from $380.00 to $390.00."), "{page}");
    assert_eq!(page.matches(r#"<dd class="stats__value">$390.00</dd>"#).count(), 2, "{page}");
    assert_eq!(page.matches("time-series__chart-band").count(), 1, "{page}");
    // CAD: one day.
    assert!(page.contains("Not enough data yet"), "{page}");
    // The asks are shown once, beside the listings link; there are none, and a listing has no price.
    assert_eq!(page.matches("Price unavailable").count(), 1, "{page}");
    // No priced listing: no structured data.
    assert!(!page.contains("application/ld+json"), "{page}");
}

#[tokio::test]
async fn each_currency_has_its_own_lowest_ask_and_nothing_for_sale_is_not_a_missing_price() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, _, page) = site.get("/market/lugia", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page.matches("Starting at ").count(), 2, "one for each currency: {page}");
    assert!(page.contains("Starting at $12.50") && page.contains("Starting at CA$18.00"), "{page}");
    assert!(!page.contains("Price unavailable") && !page.contains("No live asks"), "{page}");

    let (status, _, page) = site.get("/market/pikachu", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page.matches("No live asks").count(), 1, "{page}");
    assert!(!page.contains("Starting at ") && !page.contains("Price unavailable"), "{page}");
}

#[tokio::test]
async fn an_unknown_page_is_not_found_and_a_failed_read_is_a_502_no_cache_keeps() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/market/nope", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(
        page.contains("Page not found") && page.contains("This public page does not exist or is no longer available."),
        "{page}"
    );
    assert!(page.contains(r#"href="/">"#), "the home page is this app's, in the other layout: {page}");
    let (status, headers, page) = site.get("/market/down", None).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("Something went wrong") && page.contains(r#"href="" data-reload>Try again</a>"#), "{page}");
    // A post that cannot be taken is not a page to load again.
    let (status, _, page) = site.post("/market/down", "a=b", None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "{page}");
    assert!(page.contains("This request could not be completed.") && !page.contains("Try again</a>"), "{page}");
}

#[tokio::test]
async fn off_the_production_site_or_without_indexing_there_is_no_structured_data() {
    let site = Site::new(true, "http://localhost:7797").await;
    let (_, _, page) = site.get("/market/twilight", None).await;
    assert!(page.contains(r#"<link rel="canonical" href="http://localhost:7797/market/twilight""#), "{page}");
    assert!(!page.contains("application/ld+json"), "{page}");
    let site = Site::new(false, "https://chasesets.com").await;
    let (_, _, page) = site.get("/market/twilight", None).await;
    assert!(page.contains(r#"<meta name="robots" content="noindex,nofollow""#), "{page}");
    assert!(!page.contains("application/ld+json"), "{page}");
}

#[tokio::test]
async fn robots_and_the_sitemap_follow_indexing() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, robots) = site.get("/robots.txt", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(cache(&headers).starts_with("public, max-age="), "{headers:?}");
    assert_eq!(robots, "User-agent: *\nAllow: /\nSitemap: https://chasesets.com/sitemap.xml\n");
    let (status, headers, sitemap) = site.get("/sitemap.xml", None).await;
    assert_eq!(status, StatusCode::OK, "{sitemap}");
    assert!(headers[header::CONTENT_TYPE].to_str().unwrap().contains("xml"));
    assert!(
        sitemap.contains("<loc>https://chasesets.com/market/twilight</loc><lastmod>2026-10-26T17:18:39.931Z</lastmod>"),
        "{sitemap}"
    );
    assert!(
        sitemap.contains("<loc>https://chasesets.com/market/a&amp;b</loc>") || sitemap.contains("/market/a%26b</loc>"),
        "{sitemap}"
    );

    let site = Site::new(false, "https://chasesets.com").await;
    let (_, _, robots) = site.get("/robots.txt", None).await;
    assert_eq!(robots, "User-agent: *\nDisallow: /\n");
    let (status, _, sitemap) = site.get("/sitemap.xml", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!sitemap.contains("<url>"), "{sitemap}");
    assert!(site.calls.lock().unwrap().is_empty(), "no read when the site is not indexed");
}

#[test]
fn indexing_is_on_unless_the_variable_says_off() {
    use crate::app::indexing;
    assert!(indexing(None));
    assert!(indexing(Some("true")));
    assert!(indexing(Some("1")));
    for off in ["0", "false", "No", "OFF"] {
        assert!(!indexing(Some(off)), "{off}");
    }
}

#[tokio::test]
async fn both_layouts_have_one_toaster_after_main_that_says_a_submit_that_got_no_answer() {
    let site = Site::new(true, "https://chasesets.com").await;
    for path in ["/", "/welcome?signup=wls_01"] {
        let (status, headers, page) = site.get(path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {page}");
        assert_eq!(cache(&headers), "private, no-cache", "{path}");
        assert_eq!(page.matches(r#"id="ui-toast""#).count(), 1, "{path}: {page}");
        let after = page.split_once("</main>").map_or("", |(_, after)| after);
        assert!(
            after.contains("That did not go through, and may not have been saved. Check and try again."),
            "{path}: the failed text: {after}"
        );
    }
}

#[tokio::test]
async fn promoted_prints_link_to_the_actual_item_and_never_inherit_an_example_identity() {
    let site = Site::new(false, "https://catalog.example.test").await;
    for cookie in [None, Some("chase_sets_color_mode=light")] {
        let (status, headers, page) = site.get("/", cookie).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(cache(&headers), "private, no-cache");
        assert!(page.contains("data-catalog-prints") && !page.contains("data-checklist"));
        assert!(page.contains("Base Set 44/102") && !page.contains("OP01-003"));
        assert!(!page.contains("bulbasaur-166.webp"));
        assert!(page.contains(r#"href="https://marketplace.chasesets.com/items/bulbasaur""#));
        assert!(page.contains(r#"srcset="https://assets.chasesets.com/catalog/items/cat_001/product-image/front.webp 160w""#));
    }
    assert_eq!(site.calls.lock().unwrap().iter().filter(|(path, _)| path == "/api/marketplace/items").count(), 1);
}

#[tokio::test]
async fn slow_catalog_refresh_keeps_the_waitlist_open_and_fills_the_next_visit() {
    use std::time::Duration;
    let release = Arc::new(tokio::sync::Notify::new());
    let held = release.clone();
    let routes = Router::new().route(
        "/api/marketplace/items",
        axum::routing::get(move |state: State<Calls>, uri: Uri, headers: HeaderMap| async move {
            let response = pricing(state, uri, headers, Bytes::new()).await;
            held.notified().await;
            response
        }),
    );
    let (config, calls) = Site::fixture_with(false, "https://catalog.example.test", false, routes).await;
    let site = Site { router: app(config).router(), calls };
    let reads = || site.calls.lock().unwrap().iter().filter(|(path, _)| path == "/api/marketplace/items").count();
    for cookie in [None, Some("chase_sets_color_mode=light")] {
        let (status, headers, page) = site.get("/", cookie).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(cache(&headers), "private, no-cache");
        assert!(page.contains("data-checklist") && page.contains(r#"id="waitlist-form""#));
    }
    assert_eq!(reads(), 1);
    release.notify_one();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let (_, _, page) = site.get("/", None).await;
            if page.contains("data-catalog-prints") {
                assert!(page.contains(r#"href="https://marketplace.chasesets.com/items/bulbasaur""#));
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the original read should fill the showcase cache");
    assert_eq!(reads(), 1);
}

#[tokio::test]
async fn the_home_page_draws_the_waitlists_landing_with_a_private_theme() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("<title>Chase Sets Early Access | Trading Card Marketplace</title>"), "{page}");
    assert!(page.contains(r#"<link rel="canonical" href="https://chasesets.com/""#), "{page}");
    assert!(page.contains(r#"<meta name="twitter:card" content="summary_large_image""#), "{page}");
    assert!(
        page.contains(r#"<meta property="og:image" content="https://chasesets.com/assets/"#)
            && page.contains(r#"/home/chase-sets-og-default.png""#),
        "the social card is absolute: {page}"
    );
    assert!(page.contains(r#"href="https://marketplace.chasesets.com/search""#));
    assert!(page.contains(r#"id="home-orientation-rail-title""#), "home uses the shared orientation rail: {page}");
    assert!(
        page.contains(r#"<h2 id="home-orientation-rail-title">Take a look</h2>"#),
        "the rail says what can be done today: {page}"
    );
    // Trading is not open, so nothing here sends anyone in to buy or sell.
    assert!(page.contains("Browse the catalog now. Buying and selling open later, by invitation."), "{page}");
    assert!(page.contains("<h3>Catalog</h3>") && page.contains("<h3>Early access</h3>"), "{page}");
    assert_eq!(page.matches("orientation-rail__orientation-action").count(), 2, "{page}");
    assert!(!page.contains("Already invited?") && !page.contains("/account/sales"), "{page}");
    // The sample order is read as it is drawn: a table labelled as a sample, with both carts' totals.
    let sample = page.split_once(r#"id="compare-shipping""#).expect("the sample order").1;
    let sample = sample.split_once("</table>").expect("the sample order's table").0;
    for part in [
        ">Sample order</p>",
        ">Three cards to go</h2>",
        ">Lowest item prices</span>",
        ">2 packages</span>",
        ">One seller</span>",
        ">1 package</span>",
        r#"<th scope="row">3 cards</th><td>$4.00</td><td>$4.75</td>"#,
        r#"<th scope="row">Shipping</th><td>$3.50</td><td>$1.50</td>"#,
        r#"<th scope="row">Estimated before tax</th><td>$7.50</td>"#,
        ">$6.25</span>",
    ] {
        assert!(sample.contains(part), "the sample order is missing {part}: {sample}");
    }
    assert!(page.contains("Illustration only. These are not listings or a delivery quote."), "{page}");
    assert!(!page.contains(r#"name="shipping""#), "the sample needs no choice to be read: {page}");
    // The launch scope is in the pitch, and nothing beyond it is named.
    assert!(page.contains("trading card singles, graded cards, and sealed products"), "{page}");
    assert!(!page.contains("Hoodies") && !page.contains("Plush"));
    // The credit and the independence notice are part of the artwork's panel.
    let art = page.split_once("data-collection-art").expect("the collection").1;
    let art = art.split_once(r#"id="waitlist-form""#).expect("the form after the collection").0;
    assert!(art.contains("© Pokémon/Nintendo/Creatures/GAME FREAK."), "{art}");
    assert!(art.contains("Chase Sets is independent and not endorsed by the publishers."), "{art}");
    assert!(page.contains("Romance Dawn") && page.contains("OP01-003"));
    assert!(page.contains("Scarlet &amp; Violet—151") && page.contains("166/165"));
    assert!(page.contains("The First Chapter") && page.contains("137/204"));
    for art in ["luffy-op01-003.webp", "bulbasaur-166.webp", "ariel-137.webp"] {
        assert!(page.contains(&format!("/home/{art}")), "missing publisher artwork: {art}");
    }
    assert!(!page.contains("data-catalog-prints"));
    assert!(!page.contains("sunwing.svg") && !page.contains("citadel.svg"));
    assert!(!page.contains(r#"href="https://marketplace.chasesets.com/search?q="#));
    // The root's: the final call to action is dark in either theme.
    assert!(page.starts_with(r#"<!DOCTYPE html><html lang="en" data-theme="dark""#), "{page}");
    // The seller's hero is shown and the buyer's is hidden; the foil word is one span.
    assert!(page.contains(r#"Finish a <span class="brand-foil-text__foil">set</span>. Stock a shop."#), "{page}");
    assert!(page.contains(r#"data-variant-copy="seller_first_v2" hidden"#), "{page}");
    // Both forms post to the address, with the hero's role as radios and the source fields.
    assert_eq!(page.matches(r#"<form class="home-page__form" method="post" action="/""#).count(), 2, "{page}");
    assert!(page.contains(r#"<input type="radio" name="role" value="both" checked>"#), "{page}");
    assert!(page.contains(r#"name="website" tabindex="-1""#), "the honeypot: {page}");
    // The brand links home and the nav to the hero's form, by the id the form has.
    assert!(page.contains(r#"href="/" aria-label="#) && page.contains(r#"id="waitlist-form""#), "{page}");
    assert!(page.contains(r#"href="/#waitlist-form" data-cta="nav""#), "{page}");
    for id in ["chase-logo-nav", "chase-logo-sticky"] {
        assert_eq!(page.matches(&format!(r#"id="{id}""#)).count(), 1, "{page}");
        assert_eq!(page.matches(&format!(r#"fill="url(#{id})""#)).count(), 1, "{page}");
    }
    // The live terms reach the FAQ and its structured data; the counter and the titled promos are drawn.
    assert!(page.contains("3.25% + $0.30 by card, 0% by bank account"), "{page}");
    assert!(page.contains("The percentage applies to the full amount charged, including the fee itself"), "{page}");
    assert!(
        page.contains(r#""@type":"FAQPage""#) && page.contains(r#""target":"https://chasesets.com/#waitlist-form""#),
        "{page}"
    );
    assert!(page.contains("Join 1200+ collectors and sellers already on the list"), "{page}");
    assert!(
        page.contains("See how orders are protected.") && page.contains("See your sales fee before you confirm a listing."),
        "{page}"
    );
    assert_eq!(page.matches("data-promo=").count(), 2, "the untitled message is left out: {page}");
    assert!(page.contains(r#"href="/order-protection""#), "{page}");
    // The roster keeps the address's query and lands on the hero's form.
    assert!(page.contains(r#"href="/?game=pokemon#waitlist-form""#), "{page}");
    assert!(page.contains("Pokémon · English"), "{page}");
    // The Founders draft is one line under the fee table, with its anchor and the terms' link.
    assert_eq!(page.matches(r#"data-section="founders_offer""#).count(), 1, "{page}");
    let fees = page.find(r#"data-section="fee_comparison""#).expect("the fee comparison");
    let draft = page.find(r#"data-section="founders_offer""#).expect("the draft's line");
    let source = page.find(r#"data-target="fee_comparison_source_note""#).expect("the source note");
    assert!(fees < draft && draft < source, "the draft's line is inside the fee comparison: {page}");
    assert!(page.contains(r#"id="founders-offer">Founders offer draft</h3>"#), "{page}");
    assert!(page.contains("The offer isn’t in effect."), "{page}");
    assert!(page.contains(r#"href="/founders" data-cta="founders_offer" data-target="founders_terms""#), "{page}");
    // No byline stands between the last pitch and its form.
    assert!(!page.contains("Founder, Chase Sets"), "{page}");
    assert!(page.contains(r#"<th scope="col">Chase Sets (Founders draft)</th>"#));
    assert!(page.contains(r#"value="low-sales-fees" selected>Low seller fees</option>"#));
    // Nothing about the visitor reached the API.
    assert!(site.calls.lock().unwrap().iter().all(|(_, h)| h.get(header::COOKIE).is_none()));

    // A buyer's campaign gets the buyer's hero and Buy; a game gets its title and card.
    let (_, _, page) = site.get("/?utm_campaign=collectors&game=yu-gi-oh", None).await;
    assert!(page.contains(r#"data-variant-copy="seller_first_v1" hidden"#), "{page}");
    assert!(page.contains(r#"<input type="radio" name="role" value="buy" checked>"#), "{page}");
    assert!(page.contains(r#"<meta property="og:title" content="Yu-Gi-Oh! | Chase Sets Early Access""#), "{page}");
    assert!(page.contains(r#"<meta name="twitter:description" content="Add Yu-Gi-Oh! to your early access request."#), "{page}");
    assert!(page.contains("selection will vary by game."), "{page}");
    assert!(!page.contains("full curated catalog"));
    assert!(page.contains("chase-sets-og-yu-gi-oh"), "{page}");
    assert!(page.contains(r#"<input type="hidden" name="games" value="yu-gi-oh">"#), "{page}");
    assert!(page.contains(r#"href="/?utm_campaign=collectors&amp;game=pokemon#waitlist-form""#), "{page}");
    // The reads are kept: a second visit reads nothing again.
    let reads = site.calls.lock().unwrap().len();
    site.get("/", None).await;
    assert_eq!(site.calls.lock().unwrap().len(), reads, "kept for the next visitor");
}

#[tokio::test]
async fn an_old_fee_calculator_share_link_moves_to_the_compare_page() {
    let site = Site::new(true, "https://chasesets.com").await;
    let query = "price=12.50&utm_source=fee-calculator&utm_medium=share&utm_campaign=what-you-keep";
    let (status, headers, _) = site.get(&format!("/?{query}"), None).await;
    assert_eq!(status, StatusCode::MOVED_PERMANENTLY);
    assert_eq!(headers[header::LOCATION], format!("/compare/tcgplayer?{query}#fee-calculator"));
    assert!(site.calls.lock().unwrap().is_empty(), "no read for a move");
}

#[tokio::test]
async fn joining_sends_the_signup_and_goes_to_the_welcome_page() {
    let site = Site::new(true, "https://chasesets.com").await;
    let form = "panel=hero&email=ada%40example.com&role=buy&games=pokemon&games=pokemon&website=&page_path=%2F%3Fref%3Dwls_9&referrer=https%3A%2F%2Fexample.com%2F&utm_source=&utm_medium=&utm_campaign=x&utm_content=&utm_term=&referred_by_signup_id=wls_9";
    let (status, headers, page) = site.post("/?ref=wls_9", form, None).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{page}");
    assert_eq!(
        headers[header::LOCATION],
        "/welcome?signup=wls_01&key=k-1&fresh=1&role=buy&variant=seller_first_v2&game=pokemon&attributed=1"
    );
    {
        let signups = SIGNUPS.lock().unwrap();
        let (signup, client) = signups.iter().find(|(s, _)| s["email"] == "ada@example.com").unwrap();
        assert_eq!(signup["role"], "buy");
        assert_eq!(signup["interests"], json!(["set-completion"]), "the hero's buyer stands for set completion");
        assert_eq!(signup["referredBySignupId"], "wls_9");
        assert_eq!(signup["website"], serde_json::Value::Null);
        assert_eq!(signup["source"]["pagePath"], "/?ref=wls_9");
        assert_eq!(signup["source"]["referrer"], "https://example.com/");
        assert_eq!(signup["source"]["utmCampaign"], "x");
        assert_eq!(signup["source"]["utmSource"], serde_json::Value::Null);
        assert_eq!(*client, None, "no address when the connection's is not known");
    }

    let form = "panel=final&email=grace%40example.com&role=both&interests=bulk-listing&page_path=%2F";
    let (status, headers, _) = site.post("/", form, Some(("203.0.113.7", "198.51.100.1"))).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/welcome?signup=wls_01&key=k-1&fresh=1&role=both&variant=seller_first_v1");
    // An address that was on the list before, and an answer without a key.
    for (email, location) in [
        ("again", "/welcome?signup=wls_01&already=1&role=sell&variant=seller_first_v1"),
        ("before", "/welcome?signup=wls_01&fresh=1&role=sell&variant=seller_first_v1"),
    ] {
        let form = format!("panel=hero&email={email}%40example.com&role=sell&page_path=%2F");
        let (status, headers, _) = site.post("/", &form, None).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(headers[header::LOCATION], location);
    }
    let signups = SIGNUPS.lock().unwrap();
    let (signup, client) = signups.iter().find(|(s, _)| s["email"] == "grace@example.com").unwrap();
    assert_eq!(signup["interests"], json!(["bulk-listing"]));
    assert_eq!(signup["marketingConsent"], false);
    assert_eq!(
        client.as_deref(),
        Some("203.0.113.7"),
        "the connection's address, not what the browser wrote: no proxy is listed (PROXIES), so the header is not read"
    );
}

#[tokio::test]
async fn a_refused_signup_draws_the_page_again_with_the_apis_message() {
    let site = Site::new(true, "https://chasesets.com").await;
    let form = "panel=final&email=refused%40example.com&role=sell&interests=pricing-tools&marketing_consent=yes&page_path=%2F";
    let (status, headers, page) = site.post("/", form, None).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{page}");
    assert_eq!(cache(&headers), "private, no-cache", "{headers:?}");
    assert!(page.contains("Enter a valid email."), "{page}");
    assert!(page.contains(r#"value="refused@example.com""#), "what was sent stays in its form: {page}");
    assert!(page.contains(r#"<option value="pricing-tools" selected>"#), "{page}");
    assert!(page.contains(r#"name="marketing_consent" value="yes" checked"#), "{page}");
    assert!(page.contains("data-failed"), "{page}");
    let (status, _, page) = site.post("/", "panel=hero&email=limited%40example.com&role=both&page_path=%2F", None).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{page}");
    assert!(page.contains("Too many requests."), "{page}");
    let (status, _, page) = site.post("/", "panel=hero&email=down%40example.com&role=both&page_path=%2F", None).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{page}");
    assert!(page.contains("We could not request early access. Please check the form and try again."), "{page}");
}

/// A refused signup is drawn in the layout of the page it was sent from. In another
/// (`corten-shell`), Corten's runtime reloads the page and the refusal is never seen. A file is the
/// same for every visitor, so shared caches still keep it.
#[tokio::test]
async fn a_refused_signup_keeps_the_layout_it_was_sent_from() {
    let site = Site::new(true, "https://chasesets.com").await;
    let ask = |path: &str, accept: &str| {
        let mut req =
            Request::get(path).header(header::HOST, "localhost:7797").header(header::ACCEPT, accept).body(Body::empty()).unwrap();
        req.extensions_mut().insert(corten::PeerAddr("203.0.113.9:50000".parse::<std::net::SocketAddr>().unwrap()));
        site.router.clone().oneshot(req)
    };
    let shown = ask("/", "text/html,*/*;q=0.8").await.unwrap().headers()["corten-shell"].clone();
    let form = "panel=hero&email=limited%40example.com&role=both&page_path=%2F";
    let (status, wrote, page) = site.post("/", form, Some(("203.0.113.9", "203.0.113.9"))).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{page}");
    assert_eq!(wrote["corten-shell"], shown);
    let robots = ask("/robots.txt", "*/*").await.unwrap();
    assert!(cache(robots.headers()).starts_with("public"), "{:?}", robots.headers());
}

#[tokio::test]
async fn a_published_policy_changes_tense_at_the_exact_instant_and_names_the_day_in_wichita() {
    use std::time::{Duration, SystemTime};

    fn effective() -> SystemTime {
        corten::i18n::parse_timestamp("2027-01-03T06:00:00.000Z").unwrap()
    }
    type Clock = fn() -> SystemTime;
    let clocks: [(Clock, &str); 3] = [
        (|| effective() - Duration::from_millis(1), "Takes effect on"),
        (effective, "In effect since"),
        (|| effective() + Duration::from_millis(1), "In effect since"),
    ];
    for (now, words) in clocks {
        let (mut config, calls) = Site::fixture(true, "https://chasesets.com", false).await;
        config.now = now;
        let site = Site { router: app(config).router(), calls };
        for path in ["/terms", "/privacy", "/payments-terms", "/seller-agreement"] {
            let (status, headers, page) = site.get(path, None).await;
            assert_eq!(status, StatusCode::OK, "{path}");
            assert_eq!(cache(&headers), "private, no-cache", "{path}");
            let date = r#"<time datetime="2027-01-03T06:00:00.000Z">January 3, 2027</time>"#;
            assert!(page.contains(&format!("{words} {date}.")), "{path}: expected {words} {date}.");
        }
    }
}

#[tokio::test]
async fn a_policy_page_draws_its_document_and_distinguishes_published_and_pending_texts() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/terms", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("<title>Terms | Chase Sets</title>"), "{page}");
    assert!(page.contains(r#"<link rel="canonical" href="https://chasesets.com/terms""#), "{page}");
    // The effective date in the metadata must agree with the one on the page.
    assert!(!page.contains("noindex"), "{page}");
    assert!(page.contains(r#"<meta name="chase-sets:policy-key" content="terms-of-service""#), "{page}");
    assert!(page.contains(r#"<meta name="chase-sets:policy-publication-status" content="published""#), "{page}");
    assert!(page.contains(r#"<meta name="chase-sets:policy-effective-at" content="2027-01-03T06:00:00.000Z""#), "{page}");
    assert!(page.contains(r#"data-policy-publication-status="published""#), "{page}");
    assert!(page.contains(r#"data-policy-effective-at="2027-01-03T06:00:00.000Z""#), "{page}");
    assert_eq!(page.matches("<h1").count(), 1, "{page}");
    assert!(page.contains(">Chase Sets Terms of Service</h1>"), "{page}");
    // The terms' own words; Print waits for the script.
    assert!(!page.contains("This version isn&#39;t in effect yet"), "{page}");
    assert!(page.contains(r#"type="button" hidden"#) && page.contains(">Print terms</button>"), "{page}");
    assert!(
        page.contains("/scripts/home.js") && !page.contains("policy_page"),
        "Print's handlers are in the shell's script: {page}"
    );
    assert!(page.contains("Version v3") && page.contains("Locale en"), "{page}");
    assert!(page.contains(r#"<time datetime="2027-01-03T06:00:00.000Z">January 3, 2027</time>"#), "{page}");
    // The contents link each section, whose heading carries the id; an approved section has no badge.
    assert!(page.contains(r##"<a href="#wallet-and-payouts">10. Your wallet and payouts</a>"##), "{page}");
    assert!(page.contains(r#"aria-labelledby="wallet-and-payouts""#), "{page}");
    assert!(page.contains(r#"id="wallet-and-payouts">10. Your wallet and payouts</h2>"#), "{page}");
    assert!(!page.contains("Counsel-approved") && !page.contains("Effective date pending"), "{page}");
    // The text refers to its sections by number, and each clause carries its own.
    assert!(page.contains("10.1</span> <strong>What the wallet is.</strong> Your Chase Sets wallet is a record"), "{page}");
    assert!(page.contains("<li>break the law, or list or sell a prohibited item;</li>"), "{page}");
    assert!(page.contains(r#"<a href="/sales-fees">fee schedule</a>"#), "{page}");
    assert!(!page.contains("**") && !page.contains("](https"), "no mark is left in the text: {page}");
    // No lawyer has reviewed this text, and nothing on the page may say or suggest it.
    assert!(!page.to_lowercase().contains("counsel"), "{page}");
    // The shell: the promo bar, and the footer's links, all here now.
    assert_eq!(page.matches("data-promo=").count(), 2, "{page}");
    assert!(page.contains(r#"<li><a href="/privacy">"#), "{page}");
    assert!(page.contains(r#"<li><a href="/help">"#), "{page}");
    assert!(page.contains(r#"<li><a href="/contact">"#), "{page}");

    for (path, version) in [("/seller-agreement", "v2"), ("/privacy", "v3"), ("/payments-terms", "v3")] {
        let (status, _, page) = site.get(path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {page}");
        assert!(!page.contains("noindex"), "{path}: {page}");
        assert!(page.contains(r#"<meta name="chase-sets:policy-publication-status" content="published""#), "{page}");
        assert!(page.contains(&format!("Version {version}")), "{page}");
        if path == "/seller-agreement" {
            assert!(page.contains("Chase Sets Seller Agreement"), "{page}");
        }
        assert!(page.contains(r#"<time datetime="2027-01-03T06:00:00.000Z">January 3, 2027</time>"#), "{page}");
        assert!(!page.contains("Not in effect yet") && page.contains(">Print document</button>"), "{page}");
    }

    // Approval alone gives the agent terms no date or search listing.
    let (status, _, page) = site.get("/agent-terms", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert!(page.contains(r#"<meta name="robots" content="noindex, nofollow""#), "{page}");
    assert!(page.contains(r#"<meta name="chase-sets:policy-publication-status" content="not-in-effect""#), "{page}");
    assert!(page.contains("This version isn&#39;t in effect yet") && page.contains("Version v2"), "{page}");
    assert!(!page.contains("chase-sets:policy-effective-at"), "{page}");
    assert!(page.contains("It applies to you only once it takes effect and, if it is a contract, you accept it."), "{page}");
    assert!(page.contains(r#"role="alert""#), "{page}");

    // A draft nobody approved says so.
    let (status, _, page) = site.get("/authenticity-terms", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert!(page.contains(r#"<meta name="robots" content="noindex, nofollow""#), "{page}");
    assert!(page.contains("Counsel review required before this document takes effect"), "{page}");
    assert!(page.contains(r#"content="counsel-review-required""#), "{page}");

    // The privacy notice's tables keep their columns' names for a screen reader and, on a phone, for the eye.
    let (_, _, page) = site.get("/privacy", None).await;
    assert!(page.contains(r#"<th scope="col" role="columnheader">Purpose</th>"#), "{page}");
    assert!(page.contains(r#"<th scope="row" role="rowheader">Signing in</th>"#), "{page}");
    assert!(page.contains(r#"<th scope="row" role="rowheader">Signing up</th>"#), "{page}");
    assert!(page.contains(r#"aria-hidden="true">What is stored</span>"#), "{page}");
    assert!(!page.contains("noindex"), "{page}");

    // The founders' terms are shared: indexable, with the founders' social card.
    let (_, _, page) = site.get("/founders", None).await;
    assert!(!page.contains("noindex"), "{page}");
    assert!(page.contains(r#"<meta property="og:url" content="https://chasesets.com/founders""#), "{page}");
    assert!(page.contains(r#"<meta property="og:title" content="Founders Offer Draft | Chase Sets""#), "{page}");
    assert!(page.contains(r#"<meta name="twitter:description" content="Read the proposed eligibility rules"#), "{page}");
    assert!(page.contains("The Founders offer is still under review and is not yet in effect."), "{page}");
    assert_eq!(page.matches("Counsel-approved language required").count(), 6, "every section of the draft");
    assert!(
        page.contains(r#"<meta property="og:image" content="https://chasesets.com/assets/"#)
            && page.contains("chase-sets-og-founders"),
        "{page}"
    );
    assert!(page.contains(">Founders offer terms</h1>"), "{page}");

    for path in ["/privacy", "/payments-terms", "/agent-terms", "/authenticity-terms"] {
        let (status, _, page) = site.get(path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {page}");
        assert_eq!(page.matches("<h1").count(), 1, "{path}");
    }
    // Nothing about the visitor reached the API.
    assert!(
        site.calls
            .lock()
            .unwrap()
            .iter()
            .all(|(path, h)| path.starts_with("/api/public-presence/") && h.get(header::COOKIE).is_none())
    );
}

#[tokio::test]
async fn a_policy_page_on_a_site_that_is_not_indexed_says_so() {
    let site = Site::new(false, "https://chasesets.com").await;
    let (_, _, page) = site.get("/terms", None).await;
    assert!(page.contains(r#"<meta name="robots" content="noindex,nofollow""#), "{page}");
}

#[tokio::test]
async fn the_sitemap_lists_the_home_page_and_the_public_policy_pages_first() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (_, _, sitemap) = site.get("/sitemap.xml", None).await;
    for loc in [
        "https://chasesets.com/",
        "https://chasesets.com/terms",
        "https://chasesets.com/privacy",
        "https://chasesets.com/founders",
        "https://chasesets.com/seller-agreement",
        "https://chasesets.com/payments-terms",
    ] {
        assert!(sitemap.contains(&format!("<loc>{loc}</loc>")), "{loc}: {sitemap}");
    }
    assert!(!sitemap.contains("/agent-terms") && !sitemap.contains("/authenticity-terms"), "{sitemap}");
    for loc in
        ["https://chasesets.com/help", "https://chasesets.com/help/selling", "https://chasesets.com/help/selling/getting-paid"]
    {
        assert!(sitemap.contains(&format!("<loc>{loc}</loc>")), "{loc}: {sitemap}");
    }
    assert!(!sitemap.contains("/faq<"), "a moved address is not listed: {sitemap}");
    let (_, _, home) = site.get("/", None).await;
    assert!(home.contains(r#"href="/founders""#), "the home page's founders links are here now: {home}");
}

#[tokio::test]
async fn the_welcome_page_says_where_the_signup_stands_and_asks_a_seller_the_wave_questions() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site
        .get("/welcome?signup=wls_01&key=k-1&fresh=1&role=sell&variant=seller_first_v2&game=pokemon&game=zzz&attributed=1", None)
        .await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert!(!cache(&headers).starts_with("public"), "about one signup: {headers:?}");
    assert!(page.contains("<title>You&#39;re on the list | Chase Sets</title>"), "{page}");
    assert!(page.contains(r#"<meta name="robots" content="noindex, nofollow""#), "{page}");
    assert!(page.contains(r#"<link rel="canonical" href="https://chasesets.com/welcome""#), "{page}");
    assert!(page.contains(">You are on the list</h1>"), "{page}");
    // The summary is read with the page: the place, the advance and the progress.
    assert!(page.contains("You&#39;re #12 of 40 in the beta invite line."), "{page}");
    assert!(page.contains("Up 2 in line thanks to your referrals."), "{page}");
    assert!(page.contains(r#"max="3" value="1""#) && page.contains("1 of 3"), "{page}");
    assert!(page.contains("Invite 3 sellers or buyers"), "{page}");
    // The referral link on the site's origin, with Copy only for a script, and the share links.
    assert!(
        page.contains(r#"value="https://chasesets.com/?ref=wls_01&amp;utm_source=referral&amp;utm_medium=waitlist_share""#),
        "{page}"
    );
    // Copy is corten-ui's CopyButton on the link's field, counted when it reports a copy.
    assert!(page.contains(r#"<input id="welcome-referral-link" type="url" readonly"#), "{page}");
    assert!(
        page.contains(r#"data-scope="ui-copy-button" type="button" class="button__button button__outline button__md" hidden"#),
        "{page}"
    );
    assert!(page.contains(r#""welcome-referral-link""#), "Copy names the field: {page}");
    assert!(page.contains("ui-copied:"), "the copy is counted: {page}");
    assert!(page.contains(r#"href="https://twitter.com/intent/tweet?text=I%20requested%20early%20access"#), "{page}");
    // A seller is asked: the signup's games checked (an unknown one left out), Save without a script.
    assert!(page.contains(r#"<input type="checkbox" name="games" value="pokemon" checked>"#), "{page}");
    assert!(page.contains(r#"<input type="checkbox" name="games" value="yu-gi-oh">"#), "{page}");
    assert!(
        page.contains(r#"action="/welcome?signup=wls_01&amp;key=k-1&amp;fresh=1&amp;role=sell&amp;variant=seller_first_v2&amp;game=pokemon&amp;game=zzz&amp;attributed=1" data-patch"#),
        "{page}"
    );
    assert!(page.contains(r#"data-attributed="1""#) && page.contains(r#"data-variant="seller_first_v2""#), "{page}");
    assert!(page.contains(r#"href="/founders""#), "{page}");

    // The key is in this page's own two forms alone, and no other page is told this address.
    let theirs = [r#"value="/welcome?signup=wls_01&amp;key=k-1&amp;"#, r#"action="/welcome?signup=wls_01&amp;key=k-1&amp;"#];
    assert!(theirs.iter().all(|form| page.contains(form)), "{page}");
    assert_eq!(page.matches("k-1").count(), theirs.len(), "{page}");
    assert!(page.contains(r#"<meta name="referrer" content="strict-origin""#), "{page}");

    // A buyer is not asked; nor is a bookmark without its role, nor a seller whose answers could not be saved.
    for path in ["/welcome?signup=wls_01&key=k-1&role=buy", "/welcome?signup=wls_01&key=k-1", "/welcome?signup=wls_01&role=sell"]
    {
        let (_, _, page) = site.get(path, None).await;
        assert!(!page.contains(r#"name="games""#), "{path}: {page}");
    }
    // An address that was on the list before is told so, and that nothing of it changed.
    let (_, _, page) = site.get("/welcome?signup=wls_01&already=1&role=sell", None).await;
    assert!(page.contains(">You are already on the list</h1>") && page.contains(r#"data-already="1""#), "{page}");
    assert!(page.contains("your place and your answers stay as they were"), "{page}");
    assert!(!page.contains(">You are on the list</h1>") && !page.contains(r#"name="games""#), "{page}");
    // The goal reached; a place not caught up says it is updating; a failed read is the same.
    let (_, _, page) = site.get("/welcome?signup=wls_goal", None).await;
    assert!(page.contains("Referral goal reached.") && page.contains(r#"max="3" value="3""#), "{page}");
    assert!(page.contains("Your place in line is updating."), "{page}");
    // Someone who has only just signed up, and someone whose summary fails, are welcomed all the same.
    for path in ["/welcome?signup=wls_other&fresh=1", "/welcome?signup=wls_down&fresh=1"] {
        let (status, _, page) = site.get(path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert!(page.contains(">You are on the list</h1>"), "{path}: {page}");
        assert!(page.contains("Your place in line is updating.") && page.contains("0 of 3"), "{path}: {page}");
    }
    // No signup, one that is not a signup's id, or one that was never recorded, is not found.
    for path in
        ["/welcome", "/welcome?signup=", "/welcome?signup=wls_A!", "/welcome?signup=abc", "/welcome?signup=wls_gone&fresh=1"]
    {
        let (status, _, page) = site.get(path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
        assert!(!page.contains("You are on the list"), "{path}: {page}");
    }
}

/// The Founders offer is a draft and access is by invitation, so the pages a signup reaches say
/// that and promise no discount, badge, window or open signup.
#[tokio::test]
async fn the_pages_after_signup_call_the_founders_offer_a_draft_and_access_by_invitation() {
    let site = Site::new(true, "https://chasesets.com").await;
    let faq = "/help/getting-started/frequently-asked-questions";
    let promises = [
        "open signup",
        "founders window",
        "founder role",
        "founder number",
        "founder-badge",
        "claims your",
        "lock 0% seller fees",
        "0% window",
        "founders get",
        "0% seller fees on beta",
    ];
    let mut pages = Vec::new();
    for path in ["/welcome?signup=wls_01&key=k-1&role=sell", "/compare/tcgplayer", "/compare/ebay", faq, "/sales-fees", "/press"]
    {
        let (status, _, page) = site.get(path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {page}");
        let lower = page.to_lowercase();
        for promise in promises {
            assert!(!lower.contains(promise), "{path} still says {promise:?}: {page}");
        }
        pages.push(page);
    }
    let [welcome, tcgplayer, ebay, faq, fees, press] = pages.try_into().expect("six pages");

    // The welcome page: the request, not an admission; the draft; an invitation only if one is sent.
    assert!(welcome.contains(">Request received</p>") && welcome.contains("Access is by invitation."), "{welcome}");
    assert!(welcome.contains("The Founders offer is a draft under review"), "{welcome}");
    assert!(welcome.contains("If we invite you, the invitation goes to the email address you gave us."), "{welcome}");
    assert!(welcome.contains("Sellers with a live store are prioritized for earlier waves."), "{welcome}");
    assert!(welcome.contains("Pokémon") && !welcome.contains("Pokemon"), "the game's name as it is written: {welcome}");
    // The share text says what the sender did and that access is by invitation.
    assert!(welcome.contains("Access%20is%20by%20invitation.%20Join%20the%20list%3A%20https"), "{welcome}");

    // A compare page: the calculator and the answer use the standard schedule and name the draft apart from it.
    for page in [&tcgplayer, &ebay] {
        assert!(page.contains(">Founders offer draft</span>") && page.contains(">Read the draft terms</a>"), "{page}");
        assert!(page.contains("The comparison above uses the standard fee schedule."), "{page}");
        assert!(page.contains("For Chase Sets it uses the standard schedule and takes off Order Protection."), "{page}");
        // The answer is on the page and in its structured data.
        assert_eq!(page.matches("is a draft under review and is not included.").count(), 2, "{page}");
        assert!(page.contains("Chase Sets is prelaunch, and access is by invitation."), "{page}");
        assert!(page.contains("Pokémon (English and Japanese)") && !page.contains("Pokemon"), "{page}");
        // A phone stacks the comparison, so each answer carries its marketplace's name.
        assert!(page.contains(r#"<td data-label="Chase Sets">"#), "{page}");
        // Trading is not open: the table's availability and the launch answer say the same sentence.
        assert!(
            page.matches("Trading isn’t open yet. When it opens, it starts by invitation, and you can request early access now.")
                .count()
                >= 2,
            "{page}"
        );
        assert!(!page.contains("Trading is by invitation") && !page.contains("Checkout itself"), "{page}");
        assert!(page.contains("protection. Trading isn’t open yet.</p>"), "the footer: {page}");
    }

    // Help: the questions, the fees page and the press sheet.
    assert!(
        faq.contains("Trading isn&#39;t open yet. When it opens, it starts by invitation.")
            && faq.contains(r#"href="/founders""#),
        "{faq}"
    );
    assert!(faq.contains("The Founders offer is a draft under review and is not a current discount"), "{faq}");
    assert!(fees.contains(">Founders offer (draft)</h2>") && fees.contains("It is not in effect"), "{fees}");
    assert!(fees.contains("joining the waitlist does not guarantee an invitation"), "{fees}");
    assert!(press.contains(">How access works</h2>") && press.contains(">The Founders offer is a draft</h2>"), "{press}");
    assert!(press.contains("Please do not describe it as a current discount, badge, or benefit."), "{press}");
}

#[tokio::test]
async fn a_wave_answer_saves_one_field_with_a_script_and_every_answered_field_without_one() {
    let site = Site::new(true, "https://chasesets.com").await;
    let path = "/welcome?signup=wls_01&key=k-1&role=sell";
    // With a script: the field the form names, a cleared size sent as cleared, and the status in place.
    let req = Request::post(path)
        .header(header::HOST, "localhost:7797")
        .header(header::ORIGIN, "http://localhost:7797")
        .header("sec-fetch-site", "same-origin")
        .header("corten", "action")
        .header("prefer", "corten-draws=whole")
        .header("x-forwarded-for", "203.0.113.9")
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(Body::from("field=inventory_size&games=pokemon&inventory_size=&store_url=https%3A%2F%2Fshop.example"))
        .unwrap();
    let mut req = req;
    req.extensions_mut().insert(corten::PeerAddr("203.0.113.9:50000".parse::<std::net::SocketAddr>().unwrap()));
    let res = site.router.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = String::from_utf8(res.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
    assert!(body.contains(">Saved</p>") && main_of(&body).contains(r#"role="status""#), "{body}");
    let (sent, client) = COHORTS.lock().unwrap().pop().unwrap();
    assert_eq!(sent, json!({ "answersKey": "k-1", "inventorySize": null }), "only the field that changed");
    assert_eq!(client.as_deref(), Some("203.0.113.9"), "the visitor's address, which the limiter keys on");

    // Without one: Save sends the answered fields, and the page says so.
    let (status, headers, _) = site
        .post(
            path,
            "field=all&games=pokemon&games=yu-gi-oh&inventory_size=100_to_500&store_url=",
            Some(("203.0.113.9", "203.0.113.9")),
        )
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/welcome?signup=wls_01&key=k-1&role=sell&saved=1");
    let (sent, _) = COHORTS.lock().unwrap().pop().unwrap();
    assert_eq!(
        sent,
        json!({ "answersKey": "k-1", "games": ["pokemon", "yu-gi-oh"], "inventorySize": "100_to_500" }),
        "an empty store link is not cleared"
    );
    let (_, _, page) = site.get("/welcome?signup=wls_01&key=k-1&role=sell&saved=1", None).await;
    assert!(page.contains(">Saved</p>"), "{page}");

    // A save that fails says so; a signup that is not one is not found.
    let (status, headers, _) = site.post("/welcome?signup=wls_other&key=k-1&role=sell", "field=all&games=pokemon", None).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().ends_with("&saved=0"));
    let (_, _, page) = site.get("/welcome?signup=wls_other&key=k-1&role=sell&saved=0", None).await;
    assert!(page.contains("That didn&#39;t save."), "{page}");
    let (status, _, _) = site.post("/welcome?signup=nope", "field=all", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_unsubscribe_page_stops_emails_only_when_its_button_is_pressed() {
    let site = Site::new(true, "https://chasesets.com").await;
    let taken = || std::mem::take(&mut *CHOICES.lock().unwrap());
    let (ask, off, on) = ("Stop waitlist emails?</h1>", "Waitlist emails are off</h1>", "Waitlist emails are on</h1>");
    let stop = r#"<form method="post" action="/unsubscribe?key=k-1">"#;
    let resume = r#"<form method="post" action="/unsubscribe?key=k-1&amp;again=1">"#;

    // Opening the link, as a mail scanner does, asks and changes nothing.
    let (status, headers, page) = site.get("/unsubscribe?key=k-1", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("<title>Waitlist emails | Chase Sets</title>"), "{page}");
    assert!(page.contains(r#"<meta name="robots" content="noindex, nofollow""#), "{page}");
    assert!(page.contains(r#"<meta name="referrer" content="strict-origin""#), "{page}");
    assert!(page.contains(ask) && page.contains(stop) && !page.contains(resume), "{page}");
    // Nor does the address of the button that asks again, which choosing a theme comes back to.
    let (status, _, page) = site.get("/unsubscribe?key=k-1&again=1", None).await;
    assert!(status == StatusCode::OK && page.contains(ask) && page.contains(stop), "{page}");
    assert_eq!(taken(), []);

    // The button stops them, as often as it is pressed, and the page offers them again.
    let visitor = Some(("203.0.113.9", "203.0.113.9"));
    for _ in 0..2 {
        let (status, _, page) = site.post("/unsubscribe?key=k-1", "", visitor).await;
        assert_eq!(status, StatusCode::OK, "{page}");
        assert!(page.contains(off) && page.contains(resume) && !page.contains(stop), "{page}");
    }
    let sent = (json!({ "key": "k-1", "wanted": false }), Some("203.0.113.9".to_owned()));
    assert_eq!(taken(), [sent.clone(), sent]);
    let (status, _, page) = site.post("/unsubscribe?key=k-1&again=1", "", visitor).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert!(page.contains(on) && page.contains(stop) && !page.contains(resume), "{page}");
    assert_eq!(taken()[0].0, json!({ "key": "k-1", "wanted": true }));

    // A mail program presses it from nowhere, with a form of its own in either of two kinds.
    for (kind, body) in [
        ("application/x-www-form-urlencoded", "List-Unsubscribe=One-Click"),
        (
            "multipart/form-data; boundary=b",
            "--b\r\nContent-Disposition: form-data; name=\"List-Unsubscribe\"\r\n\r\nOne-Click\r\n--b--\r\n",
        ),
    ] {
        let req = Request::post("/unsubscribe?key=k-1").header(header::HOST, "localhost:7797");
        let req = req.header(header::CONTENT_TYPE, kind).body(Body::from(body)).unwrap();
        let res = site.router.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{kind}");
        assert_eq!(taken()[0].0, json!({ "key": "k-1", "wanted": false }), "{kind}");
    }

    // What failed can be tried again.
    for (key, wanted) in [("down", StatusCode::BAD_GATEWAY), ("limited", StatusCode::TOO_MANY_REQUESTS)] {
        for (more, button) in [("", "Stop waitlist emails</button>"), ("&again=1", "Send them again</button>")] {
            let (status, _, page) = site.post(&format!("/unsubscribe?key={key}{more}"), "", None).await;
            assert_eq!(status, wanted, "{page}");
            assert!(page.contains(r#"role="alert""#) && page.contains(button), "{page}");
            assert!(!page.contains(off) && !page.contains(on), "{page}");
        }
    }
    taken();

    // A link nobody has, one that was cut off and one without a key are all answered alike, with no button.
    let main = |page: &str| {
        let (from, to) = (page.find("<main").unwrap(), page.find("</main>").unwrap());
        page[from..to].to_owned()
    };
    let (status, _, refused) = site.post("/unsubscribe?key=nobody", "", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    let refused = main(&refused);
    assert!(refused.contains("This link doesn&#39;t work</h1>"), "{refused}");
    assert!(refused.contains("Use the unsubscribe link in your latest email from us."), "{refused}");
    assert!(refused.contains(r#"href="/contact""#) && !refused.contains("<form"), "{refused}");
    for path in ["/unsubscribe?key=nobody&again=1", "/unsubscribe?key=k-1%20cut"] {
        let (status, _, page) = site.post(path, "", None).await;
        assert_eq!((status, main(&page)), (StatusCode::NOT_FOUND, refused.clone()), "{path}");
    }
    assert_eq!(taken().len(), 3);
    for path in ["/unsubscribe", "/unsubscribe?key=", "/unsubscribe?key=%20"] {
        for (status, _, page) in [site.get(path, None).await, site.post(path, "", None).await] {
            assert_eq!((status, main(&page)), (StatusCode::NOT_FOUND, refused.clone()), "{path}");
        }
    }
    assert_eq!(taken(), []);
    // Opening one says nothing of it, as no key is looked up.
    let (status, _, page) = site.get("/unsubscribe?key=nobody", None).await;
    assert!(status == StatusCode::OK && page.contains(ask), "{page}");
}

#[tokio::test]
async fn the_help_hub_lists_each_audiences_categories_with_a_private_theme() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/help", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("<title>Help Center | Chase Sets</title>"), "{page}");
    assert!(page.contains(r#"<link rel="canonical" href="https://chasesets.com/help""#), "{page}");
    assert!(page.contains(r#"<meta property="og:url" content="https://chasesets.com/help""#), "{page}");
    assert!(page.contains(">How can we help?</h1>"), "{page}");
    assert!(page.contains(">For buyers</h2>") && page.contains(">For sellers</h2>"), "{page}");
    assert!(!page.contains(">For developers</h2>"), "no developer article yet: {page}");
    assert!(page.contains(r#"href="/help/selling""#) && page.contains("Browse Selling"), "{page}");
    // No value is cited on the hub, so the values are not read.
    assert!(site.calls.lock().unwrap().iter().all(|(path, _)| !path.ends_with("/policy-values")));
}

#[tokio::test]
async fn a_help_category_lists_its_articles_and_an_unknown_one_is_not_found() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, _, page) = site.get("/help/selling", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert!(page.contains("<title>Selling | Chase Sets Help</title>"), "{page}");
    assert!(page.contains(r#"<li aria-current="page">Selling</li>"#), "{page}");
    assert!(page.contains(">Getting paid</h2>") && page.contains(r#"href="/help/selling/getting-paid""#), "{page}");
    assert!(!page.contains(">Order protection</h2>"), "a buying article: {page}");
    for path in ["/help/nope", "/help/developers", "/help/buying/getting-paid", "/help/selling/nope"] {
        let (status, _, _) = site.get(path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn an_article_cites_the_live_values_and_marks_one_it_cannot_show_so_only_the_browser_keeps_it() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/help/selling/getting-paid", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert!(page.contains("<title>Getting paid | Chase Sets Help</title>"), "{page}");
    assert!(page.contains("a standard window of 3 days after delivery and an extended window of 14 days"), "{page}");
    // The threshold is missing from the answer: marked, and no shared cache keeps the page.
    assert!(
        page.contains(
            r#"data-policy-value-state="unavailable" data-policy-value-key="settlement.clearance.high-value-threshold""#
        ),
        "{page}"
    );
    assert!(page.contains("Temporarily unavailable"), "{page}");
    assert!(
        page.contains(
            r#"data-policy-values-state="degraded" data-policy-value-keys="settlement.clearance.high-value-threshold""#
        ),
        "{page}"
    );
    assert_eq!(cache(&headers), "private, no-cache");
    // The trail, the contents beside the body, and the related articles.
    assert!(page.contains(r#"<li><a href="/help/selling">Selling</a></li>"#), "{page}");
    assert!(page.contains(">On this page</h2>") && page.contains(r##"href="#the-clearance-window""##), "{page}");
    assert!(page.contains(">Related articles</h2>"), "{page}");
    // Links to this app's pages stay here.
    assert!(page.contains(r#"href="/help/selling/shipping-requirements""#) && page.contains(r#"href="/sales-fees""#), "{page}");
    // No change is on the way for its values.
    assert!(!page.contains("Changing on"), "{page}");
}

#[tokio::test]
async fn the_fees_page_shows_the_schedule_and_its_coming_change_with_a_private_theme() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/sales-fees", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("<title>Marketplace sales, payout, and checkout fees | Chase Sets</title>"), "{page}");
    assert!(page.contains("we round the fee up to the next cent"), "{page}");
    assert!(page.contains("the same standard schedule: 8% of the item price plus $0.30, capped at $50.00 per item."), "{page}");
    assert!(page.contains("Changing on November 15, 2026"), "{page}");
    assert!(!page.contains("data-policy-value-state"), "{page}");
    // Not under /help: no trail, and public-web shows no related articles here.
    assert!(!page.contains(r#"aria-current="page""#) && !page.contains(">Related articles</h2>"), "{page}");
    assert!(!page.contains(r#"property="og:url""#), "{page}");

    let (status, _, page) = site.get("/press", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert!(page.contains("<title>Creator and press fact sheet | Chase Sets</title>"), "{page}");
    assert!(page.contains(r#"<meta property="og:url" content="https://chasesets.com/press""#), "{page}");
    assert!(page.contains(r#"href="/founders""#), "{page}");
}

#[tokio::test]
async fn an_articles_account_links_go_to_marketplace_and_its_public_links_stay_here() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (_, _, page) = site.get("/help/selling/inventory-csv-import", None).await;
    assert!(page.contains(r#"href="https://marketplace.chasesets.com/account/inventory/imports""#), "{page}");
    assert!(page.contains(r#"href="https://marketplace.chasesets.com/account/listings""#), "{page}");
    assert!(page.contains(r#"href="/help/selling/seller-migration-tcgplayer-ebay""#), "{page}");
    let (_, _, page) = site.get("/help/selling/prohibited-and-restricted-items", None).await;
    assert!(page.contains(r#"href="/contact""#), "{page}");
}

#[tokio::test]
async fn public_webs_old_help_addresses_move_for_good() {
    let site = Site::new(true, "https://chasesets.com").await;
    for (from, to) in [
        ("/faq", "/help/getting-started/frequently-asked-questions"),
        ("/order-protection", "/help/buying/order-protection"),
        ("/refunds-and-returns", "/help/buying/refunds-and-returns"),
        ("/buyer-protection", "/order-protection"),
        ("/seller-fees", "/sales-fees"),
    ] {
        let (status, headers, _) = site.get(from, None).await;
        assert_eq!(status, StatusCode::MOVED_PERMANENTLY, "{from}");
        assert_eq!(headers[header::LOCATION], to, "{from}");
    }
    // The footer's help links are this app's.
    let (_, _, home) = site.get("/", None).await;
    // The help center's stylesheet is linked from its three addresses only.
    let sheet = |page: &str| page.split('"').find(|part| part.contains("sections/") && part.ends_with(".css")).map(str::to_owned);
    assert_eq!(sheet(&home), None, "{home}");
    let (_, _, hub) = site.get("/help", None).await;
    let shared = sheet(&hub).expect("the hub links the help sheet");
    for path in ["/sales-fees", "/press", "/help/selling/getting-paid"] {
        let (_, _, page) = site.get(path, None).await;
        assert_eq!(sheet(&page).as_deref(), Some(shared.as_str()), "{path}");
    }
    for href in ["/help", "/sales-fees", "/press", "/order-protection", "/refunds-and-returns"] {
        assert!(home.contains(&format!(r#"href="{href}""#)), "{href}: {home}");
    }
}

#[tokio::test]
async fn a_compare_page_sets_the_live_schedule_beside_the_competitors_and_works_out_a_sale() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/compare/tcgplayer", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("<title>TCGplayer Seller Fees vs Chase Sets | 2026 Comparison</title>"), "{page}");
    assert!(page.contains(r#"<meta property="og:url" content="https://chasesets.com/compare/tcgplayer""#), "{page}");
    assert!(page.contains(r#"<link rel="canonical" href="https://chasesets.com/compare/tcgplayer""#), "{page}");
    assert!(
        page.contains(r#""@type":"FAQPage""#) && page.contains("How much does TCGplayer charge to sell trading cards?"),
        "{page}"
    );
    assert!(page.contains(">Chase Sets vs TCGplayer for selling trading cards</h1>"), "{page}");
    // The table: the live schedule, and TCGplayer's dated facts.
    assert!(page.contains("8% of the item price plus $0.30, never more than $50.00 per item"), "{page}");
    assert!(page.contains("10.75% marketplace commission, capped at $75.00 per item, for standard marketplace sellers, per TCGplayer&#39;s published fee schedule as of July 12, 2026."), "{page}");
    assert!(page.contains("Sellers pay 2.5% + $0.30 payment processing per order"), "{page}");
    assert!(page.contains(">Where TCGplayer is ahead today</h2>"), "{page}");
    // The calculator at $50.00 and one card: $4.30 and $0.50 for Order Protection here, TCGplayer
    // $5.37 and $1.55, eBay $6.62 and $0.40.
    assert!(page.contains(r#"id="fee-calculator""#) && page.contains(r#"value="50.00""#), "{page}");
    for kept in ["$45.20", "$43.08", "$42.98", "$4.30", "$5.37", "$1.55", "$6.62", "$0.40"] {
        assert!(page.contains(kept), "{kept}: {page}");
    }
    // Order Protection is its own line, and what is kept is before shipping.
    assert!(
        page.contains(r#"<th scope="row">Order Protection</th>"#)
            && page.contains(r#"<th scope="row">You keep before shipping</th>"#),
        "{page}"
    );
    assert!(!page.contains("$45.70"), "the sales fee alone is not what a seller keeps: {page}");
    assert_eq!(page.matches("No separate fee").count(), 2, "{page}");
    assert!(
        page.contains("You put up to 5% of the item price toward Order Protection and shipping.")
            && page.contains("so these amounts are before shipping."),
        "{page}"
    );
    assert!(!page.contains("fee-calculator-cap-note"), "under the cap: {page}");
    assert!(
        page.contains(r#"data-value="https://chasesets.com/compare/tcgplayer?price=50.00&amp;cards=1&amp;utm_source=fee-calculator&amp;utm_medium=share&amp;utm_campaign=what-you-keep#fee-calculator""#),
        "{page}"
    );
    assert!(page.contains(r#"action="/compare/tcgplayer#fee-calculator" data-patch"#), "{page}");
    assert!(page.contains(r#"href="/compare/ebay""#) && page.contains("Compare Chase Sets vs eBay"), "{page}");
    assert!(page.contains(r#"href="/sales-fees""#), "{page}");
    assert!(page.contains(r#"href="/#waitlist-form" data-cta="#), "the call to action goes to the hero's form: {page}");
    // eBay's page, and a competitor that is not one.
    let (status, _, page) = site.get("/compare/ebay", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        page.contains("13.25% trading-cards final value fee on the portion of a sale up to $7,500.00, plus 2.35% above it."),
        "{page}"
    );
    let (status, _, _) = site.get("/compare/nope", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_share_link_opens_its_comparison_and_the_calculator_answers_a_script_with_its_section() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/compare/ebay?price=1000&cards=2&utm_source=fee-calculator", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains(r#"value="1000""#) && page.contains(r#"value="2""#), "{page}");
    assert!(page.contains("2 cards at $1,000.00 each — $2,000.00 total."), "{page}");
    // 8% of $1,000 + $0.30 is $80.30, over the $50 cap.
    assert!(
        page.contains(
            "The per-item cap kicked in: 8% would be $80.30 per card, but Chase Sets never charges more than $50.00 per item."
        ),
        "{page}"
    );
    // A field that is not a price says so, with no results.
    let (_, _, page) = site.get("/compare/ebay?price=abc&cards=1", None).await;
    assert!(page.contains(r#"aria-invalid="true""#) && page.contains("Enter a price from $0.01 to $9,999.99."), "{page}");
    assert!(!page.contains("You keep"), "{page}");
    // With a script: the section alone.
    let req = Request::get("/compare/tcgplayer?price=10.01&cards=1")
        .header(header::HOST, "localhost:7797")
        .header("corten", "action")
        .body(Body::empty())
        .unwrap();
    let res = site.router.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = String::from_utf8(res.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
    assert!(body.starts_with(r#"<section class=""#) && body.contains(r#"id="fee-calculator""#), "{body}");
    assert!(!body.contains("<html") && !body.contains("<h1"), "{body}");
    // $10.01: here $0.81 + $0.30 rounded up; TCGplayer $1.07 and $0.55 rounded down.
    assert!(body.contains("$1.11") && body.contains("$1.07") && body.contains("$0.55"), "{body}");
    // Order Protection rounds up to $0.11, which leaves $8.79.
    assert!(body.contains("$0.11") && body.contains("$8.79"), "{body}");
    // The schedule was read once for all three pages.
    let reads = site.calls.lock().unwrap().iter().filter(|(path, _)| path.ends_with("/policy-values")).count();
    assert_eq!(reads, 1);
}

#[tokio::test]
async fn contact_says_where_to_write_and_the_shell_links_here() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, page) = site.get("/contact", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert!(page.contains("<title>Contact | Chase Sets</title>"), "{page}");
    assert!(page.contains(r#"<link rel="canonical" href="https://chasesets.com/contact""#), "{page}");
    assert!(page.contains(">Contact Chase Sets</h1>") && page.contains("Email support@chasesets.com"), "{page}");
    assert!(page.contains(">Current status</h2>"), "{page}");
    // The home page links here and to the compare page and the FAQ article, not to public-web.
    let (_, _, home) = site.get("/", None).await;
    for href in ["/contact", "/compare/tcgplayer", "/help/getting-started/frequently-asked-questions"] {
        assert!(home.contains(&format!(r#"href="{href}""#)), "{href}: {home}");
    }
    assert!(!home.contains("localhost:7754/compare"), "{home}");
    // The promo bar's link to the moved order-protection address is this app's too.
    assert!(home.contains(r#"href="/order-protection">Order protection"#), "{home}");
    let (_, _, sitemap) = site.get("/sitemap.xml", None).await;
    for loc in ["/contact", "/compare/tcgplayer", "/compare/ebay"] {
        assert!(sitemap.contains(&format!("<loc>https://chasesets.com{loc}</loc>")), "{loc}: {sitemap}");
    }
}

#[tokio::test]
async fn the_developer_portal_is_not_found_until_it_is_ready() {
    let site = Site::new(true, "https://chasesets.com").await;
    for path in ["/developers", "/developers/developer-quickstart", "/developers/manifest.json", "/llms.txt"] {
        let (status, _, _) = site.get(path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn the_open_developer_portal_lists_its_guides_out_of_search() {
    let site = Site::with(true, "https://chasesets.com", true).await;
    let (status, headers, page) = site.get("/developers", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(cache(&headers), "private, no-cache");
    assert_eq!(headers["x-robots-tag"], "noindex, nofollow");
    assert!(page.contains("<title>Developer Portal | Chase Sets</title>"), "{page}");
    assert!(page.contains(r#"<meta name="robots" content="noindex,nofollow""#), "{page}");
    assert!(page.contains(">Build with Chase Sets</h1>"), "{page}");
    assert!(page.contains(r#"href="/developers/developer-quickstart""#) && page.contains("Read guide"), "{page}");
    assert!(page.contains(r#"href="/agent-terms""#) && page.contains(r#"href="/developers/manifest.json""#), "{page}");
    assert!(page.contains(r#"href="/llms.txt""#), "{page}");

    // A guide, with its trail and contents; one that is not one is not found.
    let (status, headers, page) = site.get("/developers/developer-quickstart", None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(headers["x-robots-tag"], "noindex, nofollow");
    assert!(page.contains("<title>Developer quickstart | Chase Sets Developers</title>"), "{page}");
    assert!(page.contains(r#"<li><a href="/developers">Developers</a></li>"#), "{page}");
    assert!(page.contains(">On this page</h2>"), "{page}");
    assert!(!page.contains("Generated MCP tool descriptors"), "{page}");
    let (status, _, _) = site.get("/developers/nope", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // The tool catalog's guide lists every tool, available first.
    let (_, _, page) = site.get("/developers/mcp-tool-catalog", None).await;
    assert!(page.contains(">Generated MCP tool descriptors</h2>"), "{page}");
    assert!(page.contains("<code>checkout.add-cart-line</code>") && page.contains("<code>auth.resolve-actor</code>"), "{page}");
    assert!(page.find(">Available tools</h3>") < page.find(">Planned tools</h3>"), "{page}");
    assert!(page.contains("Input schema"), "{page}");
}

#[tokio::test]
async fn the_developer_manifest_and_llms_txt_describe_the_portal_for_agents() {
    let site = Site::with(true, "https://chasesets.com", true).await;
    let (status, headers, body) = site.get("/developers/manifest.json", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CONTENT_TYPE], "application/json");
    assert_eq!(headers["x-robots-tag"], "noindex, nofollow");
    let manifest: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(manifest["schemaVersion"], 1);
    assert_eq!(manifest["indexing"], "disabled");
    assert_eq!(manifest["portalUrl"], "https://chasesets.com/developers");
    assert_eq!(
        manifest["policies"],
        json!([{ "policyKey": "agent-connector-terms", "title": "Agent Connector Terms", "url": "https://chasesets.com/agent-terms" }])
    );
    assert_eq!(manifest["articles"][1]["url"], "https://chasesets.com/developers/developer-quickstart");
    assert_eq!(manifest["mcp"]["endpoint"], "https://chasesets.com/mcp");
    assert!(manifest["mcp"]["tools"].as_array().unwrap().len() > 60);
    assert_eq!(manifest["mcp"]["tools"][0]["availability"], "available");

    let (status, headers, text) = site.get("/llms.txt", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CONTENT_TYPE], "text/plain; charset=utf-8");
    assert_eq!(headers["x-robots-tag"], "noindex, nofollow");
    assert!(text.starts_with("# Chase Sets Developer Portal\n\n> Gated, non-indexed documentation"), "{text}");
    assert!(text.contains("- [Agent Connector Terms](https://chasesets.com/agent-terms)\n- [Machine-readable developer manifest](https://chasesets.com/developers/manifest.json)"), "{text}");
    assert!(text.contains("Supported protocol versions: 2025-06-18, 2025-11-25, 2026-07-28"), "{text}");
}

/// The manifest is about 160 KB: a `Public<Json<..>>` with its robots header, which Corten
/// compresses (todd-skelton/corten#287; before it, the pilot's own answer type).
#[tokio::test]
async fn the_developer_manifest_is_compressed_with_its_robots_header() {
    let site = Site::with(true, "https://chasesets.com", true).await;
    let req = Request::get("/developers/manifest.json").header(header::ACCEPT_ENCODING, "br").body(Body::empty()).unwrap();
    let res = site.router.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_ENCODING], "br");
    assert_eq!(res.headers()["x-robots-tag"], "noindex, nofollow");
    let sent = res.into_body().collect().await.unwrap().to_bytes().len();
    assert!(sent < 40_000, "{sent} bytes");
}

/// The site's own files: the manifest, the favicon at both addresses and Chrome's probe, each with
/// its caching, and every page links the first two.
#[tokio::test]
async fn the_site_files_are_public_webs_manifest_favicon_and_devtools_probe() {
    let site = Site::new(true, "https://chasesets.com").await;
    let (status, headers, body) = site.get("/manifest.webmanifest", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CONTENT_TYPE], "application/manifest+json; charset=utf-8");
    assert_eq!(headers[header::CACHE_CONTROL], "public, max-age=3600");
    let manifest: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(manifest["name"], "Chase Sets");
    assert_eq!(manifest["start_url"], "/");
    assert_eq!(manifest["display"], "standalone");
    assert_eq!(manifest["theme_color"], "#4845c6");
    assert_eq!(manifest["background_color"], "#f7f5f1");
    assert_eq!(manifest["icons"], json!([]));
    assert!(manifest["description"].as_str().unwrap().starts_with("Request early access"), "{manifest}");

    for path in ["/favicon.svg", "/favicon.ico"] {
        let (status, headers, body) = site.get(path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert_eq!(headers[header::CONTENT_TYPE], "image/svg+xml; charset=utf-8", "{path}");
        assert_eq!(headers[header::CACHE_CONTROL], "public, max-age=86400", "{path}");
        assert_eq!(headers["x-content-type-options"], "nosniff", "{path}");
        assert!(body.starts_with("<?xml") && body.contains("<svg"), "{path}: {body}");
    }

    let (status, headers, body) = site.get("/.well-known/appspecific/com.chrome.devtools.json", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
    assert!(body.is_empty());

    // public-web's health routes are Corten's here.
    for path in ["/health/live", "/health/ready"] {
        let (status, _, body) = site.get(path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
    }

    for path in ["/", "/terms"] {
        let (_, _, page) = site.get(path, None).await;
        assert!(page.contains(r#"<link rel="manifest" href="/manifest.webmanifest">"#), "{path}: {page}");
        assert!(page.contains(r#"<link rel="icon" href="/favicon.svg" type="image/svg+xml">"#), "{path}: {page}");
        assert!(page.contains(r#"<link rel="alternate icon" href="/favicon.ico" sizes="any">"#), "{path}: {page}");
    }
}

/// The page before the layout's toaster (`</main>` on), or all of an answer that has no `<main>`
/// (a patch): where a page's own `role="status"` is looked for.
fn main_of(html: &str) -> &str {
    html.split_once("</main>").map_or(html, |(main, _)| main)
}
