use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    future::Future,
    io::{self, BufReader, BufWriter},
    pin::pin,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_search_paging::{
    Binding, CursorState,
    lexical::{
        CategoryCount, FacetGroupRead, FacetKind, FacetSummary, FacetValueRow, InitialRetrieval,
        InitialRetrievalMode, LexicalListProjection, LexicalQueryPort, LexicalRankTransport,
        LexicalReadError, LexicalReadOptions, LexicalRequest, LexicalRows, ListRows,
        MarketSummaryRow, SearchPage, SearchRow, SearchTerms, Statement,
        correction::{Budget, CorrectionQueryPort, PreparedToken, Terms, read_corrected_page},
        interpretation::{CatalogOptionRow, PreparedWord},
        read_initial_page, read_lexical_page, read_structured_page,
        recovery::{
            AppliedInterpretation, PreparedRemainder, RecoveredMode, RecoveryInput,
            RecoveryQueryPort, RecoveryText, try_recover_page,
        },
        retrieve::{RetrievalMode, SearchOptions, retrieve_search},
        semantic::{QueryEmbeddingPort, SemanticQueryPort},
        text::{ServedSetCodes, TextPreparer},
    },
};
use chase_sets_discovery_search_request::{SearchObservation, SearchResponse, read_search};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    request: LexicalRequest,
    mode: Mode,
    raw_query: Option<String>,
    terms: Option<SearchTerms>,
    protected_query: Option<String>,
    load_market: bool,
    load_facets: bool,
    collation: HashMap<String, usize>,
    correction: Option<CorrectionFixture>,
    recovery: Option<RecoveryFixture>,
    hybrid: Option<HybridFixture>,
    failure: Option<String>,
    #[serde(default)]
    postgres_text_rank: bool,
    #[serde(default)]
    postgres_text_market_price: bool,
    rows: Responses,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Http,
    Initial,
    Lexical,
    Structured,
    Correction,
    Recovery,
    Hybrid,
}

#[derive(Deserialize)]
struct HybridFixture {
    vector: Vec<f64>,
    vocabulary: Vec<CatalogOptionRow>,
    interpreted: bool,
}

#[derive(Deserialize)]
struct RecoveryFixture {
    fresh: bool,
    interpreted: bool,
    words: Vec<PreparedWord>,
    vocabulary: Option<Vec<CatalogOptionRow>>,
    remainder: Option<RemainderFixture>,
}

#[derive(Deserialize)]
struct RemainderFixture {
    query: String,
    terms: SearchTerms,
    tokens: Vec<PreparedToken>,
}

