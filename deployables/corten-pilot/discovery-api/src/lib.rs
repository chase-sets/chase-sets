//! Standalone HTTP composition. The embedding process owns credentials,
//! telemetry, and traffic selection; no existing app mounts this router.

use chase_sets_discovery_item_page::ItemPageRead;
use chase_sets_discovery_item_page_http::{item_page_routes, mount_item_page};
use chase_sets_discovery_similar_items::SimilarRead;
use chase_sets_discovery_similar_items_http::mount_similar_items;
use chase_sets_discovery_suggestions::{NativeReadError, NativeSuggestionReader, Suggestions};
use corten::http::{StatusCode, Uri};
use corten::i18n::Messages;
use corten::prelude::get;
use corten::{Api, App, Json, JsonResponse, Prefix, Route, Routes, ToJson};
use std::sync::Arc;
use std::time::Duration;

corten::i18n::messages! {
    struct ItemPageMsg { "en" => "locales/item_page.en.json" }
}

fn en_us_collation() -> impl Fn(&str, &str) -> std::cmp::Ordering + Send + Sync {
    let collator = icu_collator::Collator::try_new(
        icu_locale_core::locale!("en-US").into(),
        icu_collator::options::CollatorOptions::default(),
    )
    .expect("compiled en-US collation");
    move |a, b| collator.compare(a, b)
}

fn item_page_message(key: &'static str) -> String {
    assert_eq!(key, "discovery.features.itemDetail.api.route.item.not.found");
    ItemPageMsg::for_locale("en").not_found().to_owned()
}

pub fn with_item_page(app: App, reader: impl ItemPageRead + Send + 'static) -> App {
    mount_item_page(app, reader, en_us_collation(), item_page_message)
}

fn with_similar_items<P: Prefix>(api: Api<P>, reader: impl SimilarRead + Send + 'static, semantic: bool) -> Api<P> {
    mount_similar_items(api, reader, en_us_collation(), semantic)
}

#[derive(Route)]
#[route("/api/marketplace")]
struct Marketplace;

#[derive(Route)]
#[route("/api/marketplace/items/suggest")]
struct Suggest;

pub const SUGGEST_PATH: &str = Suggest::PATH;

#[derive(ToJson)]
#[serde(transparent)]
struct SuggestionDocument(Suggestions);

#[derive(ToJson)]
struct ErrorDocument {
    error: ErrorDetail,
}

#[derive(ToJson)]
struct ErrorDetail {
    code: &'static str,
    message: &'static str,
}

/// The caller provides a verified login, not a DSN or a general SQL
/// executor. Readiness checks both serving views; requests share one cache.
pub fn native_app(
    reader: NativeSuggestionReader,
    now_ms: impl Fn() -> Result<i64, NativeReadError> + Clone + Send + Sync + 'static,
    on_stale: impl Fn(Duration) + Send + Sync + 'static,
) -> App {
    native_app_with_readers(
        reader,
        now_ms,
        on_stale,
        None::<chase_sets_discovery_item_page::postgres::NativeItemPageReader>,
        None::<(chase_sets_discovery_similar_items::postgres::NativeSimilarReader, bool)>,
    )
}

pub fn native_app_with_readers(
    reader: NativeSuggestionReader,
    now_ms: impl Fn() -> Result<i64, NativeReadError> + Clone + Send + Sync + 'static,
    on_stale: impl Fn(Duration) + Send + Sync + 'static,
    page: Option<impl ItemPageRead + Send + 'static>,
    similar: Option<(impl SimilarRead + Send + 'static, bool)>,
) -> App {
    let reader = Arc::new(reader);
    let ready = reader.clone();
    let on_stale = Arc::new(on_stale);
    compose(
        move |uri: Uri| {
            let (reader, on_stale) = (reader.clone(), on_stale.clone());
            let at_ms = now_ms();
            async move { reader.read(&uri, at_ms?, |age| on_stale(age)).await }
        },
        page,
        similar,
    )
    .ready(move || {
        let reader = ready.clone();
        async move { reader.ready().await }
    })
}

fn compose<F, Fut>(
    read: F,
    page: Option<impl ItemPageRead + Send + 'static>,
    similar: Option<(impl SimilarRead + Send + 'static, bool)>,
) -> App
where
    F: Fn(Uri) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Result<Suggestions, NativeReadError>> + Send + 'static,
{
    if let Some((reader, semantic)) = similar {
        // One API owns all three routes, including /items/suggest/similar.
        return App::new(Routes::new()).api::<Marketplace>(|api| {
            let api = suggestion_routes(api, read);
            let api = match page {
                Some(page) => item_page_routes(api, page, en_us_collation(), item_page_message),
                None => api,
            };
            with_similar_items(api, reader, semantic)
        });
    }
    let app = suggestion_app(read);
    match page {
        Some(page) => with_item_page(app, page),
        None => app,
    }
}

fn suggestion_app<F, Fut>(read: F) -> App
where
    F: Fn(Uri) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Result<Suggestions, NativeReadError>> + Send + 'static,
{
    App::new(Routes::new()).api::<Suggest>(|api| suggestion_routes(api, read))
}

fn suggestion_routes<P: Prefix, F, Fut>(api: Api<P>, read: F) -> Api<P>
where
    F: Fn(Uri) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Result<Suggestions, NativeReadError>> + Send + 'static,
{
    api.route::<Suggest>(get(move |uri: Uri| {
        let result = read(uri);
        async move { respond(result.await) }
    }))
}

fn respond(result: Result<Suggestions, NativeReadError>) -> JsonResponse {
    match result {
        Ok(suggestions) => Json(SuggestionDocument(suggestions)).into(),
        Err(error) => {
            tracing::error!(?error, "Discovery suggestions read failed");
            Json(ErrorDocument { error: ErrorDetail { code: "internal_error", message: "Internal server error." } })
                .with_status(StatusCode::INTERNAL_SERVER_ERROR)
        }
    }
}

#[cfg(test)]
mod tests;
