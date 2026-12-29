//! What the search index is asked besides a search: what somebody may be typing, what a search would
//! put in a cart, and the items of a set.

use crate::{NAME, told};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind, unread},
};
use chase_sets_discovery_search_paging::{
    Binding,
    bulk_cart::{ItemRow, PreviewPage, SchemaRow, plan_search},
    lexical::{
        CategoryCount, FacetGroupRead, FacetSummary, FacetValueRow, LexicalListProjection,
        LexicalQueryPort, LexicalRankTransport, LexicalReadError, ListRows, MarketSummaryRow,
        SearchRow, Statement, VisibleRows,
        text::{ServedSetCodes, TextPreparer},
    },
};
use chase_sets_discovery_search_request::SearchRequest;
use chase_sets_discovery_set_browse::{
    GridResult, ReferenceBatch, ReferenceRecord, SetBrowseError, SetBrowseReads, SetGrid,
    SetGridError, SetLookup, SetRecord, browse_set, read_set_grid,
};
use chase_sets_discovery_suggestions::{
    SERVED_SET_CODES, SUGGESTIONS, SuggestionRead, SuggestionRow, Vocabulary,
    decode_stored_vocabulary, get_suggestions_of,
};
use chase_sets_event_store::{Pool, now};
use futures_util::future::try_join;
use http::StatusCode;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use std::fmt;

/// `discovery.features.browse.api.route.set.not.found`
pub const NO_SUCH_SET: &str = "Set not found.";

pub async fn suggest(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let found = get_suggestions_of(&mut Reads(db), query.raw(), || vocabulary(db)).await?;
    told(200, json(found)?)
}

/// The prices of what is found are not asked for, because nothing here tells them.
pub async fn bulk_cart_preview(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let (mut request, _) = SearchRequest::from_query(query.raw()).into_raw_read();
    let reads = Reads(db);
    let expansions = &vocabulary(db).await?;
    let terms = match request.paging.search.as_deref() {
        None => None,
        Some(text) => {
            let port = &reads;
            let prepared = TextPreparer { port, expansions }.prepare(text).await?;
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

pub async fn set(db: &Pool, slug: &str) -> Result<Answer, Failed> {
    let found = browse_set(&mut Reads(db), slug).await;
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
async fn vocabulary(db: &Pool) -> Result<Vocabulary, Failed> {
    let (key, now) = (format!("{NAME}.{POLICY}"), now());
    let found = rows::all(db, IN_FORCE, &[Bind::Text(&key), Bind::Text(&now)]).await?;
    let value = match found.into_iter().next() {
        None => serde_json::from_str(LAUNCH).map_err(|_| unread())?,
        Some(mut row) => row.remove("value").ok_or_else(unread)?,
    };
    decode_stored_vocabulary(&value)
        .map_err(|_| Failed(format!("the active {key} policy cannot be read")))
}

struct Reads<'a>(&'a Pool);

/// A failure, for a search that wants an error of its reads.
#[derive(Debug)]
struct Unserved(Failed);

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
    let binds: Option<Vec<Bind<'_>>> = bindings
        .iter()
        .zip(&lists)
        .map(|(binding, list)| match binding {
            Binding::Text(text) | Binding::Numeric(text) | Binding::Jsonb(text) => {
                Some(Bind::Text(text))
            }
            Binding::TextArray(_) => Some(Bind::Texts(list)),
            Binding::Bigint(number) => Some(Bind::Whole(*number)),
            _ => None,
        })
        .collect();
    let binds = binds.ok_or_else(|| Failed("a search binds what no read here can".into()))?;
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

impl Reads<'_> {
    async fn of<T: DeserializeOwned>(&self, statement: &Statement) -> Result<Vec<T>, Unserved> {
        let found = bound(self.0, statement.sql(), statement.bindings()).await;
        found.and_then(typed).map_err(Unserved)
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

/// What only a search of its own asks.
fn unasked<T>() -> Result<T, Unserved> {
    Err(Unserved(Failed("no read here asks for facets".into())))
}

impl LexicalQueryPort for Reads<'_> {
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

    async fn structured_hits(&self, _: &Statement) -> Result<Vec<SearchRow>, Unserved> {
        unasked()
    }

    async fn market_summaries(
        &self,
        statement: &Statement,
    ) -> Result<Vec<MarketSummaryRow>, Unserved> {
        self.of(statement).await
    }

    async fn facet_summaries(&self, _: &Statement) -> Result<Vec<FacetSummary>, Unserved> {
        unasked()
    }

    async fn facet_values(
        &self,
        _: &[FacetGroupRead<'_>],
    ) -> Result<Vec<Vec<FacetValueRow>>, Unserved> {
        unasked()
    }

    async fn category_counts(&self, _: &Statement) -> Result<Vec<CategoryCount>, Unserved> {
        unasked()
    }
}

impl ServedSetCodes for Reads<'_> {
    type Error = Failed;

    async fn served_set_codes(&self, statement: &Statement) -> Result<Vec<String>, Failed> {
        let found = bound(self.0, statement.sql(), statement.bindings()).await?;
        found
            .into_iter()
            .map(|row| text_of(row, "set_code"))
            .collect()
    }
}

impl SuggestionRead for Reads<'_> {
    type Error = Failed;

    async fn served_set_codes(&mut self, candidates: &[String]) -> Result<Vec<String>, Failed> {
        let candidates: Vec<&str> = candidates.iter().map(String::as_str).collect();
        let found = rows::all(self.0, SERVED_SET_CODES, &[Bind::Texts(&candidates)]).await?;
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
        typed(rows::all(self.0, SUGGESTIONS, &binds).await?)
    }
}

impl SetBrowseReads for Reads<'_> {
    type Item = SearchRow;
    type Error = Failed;

    async fn lookup_set(&mut self, read: SetLookup<'_>) -> Result<Option<SetRecord>, Failed> {
        let binds = [Bind::Text(read.slug), Bind::Texts(read.type_keys())];
        rows::first(rows::all(self.0, read.statement(), &binds).await?)
    }

    async fn reference_batch(
        &mut self,
        read: ReferenceBatch<'_>,
    ) -> Result<Vec<ReferenceRecord>, Failed> {
        let ids: Vec<&str> = read.ids.iter().map(String::as_str).collect();
        typed(rows::all(self.0, read.statement(), &[Bind::Texts(&ids)]).await?)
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
