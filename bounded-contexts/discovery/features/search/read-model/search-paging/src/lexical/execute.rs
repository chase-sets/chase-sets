use std::{cmp::Ordering, error::Error, fmt, future::Future};

use serde::Serialize;

use crate::{CursorState, PagingRequest};

use super::page::decode_postgres_rank_text;
use super::{
    CategoryCount, FacetBatchLengthError, FacetGroup, FacetGroupRead, FacetSummary, FacetValueRow,
    LexicalListProjection, LexicalPlan, LexicalRankTransport, LexicalRequest, LexicalRows,
    MarketSummaryRow, PlanError, RowError, SearchRow, SearchTerms, Statement, VisibleRows,
    compile_facet_group_reads, compile_facet_summary, market_summary_for_transport,
    read_structured_page,
};

pub struct ListRows {
    pub items: Vec<SearchRow>,
    pub count: Option<String>,
}

/// A caller-owned read capability. The port decodes driver rows into the
/// search types and owns connection, cancellation and read permissions.
pub trait LexicalQueryPort: Sync {
    type Error: Error + Send + Sync + 'static;

    /// Binary PostgreSQL clients can request the server's text-form real rank
    /// for cursor encoding instead of widening the decoded f32 to an f64.
    /// The port returns that column as a string (or SQL NULL); the read
    /// converts it to the incumbent's JSON number before building the page.
    fn rank_transport(&self) -> LexicalRankTransport {
        LexicalRankTransport::Incumbent
    }

    /// Binary PostgreSQL clients can request an exact text decimal rather than
    /// decoding PostgreSQL NUMERIC in the hydration read.
    fn text_market_price(&self) -> bool {
        false
    }

    /// If present, start the count and the list together; no count on None.
    /// The projection, not the count or SQL text, selects the item row decoder.
    fn list(
        &self,
        projection: LexicalListProjection,
        count: Option<&Statement>,
        list: &Statement,
    ) -> impl Future<Output = Result<ListRows, Self::Error>> + Send;

