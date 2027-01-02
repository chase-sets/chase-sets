use chase_sets_discovery_search_paging::lexical::{
    CategoryCount, FacetGroupRead, FacetSummary, FacetValueRow, LexicalListProjection,
    LexicalQueryPort, ListRows, MarketSummaryRow, SearchRow, Statement,
};
use chase_sets_discovery_set_browse::{
    GridResult, PrintingCount, ReferenceBatch, ReferenceRecord, SectionRow, SetBrowseReads,
    SetGrid, SetLookup, SetPrintings, SetRecord, SetSections, read_set_grid,
};
use chase_sets_discovery_set_browse_corten::set_browse_app;
use corten::http::{Body, Request, header};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::error::Error;
use std::io::{self, Write};
use tower::ServiceExt;

type ProbeError = Box<dyn Error + Send + Sync>;

struct Fixture;

impl SetBrowseReads for Fixture {
    type Item = Value;
    type Error = ProbeError;

    async fn lookup_set(&mut self, read: SetLookup<'_>) -> Result<Option<SetRecord>, ProbeError> {
        let rows: Vec<SetRecord> = exchange(json!({
            "kind": "lookup",
            "sql": read.statement(),
            "params": [read.slug, read.type_keys()],
        }))?;
        Ok(rows.into_iter().next())
    }

    async fn reference_batch(
        &mut self,
        read: ReferenceBatch<'_>,
    ) -> Result<Vec<ReferenceRecord>, ProbeError> {
        exchange(json!({
            "kind": "references",
            "sql": read.statement(),
            "params": [read.ids],
        }))
    }

    async fn set_printings(
        &mut self,
        read: SetPrintings<'_>,
    ) -> Result<Vec<PrintingCount>, ProbeError> {
        exchange(json!({
            "kind": "printings",
            "sql": read.statement(),
            "params": [read.tokens()],
        }))
    }

    async fn set_sections(&mut self, read: SetSections<'_>) -> Result<Vec<SectionRow>, ProbeError> {
        exchange(json!({
            "kind": "sections",
            "sql": read.statement(),
            "params": [read.release_id, read.type_keys()],
        }))
    }

    async fn search_grid(&mut self, read: SetGrid<'_>) -> Result<GridResult<Value>, ProbeError> {
        let grid = read_set_grid(&GridFixture, read).await?;
        Ok(GridResult {
            items: grid.items.into_iter().map(Value::Object).collect(),
            total: grid.total,
        })
    }
}

struct GridFixture;

impl LexicalQueryPort for GridFixture {
    type Error = io::Error;

    async fn list(
        &self,
        projection: LexicalListProjection,
        count: Option<&Statement>,
        list: &Statement,
    ) -> Result<ListRows, Self::Error> {
        let (LexicalListProjection::Ordinary, Some(count)) = (projection, count) else {
            return Err(io::Error::other("Unexpected set browse list plan"));
        };
        #[derive(Deserialize)]
        struct Count {
            count: String,
        }
        let items = read_statement("grid-list", list)?;
        let [total]: [Count; 1] = read_statement("grid-count", count)?;
        Ok(ListRows {
            items,
            count: Some(total.count),
        })
    }

    async fn market_summaries(
        &self,
        statement: &Statement,
    ) -> Result<Vec<MarketSummaryRow>, Self::Error> {
        read_statement("grid-market", statement)
    }

    async fn structured_hits(&self, _: &Statement) -> Result<Vec<SearchRow>, Self::Error> {
        Err(io::Error::other("Unexpected structured set browse read"))
    }

    async fn facet_summaries(&self, _: &Statement) -> Result<Vec<FacetSummary>, Self::Error> {
        Err(io::Error::other("Unexpected set browse facet summary"))
    }

    async fn facet_values(
        &self,
        _: &[FacetGroupRead<'_>],
    ) -> Result<Vec<Vec<FacetValueRow>>, Self::Error> {
        Err(io::Error::other("Unexpected set browse facet values"))
    }

    async fn category_counts(&self, _: &Statement) -> Result<Vec<CategoryCount>, Self::Error> {
        Err(io::Error::other("Unexpected set browse category counts"))
    }
}

fn read_statement<T: serde::de::DeserializeOwned>(
    kind: &str,
    statement: &Statement,
) -> Result<T, io::Error> {
    exchange(json!({ "kind": kind, "sql": statement.sql(), "params": statement.bindings() }))
        .map_err(io::Error::other)
}

fn receive<T: serde::de::DeserializeOwned>() -> Result<T, ProbeError> {
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    Ok(serde_json::from_str(&line)?)
}

fn send(value: Value) -> Result<(), ProbeError> {
    let mut output = io::stdout().lock();
    writeln!(output, "{value}")?;
    output.flush()?;
    Ok(())
}

fn exchange<T: serde::de::DeserializeOwned>(request: Value) -> Result<T, ProbeError> {
    send(request)?;
    receive()
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct FixtureRequest {
        method: String,
        path: String,
    }
    let input: FixtureRequest = receive().map_err(|_| "Invalid set fixture input")?;
    if !matches!(input.method.as_str(), "GET" | "HEAD")
        || !input.path.starts_with("/api/marketplace/sets/")
    {
        return Err("Invalid set fixture request");
    }
    let request = Request::builder()
        .method(input.method.as_str())
        .uri(input.path.as_str())
        .body(Body::empty())
        .map_err(|_| "Invalid set fixture request")?;
    let response = set_browse_app(|| Fixture)
        .router()
        .oneshot(request)
        .await
        .map_err(|_| "Set fixture route failed")?;
    let header = |name| {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    };
    let content_type = header(header::CONTENT_TYPE);
    let location = header(header::LOCATION);
    let status = response.status().as_u16();
    let bytes = response
        .into_body()
        .collect()
        .await
        .map_err(|_| "Set fixture body failed")?
        .to_bytes();
    let body = std::str::from_utf8(&bytes).map_err(|_| "Set fixture body is not UTF-8")?;
    send(json!({
        "kind": "result",
        "status": status,
        "contentType": content_type,
        "location": location,
        "body": body,
    }))
    .map_err(|_| "Set fixture output failed")
}
