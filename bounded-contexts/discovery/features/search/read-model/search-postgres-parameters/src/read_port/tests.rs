use std::{
    future::poll_fn,
    io,
    pin::pin,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Context, Poll, Waker},
};

use bytes::BytesMut;
use chase_sets_discovery_search_paging::lexical::{
    LexicalPlan, LexicalReadError, LexicalReadOptions, LexicalRequest, card_variant_column,
    correction::lookup_statement, read_lexical_page,
};
use postgres_types::{FromSql, ToSql};

use super::*;

struct Fixture {
    parameters: [Type; 2],
    columns: [ResultColumn; 3],
    row_count: usize,
    reads: Arc<AtomicUsize>,
}

impl Fixture {
    fn new(parameter: Type, candidates: Type, row_count: usize) -> Self {
        Self {
            parameters: [Type::TEXT, parameter],
            columns: [
                ("literal", Type::BOOL),
                ("prefix", Type::BOOL),
                ("candidates", candidates),
            ]
            .map(|(name, data_type)| ResultColumn {
                name: name.into(),
                data_type,
            }),
            row_count,
            reads: Arc::default(),
        }
    }
}

impl SearchReadCapability for Fixture {
    type Error = io::Error;
    type Read = Self;

    async fn prepare(&self, statement: &Statement) -> Result<Self, io::Error> {
        assert_eq!(statement.sql(), lookup_statement("pika").sql());
        Ok(Self {
            parameters: self.parameters.clone(),
            columns: self.columns.each_ref().map(|column| ResultColumn {
                name: column.name.clone(),
                data_type: column.data_type.clone(),
            }),
            row_count: self.row_count,
            reads: self.reads.clone(),
        })
    }

    fn vector_halfvec(&self) -> Option<&Type> {
        None
    }
}

impl PreparedSearchRead for Fixture {
    type Error = io::Error;
    type Row = [Vec<u8>; 3];

    fn parameter_types(&self) -> &[Type] {
        &self.parameters
    }

    fn result_columns(&self) -> &[ResultColumn] {
        &self.columns
    }

    async fn read(&self, parameters: &[Parameter<'_>]) -> Result<Vec<Self::Row>, io::Error> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        assert_eq!(parameters.len(), 2);
        for (bind, bytes) in parameters.iter().zip([b"pika".as_slice(), b"pika%"]) {
            let mut actual = BytesMut::new();
            let _ = bind.to_sql_checked(&Type::TEXT, &mut actual).unwrap();
            assert_eq!(actual.as_ref(), bytes);
        }
        let mut candidates = BytesMut::new();
        let _ = vec!["pikachu".to_string(), "pichu".to_string()]
            .to_sql_checked(&Type::TEXT_ARRAY, &mut candidates)
            .unwrap();
        Ok(vec![
            [vec![0], vec![1], candidates.to_vec()];
            self.row_count
        ])
    }

    fn cell(&self, row: &Self::Row, position: usize) -> Result<Option<ItemCell>, io::Error> {
        ItemCell::from_sql(&self.columns[position].data_type, &row[position])
            .map(Some)
            .map_err(io::Error::other)
    }
}

fn ready<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("the no-IO fixture must not yield"),
    }
}

#[test]
fn real_correction_plan_is_bound_and_decoded_on_one_prepared_read() {
    let fixture = Fixture::new(Type::TEXT, Type::TEXT_ARRAY, 1);
    let found =
        ready(NativeSearchPort::new(&fixture).correction_terms(&lookup_statement("pika"))).unwrap();
    assert!(!found.literal);
    assert!(found.prefix);
    assert_eq!(found.candidates, ["pikachu", "pichu"]);
    assert_eq!(fixture.reads.load(Ordering::Relaxed), 1);
}

#[test]
fn parameter_and_empty_result_description_drift_refuse_before_reading() {
    let statement = lookup_statement("pika");
    let bad_parameter = Fixture::new(Type::INT4, Type::TEXT_ARRAY, 0);
    let bad_result = Fixture::new(Type::TEXT, Type::TEXT, 0);
    assert!(matches!(
        ready(NativeSearchPort::new(&bad_parameter).correction_terms(&statement)),
        Err(ReadError::Parameters(BindError::Type { index: 2 }))
    ));
    assert!(matches!(
        ready(NativeSearchPort::new(&bad_result).correction_terms(&statement)),
        Err(ReadError::Rows(ItemRowError::Column { index: 2 }))
    ));
    assert_eq!(bad_parameter.reads.load(Ordering::Relaxed), 0);
    assert_eq!(bad_result.reads.load(Ordering::Relaxed), 0);
}

#[test]
fn absent_correction_read_defaults_but_duplicate_rows_do_not() {
    let statement = lookup_statement("pika");
    let missing = Fixture::new(Type::TEXT, Type::TEXT_ARRAY, 0);
    let multiple = Fixture::new(Type::TEXT, Type::TEXT_ARRAY, 2);
    let terms = ready(NativeSearchPort::new(&missing).correction_terms(&statement)).unwrap();
    assert!(!terms.literal && !terms.prefix && terms.candidates.is_empty());
    assert!(matches!(
        ready(NativeSearchPort::new(&multiple).correction_terms(&statement)),
        Err(ReadError::Cardinality)
    ));
    assert_eq!(missing.reads.load(Ordering::Relaxed), 1);
    assert_eq!(multiple.reads.load(Ordering::Relaxed), 1);
}

struct PagingFixture {
    plan: LexicalPlan,
    count_missing: bool,
    started: Arc<AtomicUsize>,
}