    fn structured_hits(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Vec<SearchRow>, Self::Error>> + Send;

    fn market_summaries(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Vec<MarketSummaryRow>, Self::Error>> + Send;

    fn facet_summaries(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Vec<FacetSummary>, Self::Error>> + Send;

    /// Run the independent reads together and return their rows in read order,
    /// including an explicit empty batch for a group with no values.
    fn facet_values(
        &self,
        reads: &[FacetGroupRead<'_>],
    ) -> impl Future<Output = Result<Vec<Vec<FacetValueRow>>, Self::Error>> + Send;

    fn category_counts(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Vec<CategoryCount>, Self::Error>> + Send;

    /// The filter counts of a first page. Counting reads every item that matches, so a port
    /// may share the counts between the requests whose [`CountRead::key`] is the same.
    fn filter_counts(
        &self,
        read: &CountRead,
        collate: impl Fn(&str, &str) -> Ordering + Send,
    ) -> impl Future<Output = Result<FilterCounts, LexicalReadError<Self::Error>>> + Send
    where
        Self: Sized,
    {
        read.now(self, collate)
    }
}

/// What a first page tells of every item that matches.
#[derive(Clone, Debug, Default)]
pub struct FilterCounts {
    pub facets: Vec<FacetGroup>,
    pub categories: Vec<CategoryCount>,
}

/// Everything the filter counts depend on: the request without its place in the list, and the
/// words it was read as.
#[derive(Clone, Debug)]
pub struct CountRead {
    request: LexicalRequest,
    terms: Option<SearchTerms>,
}

impl CountRead {
    fn new(request: &LexicalRequest, terms: Option<&SearchTerms>) -> Self {
        let mut request = request.clone();
        let paging = &mut request.paging;
        (paging.limit, paging.offset, paging.cursor) = (None, None, None);
        paging.include_total = false;
        // Of the orders, only those by price read the items another way, and both the same way.
        let is_by_price = matches!(paging.sort.as_deref(), Some("price_asc" | "price_desc"));
        paging.sort = is_by_price.then(|| "price_asc".into());
        Self {
            request,
            terms: terms.cloned(),
        }
    }

    pub fn key(&self) -> String {
        let LexicalRequest {
            paging,
            status,
            category,
            categories,
            tag,
            blueprint_id,
            language,
            market_activity,
            price_min,
            price_max,
            price_currency,
            in_stock,
            field_filters,
            reference_filters,
        } = &self.request;
        let PagingRequest {
            search,
            sort,
            limit: _,
            offset: _,
            cursor: _,
            include_total: _,
            dimension_filters,
        } = paging;
        let words = (search, sort, &self.terms);
        let items = (
            status,
            category,
            categories,
            tag,
            blueprint_id,
            language,
            field_filters,
            reference_filters,
            dimension_filters,
        );
        let market = (
            market_activity,
            price_min,
            price_max,
            price_currency,
            in_stock,
        );
        serde_json::to_string(&(words, items, market)).expect("texts and lists of texts are JSON")
    }

    /// Counts by the database as it is now.
    pub async fn now<P: LexicalQueryPort>(
        &self,
        port: &P,
        collate: impl Fn(&str, &str) -> Ordering + Send,
    ) -> Result<FilterCounts, LexicalReadError<P::Error>> {
        let (request, terms) = (&self.request, self.terms.as_ref());
        let plan = LexicalPlan::compile(request, terms, None, true);
        let LexicalPlan {
            page,
            category_counts,
            ..
        } = plan.map_err(LexicalReadError::Plan)?;
        let mut counts = FilterCounts::default();
        if let Some(statement) =
            compile_facet_summary(request, terms, &page).map_err(LexicalReadError::Plan)?
        {
            let summaries = port
                .facet_summaries(&statement)
                .await
                .map_err(LexicalReadError::Port)?;
            let batch = compile_facet_group_reads(request, terms, &summaries, collate)
                .map_err(LexicalReadError::Plan)?;
            let rows = if batch.reads().is_empty() {
                Vec::new()
            } else {
                port.facet_values(batch.reads())
                    .await
                    .map_err(LexicalReadError::Port)?
            };
            counts.facets = batch.finish(rows).map_err(LexicalReadError::FacetRows)?;
        }
        if let Some(statement) = category_counts {
            counts.categories = port
                .category_counts(&statement)
                .await
                .map_err(LexicalReadError::Port)?;
        }
        Ok(counts)
    }
}

pub struct LexicalReadOptions<'a> {
    pub protected_query: Option<&'a str>,
    pub load_market: bool,
    pub load_facets: bool,
}

impl Default for LexicalReadOptions<'_> {
    fn default() -> Self {
        Self {
            protected_query: None,
            load_market: true,
            load_facets: true,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct SearchPage {
    #[serde(flatten)]
    pub lexical: LexicalRows,
    pub facets: Vec<FacetGroup>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InitialRetrievalMode {
    Structured,
    Lexical,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialRetrieval {
    #[serde(flatten)]
    pub page: SearchPage,
    pub retrieval_mode: InitialRetrievalMode,
    pub lexical_count: Option<f64>,
}

#[derive(Debug)]
pub enum LexicalReadError<E> {
    Plan(PlanError),
    Rows(RowError),
    FacetRows(FacetBatchLengthError),
    Port(E),
}

impl<E: Error> fmt::Display for LexicalReadError<E> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Plan(error) => write!(f, "{error}"),
            Self::Rows(error) => write!(f, "{error}"),
            Self::FacetRows(error) => write!(f, "{error}"),
            Self::Port(error) => write!(f, "{error}"),
        }
    }
}

impl<E: Error + 'static> Error for LexicalReadError<E> {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(match self {
            Self::Plan(error) => error,
            Self::Rows(error) => error,
            Self::FacetRows(error) => error,
            Self::Port(error) => error,
        })
    }
}

/// A structured hit short-circuits the ordinary read. A structured miss or
/// ineligible request proceeds to lexical retrieval, but a failed read does not.
/// Later recovery uses the lexical result, not a new observation of its own.
pub async fn read_initial_page<P: LexicalQueryPort>(
    port: &P,
    request: &LexicalRequest,
    terms: Option<&SearchTerms>,
    options: LexicalReadOptions<'_>,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync,
    on_lexical_observation: impl FnOnce(bool) + Send,
) -> Result<InitialRetrieval, LexicalReadError<P::Error>> {
    if let Some(page) = read_structured_page(port, request, options.load_market, &collate).await? {
        return Ok(InitialRetrieval {
            page,
            retrieval_mode: InitialRetrievalMode::Structured,
            lexical_count: None,
        });
    }
    // An incumbent hybrid restart restores a total, unlike a direct lexical read.
    let mut restarted;
    let request = if request
        .paging
        .cursor_state()
        .map_err(|error| LexicalReadError::Plan(PlanError::InvalidCursor(error)))?
        == CursorState::Restarted
    {
        restarted = request.clone();
        restarted.paging.cursor = None;
        restarted.paging.offset = None;
        restarted.paging.include_total = true;
        &restarted
    } else {
        request
    };
    let page = read_lexical_page(port, request, terms, options, collate).await?;
    on_lexical_observation(page.lexical.items.is_empty());
    Ok(InitialRetrieval {
        lexical_count: page.lexical.total,
        page,
        retrieval_mode: InitialRetrievalMode::Lexical,
    })
}

/// Assemble the Discovery lexical response from the read port. Query text
/// preparation and the incumbent-compatible collation are explicit inputs.
pub async fn read_lexical_page<P: LexicalQueryPort>(
    port: &P,
    request: &LexicalRequest,
    terms: Option<&SearchTerms>,
    options: LexicalReadOptions<'_>,
    collate: impl Fn(&str, &str) -> Ordering + Send,
) -> Result<SearchPage, LexicalReadError<P::Error>> {
    let rank_transport = port.rank_transport();
    let plan = LexicalPlan::compile_for_rank_transport(
        request,
        terms,
        options.protected_query,
        options.load_facets,
        rank_transport,
    )
    .map_err(LexicalReadError::Plan)?;
    let mut base = port
        .list(plan.list_projection, plan.count.as_ref(), &plan.list)
        .await
        .map_err(LexicalReadError::Port)?;
    if plan.list_projection == LexicalListProjection::Ranked(LexicalRankTransport::PostgresText) {
        decode_postgres_rank_text(&mut base.items).map_err(LexicalReadError::Rows)?;
    }
    let visible = VisibleRows::new(&plan.page, base.items).map_err(LexicalReadError::Rows)?;
    let market = if let Some(statement) = options
        .load_market
        .then(|| {
            market_summary_for_transport(request, visible.ids().to_vec(), port.text_market_price())
        })
        .flatten()
    {
        port.market_summaries(&statement)
            .await
            .map_err(LexicalReadError::Port)?
    } else {
        Vec::new()
    };
    let FilterCounts { facets, categories } = if plan.page.load_facets {
        let read = CountRead::new(request, terms);
        port.filter_counts(&read, collate).await?
    } else {
        FilterCounts::default()
    };
    let lexical = visible
        .assemble(base.count.as_deref(), market, categories)
        .map_err(LexicalReadError::Rows)?;
    Ok(SearchPage { lexical, facets })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn key(changes: Value) -> String {
        let mut request = json!({"search": "mew", "category": "cards", "sort": "relevance"});
        let given = request.as_object_mut().unwrap();
        given.extend(changes.as_object().unwrap().clone());
        let request = serde_json::from_value(request).unwrap();
        let terms = SearchTerms {
            english: "mew".into(),
            simple: "mew".into(),
            expanded: false,
            has_identity_text: true,
        };
        CountRead::new(&request, Some(&terms)).key()
    }

    #[test]
    fn counts_are_the_same_wherever_a_page_begins_and_differ_with_what_it_lists() {
        let same = key(json!({}));
        for page in [
            json!({"limit": 5, "offset": 10, "cursor": "a", "includeTotal": true}),
            json!({"sort": null}),
            json!({"sort": "newest"}),
        ] {
            assert_eq!(key(page.clone()), same, "{page}");
        }
        let by_price = key(json!({"sort": "price_asc"}));
        assert_eq!(key(json!({"sort": "price_desc"})), by_price);
        assert_ne!(by_price, same);
        for other in [
            json!({"search": "mewtwo"}),
            json!({"status": "active"}),
            json!({"category": "sealed"}),
            json!({"category": null, "categories": ["cards"]}),
            json!({"category": null, "tag": "cards"}),
            json!({"blueprintId": "a"}),
            json!({"language": "ja"}),
            json!({"marketActivity": "any"}),
            json!({"priceMin": "1"}),
            json!({"priceMax": "1"}),
            json!({"priceCurrency": "USD"}),
            json!({"inStock": true}),
            json!({"fieldFilters": [{"fieldId": "a", "value": "b"}]}),
            json!({"referenceFilters": [{"typeKey": "a", "referenceId": "b"}]}),
            json!({"dimensionFilters": [{"dimensionId": "a", "optionId": "b"}]}),
        ] {
            assert_ne!(key(other.clone()), same, "{other}");
        }
    }
}
