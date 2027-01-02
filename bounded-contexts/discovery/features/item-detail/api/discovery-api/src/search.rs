//! What the search index is asked besides a search: what somebody may be typing, what a search would
//! put in a cart, and the items of a set. What a search itself asks is here too: `searching.rs`.

use crate::{NAME, counts::Counts, told};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind, unread},
};
use chase_sets_discovery_search_paging::{
    Binding,
    bulk_cart::{ItemRow, PreviewPage, SchemaRow, plan_search},
    lexical::{
        CategoryCount, CountRead, FacetGroupRead, FacetSummary, FacetValueRead, FacetValueRow,
        FilterCounts, LexicalListProjection, LexicalQueryPort, LexicalRankTransport,
        LexicalReadError, ListRows, MarketSummaryRow, SearchRow, Statement, VisibleRows,
        correction::{CorrectionQueryPort, Terms},
        interpretation::CatalogOptionRow,
        recovery::RecoveryQueryPort,
        semantic::SemanticQueryPort,
        text::{ServedSetCodes, TextPreparer},
    },
};
use chase_sets_discovery_search_request::SearchRequest;
use chase_sets_discovery_set_browse::{
    GridResult, PrintingCount, ReferenceBatch, ReferenceRecord, SectionRow, SetBrowseError,
    SetBrowseReads, SetGrid, SetGridError, SetLookup, SetPrintings, SetRecord, SetSections,
    browse_set, read_set_grid,
};
use chase_sets_discovery_suggestions::{
    SERVED_SET_CODES, SUGGESTIONS, SuggestionRead, SuggestionRow, Vocabulary,
    decode_stored_vocabulary, get_suggestions_of,
};
use chase_sets_event_store::{Pool, now};
use discovery_seller_overlay::{collation::EnglishOfferCollation, projection::OfferCollation};
use futures_util::future::{try_join, try_join_all};
use http::StatusCode;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use std::{cmp::Ordering, fmt, sync::Arc};
use tokio::sync::Semaphore;

/// `discovery.features.browse.api.route.set.not.found`
pub const NO_SUCH_SET: &str = "Set not found.";

pub async fn suggest(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let found = get_suggestions_of(&mut Reads::alone(db), query.raw(), || vocabulary(db)).await?;
    told(200, json(found)?)
}

/// The prices of what is found are not asked for, because nothing here tells them.
pub async fn bulk_cart_preview(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let (mut request, _) = SearchRequest::from_query(query.raw()).into_raw_read();
    let reads = Reads::alone(db);
    let expansions = &vocabulary(db).await?;
    let terms = match request.paging.search.as_deref() {
        None => None,
        Some(text) => {
            let port = &reads;
            let prepared = TextPreparer { port, expansions }.prepare(text).await;
            let prepared = prepared.map_err(|Unserved(failed)| failed)?;
            Some(prepared.terms)
        }
    };
    let plan = plan_search(&mut request, terms.as_ref(), reads.rank_transport());
    let plan = plan.map_err(|_| unread())?;
    let found = reads.list(plan.list_projection, plan.count.as_ref(), &plan.list);
    let ListRows { items, count } = found.await.map_err(|Unserved(failed)| failed)?;
    let shown = VisibleRows::new(&plan.page, items)
        .and_then(|rows| rows.assemble(count.as_deref(), Vec::new(), Vec::new()))
        .map_err(|_| unread())?;
    let page = PreviewPage::new(typed::<ItemRow>(shown.items)?, shown.total);
    let schemas = match page.schema_statement() {
        None => Vec::new(),
        Some(statement) => {
            let found = bound(db, &schemas_sql(&statement), statement.bindings()).await?;
            typed::<SchemaRow>(found.into_iter().map(with_clauses).collect())?
        }
    };
    told(
        200,
        json(page.assemble(schemas, &request.paging.dimension_filters))?,
    )
}

/// `node_row` reads no `NUMERIC`, and nothing here reads this one.
fn schemas_sql(statement: &Statement) -> String {
    let sql = statement.sql();
    sql.replace("option.numeric_value,", "option.numeric_value::text,")
}