struct PagingRead {
    parameters: Vec<Type>,
    columns: Vec<ResultColumn>,
    kind: usize,
    pair_required: bool,
    count_missing: bool,
    started: Arc<AtomicUsize>,
}

impl SearchReadCapability for PagingFixture {
    type Error = io::Error;
    type Read = PagingRead;

    async fn prepare(&self, statement: &Statement) -> Result<PagingRead, io::Error> {
        let (kind, parameters, columns) = if statement.sql() == self.plan.list.sql() {
            assert_eq!(statement.bindings(), self.plan.list.bindings());
            // The printing is a nested select with its own commas and FROM.
            let sql = statement.sql().replacen(
                &card_variant_column("discovery_search_items.catalog_item_id"),
                "card_variant",
                1,
            );
            let projection = sql
                .strip_prefix("SELECT ")
                .unwrap()
                .split_once(" FROM ")
                .unwrap()
                .0;
            let columns = projection
                .split(", ")
                .map(|entry| {
                    let name = entry.rsplit_once(" AS ").map_or(entry, |(_, alias)| alias);
                    let ty = match name {
                        "visible_quantity" => Type::INT4,
                        "updated_at" => Type::TIMESTAMPTZ,
                        "title_i18n" | "subtitle_i18n" | "display_badges" | "description_i18n"
                        | "category_names" | "category_slugs" | "tags" | "image_urls"
                        | "product_asset_sets" | "image_fallback" => Type::JSONB,
                        _ => Type::TEXT,
                    };
                    ResultColumn {
                        name: name.into(),
                        data_type: ty,
                    }
                })
                .collect();
            (1, vec![Type::TEXT, Type::INT8], columns)
        } else {
            let count = self
                .plan
                .count
                .as_ref()
                .expect("unexpected count for this page");
            assert_eq!(statement.sql(), count.sql());
            assert_eq!(statement.bindings(), count.bindings());
            (
                2,
                vec![Type::TEXT],
                vec![ResultColumn {
                    name: "count".into(),
                    data_type: Type::INT8,
                }],
            )
        };
        Ok(PagingRead {
            parameters,
            columns,
            kind,
            pair_required: self.plan.count.is_some(),
            count_missing: self.count_missing,
            started: self.started.clone(),
        })
    }

    fn vector_halfvec(&self) -> Option<&Type> {
        None
    }
}

impl PreparedSearchRead for PagingRead {
    type Error = io::Error;
    type Row = [u8; 8];

    fn parameter_types(&self) -> &[Type] {
        &self.parameters
    }

    fn result_columns(&self) -> &[ResultColumn] {
        &self.columns
    }

    async fn read(&self, parameters: &[Parameter<'_>]) -> Result<Vec<Self::Row>, io::Error> {
        assert_eq!(parameters.len(), self.parameters.len());
        let mut status = BytesMut::new();
        let _ = parameters[0]
            .to_sql_checked(&Type::TEXT, &mut status)
            .unwrap();
        assert_eq!(status.as_ref(), b"active");
        if self.kind == 1 {
            let mut limit = BytesMut::new();
            let _ = parameters[1]
                .to_sql_checked(&Type::INT8, &mut limit)
                .unwrap();
            assert_eq!(limit.as_ref(), &2_i64.to_be_bytes());
        }
        poll_fn(|cx| {
            let started = self.started.fetch_or(self.kind, Ordering::SeqCst) | self.kind;
            if self.pair_required && started != 3 {
                cx.waker().wake_by_ref();
                Poll::Pending
            } else {
                Poll::Ready(())
            }
        })
        .await;
        Ok(if self.kind == 2 && !self.count_missing {
            vec![0_i64.to_be_bytes()]
        } else {
            Vec::new()
        })
    }

    fn cell(&self, row: &Self::Row, position: usize) -> Result<Option<ItemCell>, io::Error> {
        assert_eq!((self.kind, position), (2, 0), "only the count has a row");
        ItemCell::from_sql(&Type::INT8, row)
            .map(Some)
            .map_err(io::Error::other)
    }
}

#[test]
fn native_page_starts_both_reads_and_keeps_zero_missing_and_unrequested_totals_distinct() {
    for (requested, missing) in [(true, false), (true, true), (false, false)] {
        let request: LexicalRequest = serde_json::from_value(serde_json::json!({
            "sort": "newest", "limit": 1, "includeTotal": requested
        }))
        .unwrap();
        let fixture = PagingFixture {
            plan: LexicalPlan::compile_for_rank_transport(
                &request,
                None,
                None,
                false,
                LexicalRankTransport::PostgresText,
            )
            .unwrap(),
            count_missing: missing,
            started: Arc::default(),
        };
        let port = NativeSearchPort::new(&fixture);
        let mut read = pin!(read_lexical_page(
            &port,
            &request,
            None,
            LexicalReadOptions {
                load_market: false,
                load_facets: false,
                ..Default::default()
            },
            str::cmp,
        ));
        let output = (0..4)
            .find_map(
                |_| match read.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
                    Poll::Ready(output) => Some(output),
                    Poll::Pending => None,
                },
            )
            .expect("neither sibling may block the other from starting");
        assert_eq!(
            fixture.started.load(Ordering::Relaxed),
            if requested { 3 } else { 1 }
        );
        if missing {
            assert!(matches!(
                output,
                Err(LexicalReadError::Port(ReadError::Cardinality))
            ));
        } else {
            let page = output.unwrap();
            assert!(page.lexical.items.is_empty());
            assert_eq!(page.lexical.total, requested.then_some(0.0));
            assert!(page.lexical.next_cursor.is_none());
        }
    }
}