#[derive(Deserialize)]
struct CorrectionFixture {
    tokens: Vec<PreparedToken>,
    expressions: HashMap<String, [String; 2]>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Responses {
    list: Vec<SearchRow>,
    #[serde(default)]
    point: Vec<SearchRow>,
    #[serde(default)]
    semantic: Vec<SearchRow>,
    #[serde(default)]
    set_codes: Vec<String>,
    #[serde(default)]
    correction_terms: HashMap<String, Terms>,
    recovery_lists: Option<VecDeque<Vec<SearchRow>>>,
    count: Option<String>,
    market: Vec<MarketSummaryRow>,
    facet_summaries: Vec<FacetSummary>,
    facet_values: Vec<GroupRows>,
    categories: Vec<CategoryCount>,
}

#[derive(Deserialize)]
struct GroupRows {
    kind: FacetKind,
    id: String,
    rows: Vec<FacetValueRow>,
}

#[derive(Serialize)]
struct Read {
    phase: &'static str,
    statement: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    trace: Vec<Read>,
    page: Option<SearchPage>,
    initial: Option<InitialMetadata>,
    recovery: Option<RecoveryMetadata>,
    hybrid: Option<HybridMetadata>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response: Option<SearchResponse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    observation: Option<SearchObservation>,
    recovery_events: Vec<String>,
    observations: Vec<bool>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitialMetadata {
    retrieval_mode: InitialRetrievalMode,
    lexical_count: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryMetadata {
    retrieval_mode: RecoveredMode,
    lexical_count: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    interpretation: Option<AppliedInterpretation>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HybridMetadata {
    retrieval_mode: RetrievalMode,
    lexical_count: Option<f64>,
    cursor_state: CursorState,
    #[serde(skip_serializing_if = "Option::is_none")]
    interpretation: Option<AppliedInterpretation>,
}

struct FixturePort {
    rows: Mutex<Responses>,
    postgres_text_rank: bool,
    postgres_text_market_price: bool,
    trace: Mutex<Vec<Read>>,
    failure: Option<String>,
    vocabulary: Mutex<Option<Vec<CatalogOptionRow>>>,
    recovery_events: Mutex<Vec<String>>,
    embedding: Mutex<Option<Vec<f64>>>,
}

impl QueryEmbeddingPort for FixturePort {
    type Error = io::Error;

    async fn query_embedding(&self, query: &str) -> io::Result<Vec<f64>> {
        self.recovery_events
            .lock()
            .unwrap()
            .push(format!("embedding:{query}"));
        self.embedding
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| io::Error::other("unexpected embedding read"))
    }
}

impl ServedSetCodes for FixturePort {
    type Error = io::Error;

    async fn served_set_codes(&self, statement: &Statement) -> io::Result<Vec<String>> {
        self.read("set-code", statement)?;
        Ok(self.rows.lock().unwrap().set_codes.clone())
    }
}

impl SemanticQueryPort for FixturePort {
    type Error = io::Error;

    fn text_market_price(&self) -> bool {
        self.postgres_text_market_price
    }

    async fn semantic_candidates(&self, statement: &Statement) -> io::Result<Vec<SearchRow>> {
        self.read("vector", statement)?;
        Ok(std::mem::take(&mut self.rows.lock().unwrap().semantic))
    }

    async fn market_summaries(&self, statement: &Statement) -> io::Result<Vec<MarketSummaryRow>> {
        LexicalQueryPort::market_summaries(self, statement).await
    }
}

impl FixturePort {
    fn read(&self, phase: &'static str, statement: &Statement) -> io::Result<()> {
        self.trace.lock().unwrap().push(Read {
            phase,
            statement: serde_json::to_value(statement)?,
        });
        if self.failure.as_deref() == Some(phase) {
            return Err(io::Error::other(format!("fixture {phase} refusal")));
        }
        Ok(())
    }
}

impl CorrectionQueryPort for FixturePort {
    async fn correction_terms(&self, statement: &Statement) -> io::Result<Terms> {
        self.read("term", statement)?;
        let Some(Binding::Text(key)) = statement.bindings().first() else {
            return Err(io::Error::other("expected one bound correction key"));
        };
        Ok(self
            .rows
            .lock()
            .unwrap()
            .correction_terms
            .remove(key)
            .unwrap_or_default())
    }
}

impl RecoveryQueryPort for FixturePort {
    async fn interpretation_options(
        &self,
        statement: &Statement,
    ) -> io::Result<Vec<CatalogOptionRow>> {
        self.recovery_events
            .lock()
            .unwrap()
            .push("vocabulary".into());
        self.read("vocabulary", statement)?;
        self.vocabulary
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| io::Error::other("unexpected vocabulary read"))
    }
}

struct FixtureText<'a> {
    remainder: Mutex<Option<RemainderFixture>>,
    expressions: &'a HashMap<String, [String; 2]>,
    events: &'a Mutex<Vec<String>>,
}

impl RecoveryText<io::Error> for FixtureText<'_> {
    async fn prepare_remainder(&self, query: &str) -> io::Result<PreparedRemainder> {
        self.events
            .lock()
            .unwrap()
            .push(format!("remainder:{query}"));
        let input = self
            .remainder
            .lock()
            .unwrap()
            .take()
            .filter(|input| input.query == query)
            .ok_or_else(|| io::Error::other("unexpected remainder"))?;
        Ok(PreparedRemainder {
            terms: input.terms,
            tokens: input.tokens,
        })
    }

    fn correction_expression(&self, value: &str, simple: bool) -> String {
        self.expressions[value][usize::from(simple)].clone()
    }
}

impl LexicalQueryPort for FixturePort {
    type Error = io::Error;