/// What is no list of conditions holds none.
fn with_clauses(mut row: SearchRow) -> SearchRow {
    for name in ["applies_when", "option_applies_when"] {
        if let Some(clauses) = row.get_mut(name)
            && !clauses.is_array()
        {
            *clauses = Value::Array(Vec::new());
        }
    }
    row
}

pub async fn set(db: &Pool, slug: &str, query: &Query) -> Result<Answer, Failed> {
    let edition = query.get("edition").filter(|edition| !edition.is_empty());
    let found = browse_set(&mut Reads::alone(db), slug, edition).await;
    let found = found.map_err(|error| match error {
        SetBrowseError::Read(failed) => failed,
        SetBrowseError::NullRelationship => unread(),
    })?;
    match found {
        Some(page) => told(200, json(page)?),
        None => Ok(Answer::error(
            StatusCode::NOT_FOUND,
            "not_found",
            NO_SUCH_SET,
        )),
    }
}

const IN_FORCE: &str = "\
SELECT value
FROM platform_policy_documents
WHERE policy_key = $1
  AND status = 'active'
  AND effective_from <= $2::timestamptz
  AND (effective_until IS NULL OR $2::timestamptz < effective_until)
ORDER BY effective_from DESC, updated_at DESC, document_id DESC
LIMIT 1";
const POLICY: &str = "query-vocabulary";
/// Before there is a policy. An image is built from the crates alone, without the file this repeats.
const LAUNCH: &str = r#"{"expansions": {
    "etb": "elite trainer box",
    "bb": "booster box",
    "pkmn": "pokemon",
    "zard": "charizard",
    "ygo": "yu-gi-oh"
}}"#;

/// What is searched for besides a word somebody types, by the policy in force.
pub async fn vocabulary(db: &Pool) -> Result<Vocabulary, Failed> {
    let (key, now) = (format!("{NAME}.{POLICY}"), now());
    let found = rows::all(db, IN_FORCE, &[Bind::Text(&key), Bind::Text(&now)]).await?;
    let value = match found.into_iter().next() {
        None => serde_json::from_str(LAUNCH).map_err(|_| unread())?,
        Some(mut row) => row.remove("value").ok_or_else(unread)?,
    };
    decode_stored_vocabulary(&value)
        .map_err(|_| Failed(format!("the active {key} policy cannot be read")))
}

/// The filter counts that every search of this process shares.
pub struct Shared {
    counts: Counts<FilterCounts>,
    statements: Statements,
    collation: Arc<EnglishOfferCollation>,
}

impl Shared {
    pub fn new(db: &Pool, collation: Arc<EnglishOfferCollation>) -> Self {
        Self {
            counts: Counts::new(),
            statements: Statements::beside(db.connections()),
            collation,
        }
    }

    pub fn turns(&self) -> Statements {
        self.statements.clone()
    }
}

/// How many statements of counts run at once. One count has several and they are slow, so they leave a
/// connection to everything else that reads the database, where there are two.
#[derive(Clone)]
pub struct Statements(Arc<Semaphore>);

impl Statements {
    fn beside(connections: usize) -> Self {
        Self(Arc::new(Semaphore::new(
            connections.saturating_sub(1).max(1),
        )))
    }

    /// Waits for its turn without a limit of its own: a count has one.
    pub async fn next<T>(
        &self,
        read: impl Future<Output = Result<T, Failed>>,
    ) -> Result<T, Failed> {
        let turn = self.0.acquire().await;
        let _turn = turn.map_err(|_| Failed("nothing more is counted".into()))?;
        read.await
    }
}

/// It owns what it reads with: the compiler cannot follow a borrow in it through a whole search.
pub struct Reads {
    db: Pool,
    shared: Option<Arc<Shared>>,
    /// None where the statements wait only for a connection.
    turns: Option<Statements>,
}

impl Reads {
    fn alone(db: &Pool) -> Self {
        Self {
            db: db.clone(),
            shared: None,
            turns: None,
        }
    }

    pub fn sharing(db: &Pool, shared: &Arc<Shared>) -> Self {
        Self {
            shared: Some(shared.clone()),
            ..Self::alone(db)
        }
    }

