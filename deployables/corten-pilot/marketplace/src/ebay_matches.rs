//! Existing offers on a connected seller's eBay account. Channels supplies the choices and checks them again on submit.
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::api::segment;
use serde::Deserialize;

use crate::{
    api::Method,
    app::{Shared, read_failed, sign_in, url},
    auth::{ChannelsManager, Viewer},
    text::ChannelsMsg,
    views::{EbayMatchesPage, Layout},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Matches {
    pub found: usize,
    pub needs_access: bool,
    pub linked: usize,
    pub exact: usize,
    pub needs_review: usize,
    pub untouched: usize,
    pub rows: Vec<Listing>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub title: Option<String>,
    pub price_usd: Option<String>,
    pub quantity: Option<i64>,
    pub certificate: Option<String>,
    pub status: String,
    pub choices: Vec<Choice>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub key: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub price_usd: Option<String>,
    pub quantity: i64,
}

#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct Choices {
    pub choices: Vec<String>,
}

pub(crate) async fn page(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ebay::EbayMatches<'_>>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, &route.id, None).await
}

pub(crate) async fn link(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ebay::EbayMatches<'_>>,
    Form(form): Form<Choices>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, &route.id, Some(form)).await
}

async fn render(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, id: &str, form: Option<Choices>) -> HtmlResult {
    let t: ChannelsMsg = req.t();
    let caller = config.platform.caller(headers, config.proto, None);
    let path = format!("/api/channels/ebay/connections/{}/listing-matches", segment(id));
    let answer = if let Some(form) = form {
        let choices: Vec<_> = form.choices.into_iter().filter(|value| !value.is_empty()).collect();
        let request = caller.request(Method::POST, &path, "channels").json(&serde_json::json!({ "choices": choices }));
        caller.write::<Matches>(request).await.map(|(screen, _)| screen)
    } else {
        caller.read::<Matches>(&path, "channels").await
    };
    let (screen, status) = match answer {
        Ok(screen) => (Some(screen), StatusCode::OK),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => return read_failed(req, Some(viewer), error, None),
        Err(_) => (None, StatusCode::CONFLICT),
    };
    if let Some(action) = req.action() {
        return action.patch_with_status(status, html! { <EbayMatchesPage t={t} id={id} screen={screen.as_ref()} /> });
    }
    req.page_with_status(
        status,
        html! {
            <Layout
                req={req}
                viewer={Some(viewer)}
                title={t.ebay_matches_title()}
                head={html! { <meta name="robots" content="noindex"> }}
            >
                <EbayMatchesPage t={t} id={id} screen={screen.as_ref()} />
            </Layout>
        },
    )
}