    fn rank_transport(&self) -> LexicalRankTransport {
        if self.postgres_text_rank {
            LexicalRankTransport::PostgresText
        } else {
            LexicalRankTransport::Incumbent
        }
    }

    fn text_market_price(&self) -> bool {
        self.postgres_text_market_price
    }

    async fn list(
        &self,
        _: LexicalListProjection,
        count: Option<&Statement>,
        list: &Statement,
    ) -> io::Result<ListRows> {
        if let Some(count) = count {
            self.read("count", count)?;
        }
        self.read("list", list)?;
        let mut rows = self.rows.lock().unwrap();
        Ok(ListRows {
            items: if let Some(recovery) = rows.recovery_lists.as_mut() {
                recovery
                    .pop_front()
                    .ok_or_else(|| io::Error::other("unexpected recovery list"))?
            } else {
                std::mem::take(&mut rows.list)
            },
            count: count.and_then(|_| rows.count.take()),
        })
    }

    async fn structured_hits(&self, statement: &Statement) -> io::Result<Vec<SearchRow>> {
        self.read("point", statement)?;
        Ok(std::mem::take(&mut self.rows.lock().unwrap().point))
    }

    async fn market_summaries(&self, statement: &Statement) -> io::Result<Vec<MarketSummaryRow>> {
        self.read("market", statement)?;
        Ok(std::mem::take(&mut self.rows.lock().unwrap().market))
    }

    async fn facet_summaries(&self, statement: &Statement) -> io::Result<Vec<FacetSummary>> {
        self.read("facet-summary", statement)?;
        Ok(std::mem::take(
            &mut self.rows.lock().unwrap().facet_summaries,
        ))
    }

    async fn facet_values(
        &self,
        reads: &[FacetGroupRead<'_>],
    ) -> io::Result<Vec<Vec<FacetValueRow>>> {
        reads
            .iter()
            .map(|read| {
                self.read("facet-value", &read.query.statement)?;
                let mut input = self.rows.lock().unwrap();
                let group = input
                    .facet_values
                    .iter_mut()
                    .find(|group| group.kind == read.summary.kind && group.id == read.summary.id)
                    .ok_or_else(|| io::Error::other("unexpected facet group"))?;
                Ok(std::mem::take(&mut group.rows))
            })
            .collect()
    }

    async fn category_counts(&self, statement: &Statement) -> io::Result<Vec<CategoryCount>> {
        self.read("categories", statement)?;
        Ok(std::mem::take(&mut self.rows.lock().unwrap().categories))
    }
}

fn ready<T>(future: impl Future<Output = T>) -> T {
    let mut pinned = pin!(future);
    match pinned
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("recording fixture unexpectedly blocked"),
    }
}