    fn counting(db: &Pool, turns: Statements) -> Self {
        Self {
            turns: Some(turns),
            ..Self::alone(db)
        }
    }
}

/// A failure, for a search that wants an error of its reads.
#[derive(Debug)]
pub struct Unserved(pub Failed);

impl fmt::Display for Unserved {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for Unserved {}

/// The rows of a statement of the search. It casts what is bound as text here.
async fn bound(db: &Pool, sql: &str, bindings: &[Binding]) -> Result<Vec<SearchRow>, Failed> {
    let lists: Vec<Vec<&str>> = bindings
        .iter()
        .map(|binding| match binding {
            Binding::TextArray(texts) => texts.iter().map(String::as_str).collect(),
            _ => Vec::new(),
        })
        .collect();
    let ranks: Vec<String> = bindings
        .iter()
        .map(|binding| match binding {
            Binding::Float4(rank) => rank.to_string(),
            _ => String::new(),
        })
        .collect();
    let binds: Vec<Bind<'_>> = bindings
        .iter()
        .zip(lists.iter().zip(&ranks))
        .map(|(binding, (list, rank))| match binding {
            Binding::Text(text)
            | Binding::Numeric(text)
            | Binding::Jsonb(text)
            | Binding::TimestampTz(text)
            | Binding::Halfvec(text) => Bind::Text(text),
            Binding::TextArray(_) => Bind::Texts(list),
            Binding::Integer(number) => Bind::Whole((*number).into()),
            Binding::Bigint(number) => Bind::Whole(*number),
            Binding::Float4(_) => Bind::Text(rank),
            Binding::Float8(number) => Bind::Real(*number),
        })
        .collect();
    rows::all(db, sql, &binds).await
}

fn typed<T: DeserializeOwned>(found: Vec<SearchRow>) -> Result<Vec<T>, Failed> {
    found
        .into_iter()
        .map(|row| rows::read(row.into()))
        .collect()
}

fn json(body: impl Serialize) -> Result<Value, Failed> {
    serde_json::to_value(body).map_err(|_| unread())
}

fn text_of(mut row: SearchRow, column: &str) -> Result<String, Failed> {
    match row.remove(column) {
        Some(Value::String(text)) => Ok(text),
        _ => Err(unread()),
    }
}

impl Reads {
    async fn of<T: DeserializeOwned>(&self, statement: &Statement) -> Result<Vec<T>, Unserved> {
        let read = bound(&self.db, statement.sql(), statement.bindings());
        let found = match &self.turns {
            Some(turns) => turns.next(read).await,
            None => read.await,
        };
        found.and_then(typed).map_err(Unserved)
    }

    /// The values of one filter. Its statement names their column by what they are.
    async fn values(&self, read: &FacetValueRead) -> Result<Vec<FacetValueRow>, Unserved> {
        let mut found: Vec<SearchRow> = self.of(&read.statement).await?;
        for row in &mut found {
            if let Some(id) = row.remove(read.id_column) {
                row.insert("id".into(), id);
            }
        }
        typed(found).map_err(Unserved)
    }

    async fn count(&self, statement: Option<&Statement>) -> Result<Option<String>, Unserved> {
        let Some(statement) = statement else {
            return Ok(None);
        };
        let row = self.of::<Map<String, Value>>(statement).await?.pop();
        let count = row.ok_or_else(unread).and_then(|row| text_of(row, "count"));
        count.map(Some).map_err(Unserved)
    }
}

async fn count(
    reads: Reads,
    collation: Arc<EnglishOfferCollation>,
    read: CountRead,
) -> Result<FilterCounts, Failed> {
    let compare = move |left: &str, right: &str| collation.compare_text(left, right);
    read.now(&reads, compare).await.map_err(failed)
}

/// Why a search was not read, as it is logged.
pub fn failed(error: LexicalReadError<Unserved>) -> Failed {
    match error {
        LexicalReadError::Port(Unserved(failed)) => failed,
        error => Failed(error.to_string()),
    }
}

impl LexicalQueryPort for Reads {
    type Error = Unserved;

