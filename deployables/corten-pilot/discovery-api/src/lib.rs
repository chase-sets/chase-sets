//! Standalone HTTP composition. The embedding process owns credentials,
//! telemetry, and traffic selection; no existing app mounts this router.

use chase_sets_discovery_item_page::ItemPageRead;
use chase_sets_discovery_item_page_http::mount_item_page;
use chase_sets_discovery_suggestions::{NativeReadError, NativeSuggestionReader, Suggestions};
use corten::http::{StatusCode, Uri};
use corten::i18n::Messages;
use corten::prelude::get;
use corten::{App, Json, JsonResponse, Route, Routes, ToJson};
use std::sync::Arc;
use std::time::Duration;

corten::i18n::messages! {
    struct ItemPageMsg { "en" => "locales/item_page.en.json" }
}

pub fn with_item_page(app: App, reader: impl ItemPageRead + Send + 'static) -> App {
    let collator = icu_collator::Collator::try_new(
        icu_locale_core::locale!("en-US").into(),
        icu_collator::options::CollatorOptions::default(),
    )
    .expect("compiled en-US collation");
    mount_item_page(
        app,
        reader,
        move |a, b| collator.compare(a, b),
        |key| {
            assert_eq!(key, "discovery.features.itemDetail.api.route.item.not.found");
            ItemPageMsg::for_locale("en").not_found().to_owned()
        },
    )
}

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
    let reader = Arc::new(reader);
    let ready = reader.clone();
    let on_stale = Arc::new(on_stale);
    suggestion_app(move |uri| {
        let (reader, on_stale) = (reader.clone(), on_stale.clone());
        let at_ms = now_ms();
        async move { reader.read(&uri, at_ms?, |age| on_stale(age)).await }
    })
    .ready(move || {
        let reader = ready.clone();
        async move { reader.ready().await }
    })
}

fn suggestion_app<F, Fut>(read: F) -> App
where
    F: Fn(Uri) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Result<Suggestions, NativeReadError>> + Send + 'static,
{
    App::new(Routes::new()).api::<Suggest>(|api| {
        api.route::<Suggest>(get(move |uri: Uri| {
            let result = read(uri);
            async move { respond(result.await) }
        }))
    })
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
