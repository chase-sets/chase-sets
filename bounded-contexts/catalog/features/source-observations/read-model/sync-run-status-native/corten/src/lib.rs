//! Detached Catalog sync-run read. No deployment or storage is selected here.

use std::borrow::Cow;

use catalog_source_observation_run_status::{
    linked_run::RunOwner,
    public_run::{PublicRunRead, read_public_run},
};
use corten::http::{StatusCode, Uri, request::Parts};
use corten::prelude::get;
use corten::{App, Caller, Identify, Json, JsonResponse, Local, Refused, Route, Routes, ToJson};
use percent_encoding::percent_decode_str;
use serde_json::{Value, json};

#[derive(Route)]
#[route("/api/catalog/source-observations/catalog-sync-scope/runs")]
struct RunPrefix;

#[derive(Route)]
#[route("/api/catalog/source-observations/catalog-sync-scope/runs/{sync_run_id}")]
struct RunRoute {
    sync_run_id: String,
}

#[derive(Clone, Hash)]
pub struct RunAccess {
    can_view: bool,
    tenant: String,
    account: String,
    user: String,
}

impl RunAccess {
    /// Install only from the host's resolved actor and effective event context.
    pub fn from_resolved_context(
        permissions: &[impl AsRef<str>],
        tenant: String,
        account: String,
        user: String,
    ) -> Option<Self> {
        if [&tenant, &account, &user].into_iter().any(String::is_empty) {
            return None;
        }
        Some(Self {
            can_view: permissions.iter().any(|p| p.as_ref() == "catalog.view"),
            tenant,
            account,
            user,
        })
    }
}

impl<S: Sync> Identify<S> for RunAccess {
    async fn identify(parts: &Parts, _: &S) -> Result<Self, Refused> {
        match parts.extensions.get::<Self>() {
            Some(actor) if actor.can_view => Ok(actor.clone()),
            Some(_) => Err(Refused::forbidden()),
            None => Err(Refused::sign_in(
                &Local::parse("/access/sign-in").expect("fixed local sign-in address"),
            )),
        }
    }
}

pub fn sync_run_app<R: PublicRunRead + Send + 'static>(
    open: impl Fn() -> R + Clone + Send + Sync + 'static,
) -> App {
    App::new(Routes::new()).api::<RunPrefix>(|api| {
        api.route::<RunRoute>(get(move |Caller(actor): Caller<RunAccess>, uri: Uri| {
            let open = open.clone();
            async move {
                let id = decode_segment(uri.path().rsplit('/').next().unwrap_or_default());
                let owner =
                    RunOwner::from_admitted_context(&actor.tenant, &actor.account, &actor.user);
                match read_public_run(&mut open(), &id, owner).await {
                    Ok(Some(body)) => Json(Document(body)).with_status(StatusCode::OK),
                    Ok(None) => failure(StatusCode::NOT_FOUND, ""),
                    Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, ""),
                }
            }
        }))
        .errors(error_document)
    })
}

#[derive(ToJson)]
#[serde(transparent)]
struct Document(Value);

fn error_document(status: StatusCode, reason: &str) -> Document {
    let (code, message) = match status {
        StatusCode::UNAUTHORIZED => ("authentication_required", "Authentication required."),
        StatusCode::FORBIDDEN => ("authorization_forbidden", "Forbidden."),
        StatusCode::NOT_FOUND => ("not_found", "Catalog sync run was not found."),
        StatusCode::INTERNAL_SERVER_ERROR => ("internal_error", "Internal server error."),
        _ => ("request_failed", reason),
    };
    Document(json!({"error": {"code": code, "message": message}}))
}

fn failure(status: StatusCode, reason: &str) -> JsonResponse {
    Json(error_document(status, reason)).with_status(status)
}

// Decode once; like Hono, leave a malformed contiguous percent-byte run
// unchanged while permitting later valid runs. A path plus is literal.
fn decode_segment(raw: &str) -> Cow<'_, str> {
    let bytes = raw.as_bytes();
    let is_escape = |i| {
        matches!(bytes.get(i..i + 3), Some([b'%', hi, lo])
            if hi.is_ascii_hexdigit() && lo.is_ascii_hexdigit())
    };
    let (mut end, mut start) = (0, 0);
    let mut result = String::new();
    while end < bytes.len() {
        if !is_escape(end) {
            end += 1;
            continue;
        }
        result.push_str(&raw[start..end]);
        let run_start = end;
        while is_escape(end) {
            end += 3;
        }
        let run = &raw[run_start..end];
        result.push_str(
            &percent_decode_str(run)
                .decode_utf8()
                .unwrap_or(Cow::Borrowed(run)),
        );
        start = end;
    }
    if start == 0 {
        Cow::Borrowed(raw)
    } else {
        result.push_str(&raw[start..]);
        Cow::Owned(result)
    }
}