fn run(mut input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    let (embedding, hybrid_vocabulary, interpreted) = input
        .hybrid
        .map(|fixture| {
            (
                Some(fixture.vector),
                Some(fixture.vocabulary),
                fixture.interpreted,
            )
        })
        .unwrap_or_default();
    let port = FixturePort {
        rows: Mutex::new(input.rows),
        postgres_text_rank: input.postgres_text_rank,
        postgres_text_market_price: input.postgres_text_market_price,
        trace: Mutex::new(Vec::new()),
        failure: input.failure,
        vocabulary: Mutex::new(
            input
                .recovery
                .as_mut()
                .and_then(|fixture| fixture.vocabulary.take())
                .or(hybrid_vocabulary),
        ),
        recovery_events: Mutex::default(),
        embedding: Mutex::new(embedding),
    };
    let collate = |a: &str, b: &str| input.collation[a].cmp(&input.collation[b]);
    let options = LexicalReadOptions {
        protected_query: input.protected_query.as_deref(),
        load_market: input.load_market,
        load_facets: input.load_facets,
    };
    let mut observations = Vec::new();
    let mut hybrid = None;
    let mut response = None;
    let mut observation = None;
    let result = match input.mode {
        Mode::Http => {
            let query = input
                .raw_query
                .as_deref()
                .ok_or("missing raw query fixture")?;
            let text = TextPreparer {
                port: &port,
                expansions: &BTreeMap::new(),
            };
            let result = ready(read_search(
                query,
                &port,
                &text,
                None::<&FixturePort>,
                false,
                collate,
            ));
            observation = result.observation;
            observations.extend(observation.as_ref().and_then(|signal| signal.lexical_zero));
            result.response.map(|result| {
                response = Some(result);
                (None, None, None)
            })
        }
        Mode::Hybrid => {
            let text = TextPreparer {
                port: &port,
                expansions: &BTreeMap::new(),
            };
            ready(retrieve_search(
                &port,
                &text,
                Some(&port),
                &input.request,
                SearchOptions {
                    interpreted,
                    rescue_enabled: true,
                },
                collate,
                |zero| observations.push(zero),
            ))
            .map(|result| {
                hybrid = Some(HybridMetadata {
                    retrieval_mode: result.retrieval_mode,
                    lexical_count: result.lexical_count,
                    cursor_state: result.cursor_state,
                    interpretation: result.interpretation,
                });
                (Some(result.page), None, None)
            })
        }
        Mode::Recovery => {
            let recovery = input.recovery.ok_or("missing recovery fixture")?;
            let correction = input.correction.ok_or("missing correction fixture")?;
            let text = FixtureText {
                remainder: Mutex::new(recovery.remainder),
                expressions: &correction.expressions,
                events: &port.recovery_events,
            };
            let initial = InitialRetrieval {
                page: SearchPage {
                    lexical: LexicalRows {
                        items: vec![],
                        category_counts: vec![],
                        total: None,
                        next_cursor: None,
                    },
                    facets: vec![],
                },
                retrieval_mode: InitialRetrievalMode::Lexical,
                lexical_count: None,
            };
            ready(try_recover_page(
                &port,
                &text,
                RecoveryInput {
                    request: &input.request,
                    fresh: recovery.fresh,
                    interpreted: recovery.interpreted,
                    words: &recovery.words,
                    tokens: &correction.tokens,
                    expansions: &BTreeMap::new(),
                },
                &initial,
                collate,
            ))
            .map(|page| match page {
                None => (None, None, None),
                Some(page) => (
                    Some(page.page),
                    None,
                    Some(RecoveryMetadata {
                        retrieval_mode: page.retrieval_mode,
                        lexical_count: page.lexical_count,
                        interpretation: page.interpretation,
                    }),
                ),
            })
        }
        Mode::Correction => {
            let fixture = input.correction.ok_or("missing correction fixture")?;
            ready(read_corrected_page(
                &port,
                &input.request,
                &fixture.tokens,
                &BTreeMap::new(),
                &mut Budget::default(),
                |value, simple| fixture.expressions[value][usize::from(simple)].clone(),
            ))
            .map(|page| (page, None, None))
        }
        Mode::Structured => ready(read_structured_page(
            &port,
            &input.request,
            input.load_market,
            collate,
        ))
        .map(|page| (page, None, None)),
        Mode::Lexical => ready(read_lexical_page(
            &port,
            &input.request,
            input.terms.as_ref(),
            options,
            collate,
        ))
        .map(|page| (Some(page), None, None)),
        Mode::Initial => ready(read_initial_page(
            &port,
            &input.request,
            input.terms.as_ref(),
            options,
            collate,
            |zero| observations.push(zero),
        ))
        .map(|result| {
            (
                Some(result.page),
                Some(InitialMetadata {
                    retrieval_mode: result.retrieval_mode,
                    lexical_count: result.lexical_count,
                }),
                None,
            )
        }),
    };
    let (page, initial, recovery, error) = match result {
        Ok((page, initial, recovery)) => (page, initial, recovery, None),
        Err(LexicalReadError::Port(error)) => (None, None, None, Some(error.to_string())),
        Err(error) => return Err(error.into()),
    };
    Ok(Output {
        trace: port.trace.into_inner()?,
        page,
        initial,
        recovery,
        hybrid,
        response,
        observation,
        recovery_events: port.recovery_events.into_inner()?,
        observations,
        error,
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let output = inputs.into_iter().map(run).collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &output)?;
    Ok(())
}
