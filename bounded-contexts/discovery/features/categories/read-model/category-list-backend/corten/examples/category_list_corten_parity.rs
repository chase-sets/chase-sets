//! Detached fixture: stdout carries a fixed SELECT and a match receipt, never row values.
use chase_sets_discovery_category_corten::{
    CATEGORY_LIST_PATH, CategoryDetailReadFailed, CategoryDetailReader, CategoryListReadFailed,
    CategoryListReader, category_read_app,
};
use chase_sets_discovery_category_list::{
    CategoryListQuery, CategoryListRow, detail::category_detail_query,
};
use corten::http::{Body, Request, Uri, header};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};
use tower::ServiceExt;

fn frame(limit: u64) -> io::Result<Value> {
    let mut line = Vec::new();
    io::stdin()
        .lock()
        .take(limit + 1)
        .read_until(b'\n', &mut line)?;
    if line.len() as u64 > limit || !line.ends_with(b"\n") {
        return Err(io::Error::other("invalid category parity frame"));
    }
    Ok(serde_json::from_slice(&line)?)
}

fn send(value: &Value) -> io::Result<()> {
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, value)?;
    writeln!(output)?;
    output.flush()
}

#[derive(Clone)]
struct PipeReader(Vec<String>);

impl PipeReader {
    fn rows(&self, sql: &str, params: &[&str]) -> io::Result<Vec<CategoryListRow>> {
        if params != self.0.as_slice() {
            return Err(io::Error::other("category binding mismatch"));
        }
        send(&json!({"kind":"query", "sql":sql}))?;
        Ok(serde_json::from_value(frame(512 * 1024)?)?)
    }
}

impl CategoryListReader for PipeReader {
    async fn read(
        &self,
        query: CategoryListQuery<'_>,
    ) -> Result<Vec<CategoryListRow>, CategoryListReadFailed> {
        self.rows(query.statement, &query.bindings)
            .map_err(|_| CategoryListReadFailed)
    }
}

impl CategoryDetailReader for PipeReader {
    async fn read(
        &self,
        reference: &str,
    ) -> Result<Option<CategoryListRow>, CategoryDetailReadFailed> {
        let (sql, params) = category_detail_query(reference);
        let mut rows = self
            .rows(sql, &params)
            .map_err(|_| CategoryDetailReadFailed)?;
        if rows.len() > 1 {
            return Err(CategoryDetailReadFailed);
        }
        Ok(rows.pop())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    method: String,
    path: String,
    params: Vec<String>,
    expected: Value,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    let case: Case = serde_json::from_value(frame(512 * 1024).map_err(|_| "invalid frame")?)
        .map_err(|_| "invalid category fixture")?;
    let uri: Uri = case.path.parse().map_err(|_| "invalid category path")?;
    if !matches!(case.method.as_str(), "GET" | "HEAD")
        || uri.scheme().is_some()
        || uri.authority().is_some()
        || case.path.contains('#')
        || !(uri.path() == CATEGORY_LIST_PATH
            || uri
                .path()
                .strip_prefix(CATEGORY_LIST_PATH)
                .and_then(|rest| rest.strip_prefix('/'))
                .is_some_and(|slug| !slug.is_empty() && !slug.contains('/')))
    {
        return Err("unexpected category request");
    }
    let req = Request::builder()
        .method(case.method.as_str())
        .uri(uri)
        .body(Body::empty())
        .map_err(|_| "invalid request")?;
    let list = PipeReader(case.params);
    let detail = list.clone();
    let response = category_read_app(move || list.clone(), move || detail.clone())
        .router()
        .oneshot(req)
        .await
        .map_err(|_| "category route failed")?;
    let (parts, body) = response.into_parts();
    let bytes = body
        .collect()
        .await
        .map_err(|_| "category body failed")?
        .to_bytes();
    let payload: Value = if case.method == "HEAD" {
        if !bytes.is_empty() {
            return Err("nonempty category HEAD");
        }
        Value::Null
    } else {
        serde_json::from_slice(&bytes).map_err(|_| "invalid category JSON")?
    };
    let header = |name| parts.headers.get(name).and_then(|v| v.to_str().ok());
    if case.expected
        != json!({"status":parts.status.as_u16(),"contentType":header(header::CONTENT_TYPE),"location":header(header::LOCATION),"body":payload})
    {
        return Err("category HTTP mismatch");
    }
    send(&json!({"kind":"matched"})).map_err(|_| "receipt failed")
}
