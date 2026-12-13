//! Unmounted Discovery category read routes. The embedding host owns actor
//! resolution, read-after-write freshness, and each reader's authority.

use chase_sets_discovery_category_list::{
    CategoryListQuery, CategoryListResponse, CategoryListRow, category_list_query,
    category_list_response,
};
use corten::http::{StatusCode, Uri};
use corten::prelude::get;
use corten::{Api, App, Json, JsonResponse, Route, Routes, ToJson};
use std::sync::Arc;

mod detail;
mod request;

pub use detail::{CategoryDetailReadFailed, CategoryDetailReader};

#[derive(Route)]
#[route("/api/marketplace/categories")]
struct CategoryList;

pub const CATEGORY_LIST_PATH: &str = CategoryList::PATH;

pub struct CategoryListReadFailed;

/// Receives the bounded context's fixed read plan, never the HTTP request.
pub trait CategoryListReader: Send + Sync + 'static {
    fn read(
        &self,
        query: CategoryListQuery<'_>,
    ) -> impl Future<Output = Result<Vec<CategoryListRow>, CategoryListReadFailed>> + Send;
}

#[derive(ToJson)]
#[serde(transparent)]
struct ListDocument(CategoryListResponse);

#[derive(ToJson)]
struct ErrorDocument {
    error: ErrorDetail,
}

#[derive(ToJson)]
struct ErrorDetail {
    code: &'static str,
    message: &'static str,
}

#[cfg(test)]
fn category_list_app<R: CategoryListReader>(reader: impl Fn() -> R + Send + Sync + 'static) -> App {
    App::new(Routes::new()).api::<CategoryList>(|api| mount_list(api, reader))
}

/// Register both reads only when the host supplies both reader capabilities.
pub fn category_read_app<L: CategoryListReader, D: CategoryDetailReader>(
    list: impl Fn() -> L + Send + Sync + 'static,
    detail: impl Fn() -> D + Send + Sync + 'static,
) -> App {
    App::new(Routes::new())
        .api::<CategoryList>(|api| detail::mount_detail(mount_list(api, list), detail))
}

fn read_error() -> JsonResponse {
    Json(ErrorDocument {
        error: ErrorDetail {
            code: "internal_error",
            message: "Internal server error.",
        },
    })
    .with_status(StatusCode::INTERNAL_SERVER_ERROR)
}

fn mount_list<R: CategoryListReader>(
    api: Api<CategoryList>,
    reader: impl Fn() -> R + Send + Sync + 'static,
) -> Api<CategoryList> {
    let reader = Arc::new(reader);
    api.route::<CategoryList>(get(move |uri: Uri| {
        let reader = Arc::clone(&reader);
        async move {
            let raw = uri.query().unwrap_or_default();
            let status = request::parameter(raw, "status");
            let parent = request::parameter(raw, "parentCategoryId");
            let query = category_list_query(status.as_deref(), parent.as_deref());
            match reader().read(query).await {
                Ok(rows) => Json(ListDocument(category_list_response(rows))).into(),
                Err(CategoryListReadFailed) => read_error(),
            }
        }
    }))
}

#[cfg(test)]
mod tests;