    /// `node_row` reads no `REAL` either.
    fn rank_transport(&self) -> LexicalRankTransport {
        LexicalRankTransport::PostgresText
    }

    fn text_market_price(&self) -> bool {
        true
    }

    async fn list(
        &self,
        _: LexicalListProjection,
        count: Option<&Statement>,
        list: &Statement,
    ) -> Result<ListRows, Unserved> {
        let (count, items) = try_join(self.count(count), self.of(list)).await?;
        Ok(ListRows { items, count })
    }

    async fn structured_hits(&self, statement: &Statement) -> Result<Vec<SearchRow>, Unserved> {
        self.of(statement).await
    }

    async fn market_summaries(
        &self,
        statement: &Statement,
    ) -> Result<Vec<MarketSummaryRow>, Unserved> {
        self.of(statement).await
    }

    async fn facet_summaries(&self, statement: &Statement) -> Result<Vec<FacetSummary>, Unserved> {
        self.of(statement).await
    }

    async fn facet_values(
        &self,
        reads: &[FacetGroupRead<'_>],
    ) -> Result<Vec<Vec<FacetValueRow>>, Unserved> {
        try_join_all(reads.iter().map(|read| self.values(&read.query))).await
    }

    async fn category_counts(&self, statement: &Statement) -> Result<Vec<CategoryCount>, Unserved> {
        self.of(statement).await
    }

    async fn filter_counts(
        &self,
        read: &CountRead,
        collate: impl Fn(&str, &str) -> Ordering + Send,
    ) -> Result<FilterCounts, LexicalReadError<Unserved>> {
        let Some(shared) = &self.shared else {
            return read.now(self, collate).await;
        };
        let key = read.key();
        // Others may wait for it when this search has gone.
        let Shared {
            counts,
            statements,
            collation,
        } = &**shared;
        let reads = || Reads::counting(&self.db, statements.clone());
        let count = || count(reads(), collation.clone(), read.clone());
        let told = counts.read(&key, count).await;
        told.map_err(|failed| LexicalReadError::Port(Unserved(failed)))
    }
}

impl CorrectionQueryPort for Reads {
    async fn correction_terms(&self, statement: &Statement) -> Result<Terms, Unserved> {
        Ok(self.of(statement).await?.pop().unwrap_or_default())
    }
}

impl RecoveryQueryPort for Reads {
    async fn interpretation_options(
        &self,
        statement: &Statement,
    ) -> Result<Vec<CatalogOptionRow>, Unserved> {
        self.of(statement).await
    }
}

impl SemanticQueryPort for Reads {
    type Error = Unserved;

    fn text_market_price(&self) -> bool {
        true
    }

    async fn semantic_candidates(&self, statement: &Statement) -> Result<Vec<SearchRow>, Unserved> {
        self.of(statement).await
    }

    async fn market_summaries(
        &self,
        statement: &Statement,
    ) -> Result<Vec<MarketSummaryRow>, Unserved> {
        self.of(statement).await
    }
}

impl ServedSetCodes for Reads {
    type Error = Unserved;

    async fn served_set_codes(&self, statement: &Statement) -> Result<Vec<String>, Unserved> {
        let found: Vec<SearchRow> = self.of(statement).await?;
        let codes = found.into_iter().map(|row| text_of(row, "set_code"));
        codes.collect::<Result<_, _>>().map_err(Unserved)
    }
}

impl SuggestionRead for Reads {
    type Error = Failed;

    async fn served_set_codes(&mut self, candidates: &[String]) -> Result<Vec<String>, Failed> {
        let candidates: Vec<&str> = candidates.iter().map(String::as_str).collect();
        let found = rows::all(&self.db, SERVED_SET_CODES, &[Bind::Texts(&candidates)]).await?;
        found
            .into_iter()
            .map(|row| text_of(row, "set_code"))
            .collect()
    }

