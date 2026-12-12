use super::{CategoryList, read_error};
use chase_sets_discovery_category_list::{CategoryListRow, detail::category_detail_response};
use corten::http::{StatusCode, Uri};
use corten::prelude::get;
use corten::{Api, Json, Route, ToJson};
use std::sync::Arc;

#[derive(Route)]
#[route("/api/marketplace/categories/{slug}")]
struct CategoryDetail {
    slug: String,
}

/// Resolves one winning row before visibility filtering. The host owns
/// projection freshness, the reader implementation and its authority.
pub trait CategoryDetailReader: Send + Sync + 'static {
    fn read(
        &self,
        slug: &str,
    ) -> impl Future<Output = Result<Option<CategoryListRow>, CategoryDetailReadFailed>> + Send;
}

pub struct CategoryDetailReadFailed;

#[derive(ToJson)]
#[serde(transparent)]
struct DetailDocument(serde_json::Value);

pub(super) fn mount_detail<R: CategoryDetailReader>(
    api: Api<CategoryList>,
    reader: impl Fn() -> R + Send + Sync + 'static,
) -> Api<CategoryList> {
    let reader = Arc::new(reader);
    api.route::<CategoryDetail>(get(move |uri: Uri| {
        let reader = Arc::clone(&reader);
        async move {
            let raw = uri.path().rsplit('/').next().unwrap_or_default();
            let slug = super::request::decode_runs(raw);
            match reader().read(&slug).await {
                Ok(winner) => {
                    let (status, body) = category_detail_response(winner).into_parts();
                    Json(DetailDocument(body))
                        .with_status(StatusCode::from_u16(status).expect("category detail status"))
                }
                Err(CategoryDetailReadFailed) => read_error(),
            }
        }
    }))
}

#[cfg(test)]
mod tests;