    async fn suggestions(
        &mut self,
        (status, english, simple, limit): (&str, &str, &str, i64),
    ) -> Result<Vec<SuggestionRow>, Failed> {
        let texts = [status, english, simple].map(Bind::Text);
        let [status, english, simple] = texts;
        let binds = [status, english, simple, Bind::Whole(limit)];
        typed(rows::all(&self.db, SUGGESTIONS, &binds).await?)
    }
}

impl SetBrowseReads for Reads {
    type Item = SearchRow;
    type Error = Failed;

    async fn lookup_set(&mut self, read: SetLookup<'_>) -> Result<Option<SetRecord>, Failed> {
        let binds = [Bind::Text(read.slug), Bind::Texts(read.type_keys())];
        rows::first(rows::all(&self.db, read.statement(), &binds).await?)
    }

    async fn reference_batch(
        &mut self,
        read: ReferenceBatch<'_>,
    ) -> Result<Vec<ReferenceRecord>, Failed> {
        let ids: Vec<&str> = read.ids.iter().map(String::as_str).collect();
        typed(rows::all(&self.db, read.statement(), &[Bind::Texts(&ids)]).await?)
    }

    async fn set_printings(
        &mut self,
        read: SetPrintings<'_>,
    ) -> Result<Vec<PrintingCount>, Failed> {
        let tokens = read.tokens();
        let tokens: Vec<&str> = tokens.iter().map(String::as_str).collect();
        typed(rows::all(&self.db, read.statement(), &[Bind::Texts(&tokens)]).await?)
    }

    async fn set_sections(&mut self, read: SetSections<'_>) -> Result<Vec<SectionRow>, Failed> {
        let binds = [Bind::Text(read.release_id), Bind::Texts(read.type_keys())];
        typed(rows::all(&self.db, read.statement(), &binds).await?)
    }

    async fn search_grid(&mut self, read: SetGrid<'_>) -> Result<GridResult<SearchRow>, Failed> {
        let grid = read_set_grid(&*self, read).await;
        grid.map_err(|error| match error {
            SetGridError::Search(LexicalReadError::Port(Unserved(failed))) => failed,
            _ => unread(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_number_nobody_reads_is_asked_for_as_text() {
        let item = json!({
            "catalog_item_id": "cit_1", "slug": "a", "title": "A", "blueprint_id": "bpr_1",
            "image_urls": [], "product_asset_sets": [],
        });
        let page = PreviewPage::new(rows::read(json!([item])).unwrap(), None);
        let statement = page.schema_statement().unwrap();
        let sql = schemas_sql(&statement);
        assert_eq!(sql.matches("numeric_value").count(), 1);
        assert!(sql.contains("option.numeric_value::text,"));
    }

    #[tokio::test(start_paused = true)]
    async fn counts_leave_a_connection_to_others() {
        use std::time::Duration;
        for (connections, seconds) in [(0, 6), (1, 6), (2, 6), (3, 3), (7, 1)] {
            let turns = Statements::beside(connections);
            let begun = tokio::time::Instant::now();
            let second = async || {
                tokio::time::sleep(Duration::from_secs(1)).await;
                Ok(())
            };
            let all = try_join_all((0..6).map(|_| turns.next(second()))).await;
            assert!(all.is_ok());
            assert_eq!(begun.elapsed().as_secs(), seconds, "{connections}");
        }
    }

    #[test]
    fn only_a_list_holds_conditions() {
        let row = |value: Value| value.as_object().unwrap().clone();
        let told = with_clauses(row(
            json!({"applies_when": {}, "option_applies_when": null}),
        ));
        assert_eq!(
            told,
            row(json!({"applies_when": [], "option_applies_when": []}))
        );
        let list = row(json!({"applies_when": [{"dimensionId": "a", "optionIds": []}]}));
        assert_eq!(with_clauses(list.clone()), list);
    }

    #[test]
    fn the_launch_vocabulary_is_the_incumbent_one() {
        const INCUMBENT: &str =
            include_str!("../../../../search/domain/query-vocabulary-default.json");
        let value: Value = serde_json::from_str(LAUNCH).unwrap();
        let incumbent: Value = serde_json::from_str(INCUMBENT).unwrap();
        assert_eq!(value, incumbent);
        assert!(!decode_stored_vocabulary(&value).unwrap().is_empty());
    }
}
