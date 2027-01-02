use std::{
    io,
    sync::{Arc, Mutex},
};

use bytes::BytesMut;
use chase_sets_discovery_search_paging::lexical::{
    LexicalPlan, LexicalRequest, Statement, card_variant_column,
};
use chase_sets_discovery_search_postgres_parameters::{
    Parameter, items::ItemCell, read_port::ResultColumn,
};
use chase_sets_discovery_set_browse::{SetBrowseError, browse_set};
use postgres_types::{FromSql, ToSql};
use serde_json::json;

use super::*;

#[derive(Clone, Copy, Eq, PartialEq)]
enum Fault {
    None,
    Missing,
    Duplicate,
    Parameter,
    Column,
    Null,
    Ancestors,
}

#[derive(Clone)]
struct Fixture {
    fault: Fault,
    calls: Arc<Mutex<Vec<&'static str>>>,
}

type WireRow = Vec<Option<Vec<u8>>>;

struct Read {
    fixture: Fixture,
    step: &'static str,
    parameter_types: Vec<Type>,
    parameters: Vec<Vec<u8>>,
    columns: Vec<ResultColumn>,
    rows: Vec<WireRow>,
}

fn wire(value: impl ToSql, ty: &Type) -> Vec<u8> {
    let mut bytes = BytesMut::new();
    value.to_sql_checked(ty, &mut bytes).unwrap();
    bytes.to_vec()
}

fn describe(columns: &[(&str, Type, bool)]) -> Vec<ResultColumn> {
    columns
        .iter()
        .map(|(name, ty, _)| ResultColumn {
            name: (*name).into(),
            data_type: ty.clone(),
        })
        .collect()
}

impl Fixture {
    fn reader(fault: Fault) -> (NativeSetBrowse<Self>, Arc<Mutex<Vec<&'static str>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        (
            NativeSetBrowse::new(Self {
                fault,
                calls: Arc::clone(&calls),
            }),
            calls,
        )
    }
}

impl SearchReadCapability for Fixture {
    type Error = io::Error;
    type Read = Read;

    async fn prepare(&self, statement: &Statement) -> Result<Read, io::Error> {
        let request: LexicalRequest = serde_json::from_str(
            r#"{"limit":60,"includeTotal":true,"status":"active","referenceFilters":[{"typeKey":"set","referenceId":"set-1"}]}"#,
        )
        .unwrap();
        let plan = LexicalPlan::compile(&request, None, None, false).unwrap();
        let filter_types = vec![Type::TEXT, Type::TEXT_ARRAY];
        let filter = vec![
            b"active".to_vec(),
            wire(vec!["3:setset-1"], &Type::TEXT_ARRAY),
        ];
        if statement.sql() == plan.list.sql() {
            assert_eq!(statement.bindings(), plan.list.bindings());
            // The printing is a nested select with its own FROM.
            let printing = card_variant_column("discovery_search_items.catalog_item_id");
            let sql = statement.sql().replacen(&printing, "card_variant", 1);
            let select = sql
                .strip_prefix("SELECT ")
                .unwrap()
                .split_once(" FROM ")
                .unwrap()
                .0;
            let columns = select
                .split(", ")
                .map(|field| {
                    let name = field.rsplit_once(" AS ").map_or(field, |(_, alias)| alias);
                    let data_type = match name {
                        "title_i18n" | "subtitle_i18n" | "display_badges" | "description_i18n"
                        | "category_names" | "category_slugs" | "tags" | "image_urls"
                        | "product_asset_sets" | "image_fallback" => Type::JSONB,
                        "visible_quantity" => Type::INT4,
                        "updated_at" => Type::TIMESTAMPTZ,
                        _ => Type::TEXT,
                    };
                    ResultColumn {
                        name: name.into(),
                        data_type,
                    }
                })
                .collect();
            Ok(Read {
                fixture: self.clone(),
                step: "list",
                parameter_types: [filter_types, vec![Type::INT8]].concat(),
                parameters: [filter, vec![wire(61_i64, &Type::INT8)]].concat(),
                columns,
                rows: vec![],
            })
        } else {
            let count = plan.count.unwrap();
            assert_eq!(statement.sql(), count.sql());
            assert_eq!(statement.bindings(), count.bindings());
            Ok(Read {
                fixture: self.clone(),
                step: "count",
                parameter_types: filter_types,
                parameters: filter,
                columns: describe(&[("count", Type::INT8, false)]),
                rows: vec![vec![Some(wire(0_i64, &Type::INT8))]],
            })
        }
    }

    fn vector_halfvec(&self) -> Option<&Type> {
        None
    }
}

impl SetBrowseReadCapability for Fixture {
    async fn prepare_reference(&self, read: SetBrowseReferenceRead<'_>) -> Result<Read, io::Error> {
        match &read {
            SetBrowseReferenceRead::Lookup(lookup) => {
                assert!(read.sql().contains("record.slug = $1"));
                assert_eq!(lookup.slug, "old-set");
                let mut columns = describe(LOOKUP_COLUMNS);
                let mut types = vec![Type::TEXT, Type::TEXT_ARRAY];
                let mut row = [
                    "set-1",
                    "set",
                    "set-key",
                    "current-set",
                    "The Set",
                    "",
                    "",
                    "",
                    "active",
                    "2026-01-02 00:00:00+00",
                ]
                .map(|value| Some(value.as_bytes().to_vec()))
                .to_vec();
                row[5] = Some(wire(json!({"code":" SE ","card-count":"7"}), &Type::JSONB));
                row[6] = Some(wire(
                    json!({"url":"https://assets.test/logo.webp","width":640,"height":231}),
                    &Type::JSONB,
                ));
                row[7] = None;
                match self.fault {
                    Fault::Parameter => types[0] = Type::INT4,
                    Fault::Column => columns[5].data_type = Type::TEXT,
                    Fault::Null => row[5] = None,
                    _ => {}
                }
                let copies = match self.fault {
                    Fault::Missing | Fault::Column => 0,
                    Fault::Duplicate => 2,
                    _ => 1,
                };
                Ok(Read {
                    fixture: self.clone(),
                    step: "lookup",
                    parameter_types: types,
                    parameters: vec![
                        b"old-set".to_vec(),
                        wire(vec!["set", "expansion"], &Type::TEXT_ARRAY),
                    ],
                    columns,
                    rows: vec![row; copies],
                })
            }
            SetBrowseReferenceRead::Printings(printings) => Ok(Read {
                fixture: self.clone(),
                step: "printings",
                parameter_types: vec![Type::TEXT_ARRAY],
                parameters: vec![wire(printings.tokens().to_vec(), &Type::TEXT_ARRAY)],
                columns: describe(PRINTING_COLUMNS),
                rows: vec![vec![
                    Some(b"first".to_vec()),
                    Some(b"1st Edition".to_vec()),
                    Some(wire(4_i32, &Type::INT4)),
                ]],
            }),
            SetBrowseReferenceRead::Sections(sections) => Ok(Read {
                fixture: self.clone(),
                step: "sections",
                parameter_types: vec![Type::TEXT, Type::TEXT_ARRAY],
                parameters: vec![
                    sections.release_id.as_bytes().to_vec(),
                    wire(vec!["set", "expansion"], &Type::TEXT_ARRAY),
                ],
                columns: describe(SECTION_COLUMNS),
                rows: [("set-1", "The Set", 0_i32), ("part-1", "The Set: Vault", 5)]
                    .map(|(id, name, items)| {
                        let text = [id, id, name].map(|of| Some(of.as_bytes().to_vec()));
                        [text.to_vec(), vec![Some(wire(items, &Type::INT4))]].concat()
                    })
                    .to_vec(),
            }),
            SetBrowseReferenceRead::Ancestors(batch) => {
                assert!(read.sql().contains("WHERE reference_record_id = ANY($1)"));
                let (id, ty, name, relationships) = match batch.ids {
                    [id] if id == "set-1" => (
                        "set-1",
                        "set",
                        "The Set",
                        json!([{"referenceId":"game-1","relationshipType":"parent"}]),
                    ),
                    [id] if id == "game-1" => ("game-1", "product-line", "The Game", json!([])),
                    _ => panic!("unexpected ancestry batch"),
                };
                Ok(Read {
                    fixture: self.clone(),
                    step: if id == "set-1" { "set" } else { "game" },
                    parameter_types: vec![Type::TEXT_ARRAY],
                    parameters: vec![wire(vec![id], &Type::TEXT_ARRAY)],
                    columns: describe(REFERENCE_COLUMNS),
                    rows: vec![vec![
                        Some(id.as_bytes().to_vec()),
                        Some(ty.as_bytes().to_vec()),
                        Some(b"key".to_vec()),
                        Some(name.as_bytes().to_vec()),
                        Some(wire(json!({}), &Type::JSONB)),
                        Some(wire(relationships, &Type::JSONB)),
                        Some(b"active".to_vec()),
                    ]],
                })
            }
        }
    }
}

impl PreparedSearchRead for Read {
    type Error = io::Error;
    type Row = WireRow;

    fn parameter_types(&self) -> &[Type] {
        &self.parameter_types
    }

    fn result_columns(&self) -> &[ResultColumn] {
        &self.columns
    }

    async fn read(&self, parameters: &[Parameter<'_>]) -> Result<Vec<WireRow>, io::Error> {
        assert_eq!(parameters.len(), self.parameters.len());
        for ((bind, ty), expected) in parameters
            .iter()
            .zip(&self.parameter_types)
            .zip(&self.parameters)
        {
            let mut bytes = BytesMut::new();
            bind.to_sql_checked(ty, &mut bytes).unwrap();
            assert_eq!(&bytes[..], expected);
        }
        self.fixture.calls.lock().unwrap().push(self.step);
        if self.fixture.fault == Fault::Ancestors && self.step == "set" {
            return Err(io::Error::other("synthetic ancestor read failed"));
        }
        Ok(self.rows.clone())
    }

    fn cell(&self, row: &WireRow, position: usize) -> Result<Option<ItemCell>, io::Error> {
        row[position]
            .as_deref()
            .map(|raw| ItemCell::from_sql(&self.columns[position].data_type, raw))
            .transpose()
            .map_err(io::Error::other)
    }
}

#[tokio::test]
async fn composes_the_reference_reads_with_the_shared_native_grid() {
    let (mut reader, calls) = Fixture::reader(Fault::None);
    let page = browse_set(&mut reader, "old-set", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(page.slug, "current-set");
    assert_eq!(page.code.as_deref(), Some(" SE "));
    assert_eq!(page.game.as_deref(), Some("The Game"));
    let logo = page.logo.as_ref().unwrap();
    assert_eq!(logo.url, "https://assets.test/logo.webp");
    assert_eq!((logo.width, logo.height), (640, 231));
    assert!(page.symbol.is_none());
    assert_eq!(page.reference_card_count, Some(7));
    assert_eq!(page.item_count, 0);
    assert!(page.items.is_empty());
    assert_eq!(page.editions[0].item_count, 4);
    let section = &page.sections[0];
    assert_eq!((section.name.as_str(), section.item_count), ("Vault", 5));
    assert_eq!(
        *calls.lock().unwrap(),
        [
            "lookup",
            "printings",
            "set",
            "game",
            "sections",
            "list",
            "count"
        ]
    );
}

#[tokio::test]
async fn refuses_parameter_or_empty_result_schema_drift_before_execution() {
    let (mut reader, calls) = Fixture::reader(Fault::Parameter);
    assert!(matches!(
        reader.lookup_set(SetLookup { slug: "old-set" }).await,
        Err(SetBrowseNativeError::Reference(ReadError::Parameters(_)))
    ));
    assert!(calls.lock().unwrap().is_empty());

    let (mut reader, calls) = Fixture::reader(Fault::Column);
    assert!(matches!(
        reader.lookup_set(SetLookup { slug: "old-set" }).await,
        Err(SetBrowseNativeError::Reference(ReadError::Rows(
            ItemRowError::Column { index: 5 }
        )))
    ));
    assert!(calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn distinguishes_a_missing_set_from_duplicate_rows_or_an_illegal_null() {
    let (mut reader, calls) = Fixture::reader(Fault::Missing);
    assert!(
        browse_set(&mut reader, "old-set", None)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(*calls.lock().unwrap(), ["lookup"]);
    let (mut reader, calls) = Fixture::reader(Fault::Duplicate);
    assert!(matches!(
        browse_set(&mut reader, "old-set", None).await,
        Err(SetBrowseError::Read(SetBrowseNativeError::Reference(
            ReadError::Cardinality
        )))
    ));
    assert_eq!(*calls.lock().unwrap(), ["lookup"]);
    let (mut reader, calls) = Fixture::reader(Fault::Null);
    assert!(matches!(
        browse_set(&mut reader, "old-set", None).await,
        Err(SetBrowseError::Read(SetBrowseNativeError::Reference(
            ReadError::Rows(ItemRowError::Value { index: 5 })
        )))
    ));
    assert_eq!(*calls.lock().unwrap(), ["lookup"]);
}

#[tokio::test]
async fn never_falls_through_to_the_grid_after_an_ancestor_read_fails() {
    let (mut reader, calls) = Fixture::reader(Fault::Ancestors);
    assert!(matches!(
        browse_set(&mut reader, "old-set", None).await,
        Err(SetBrowseError::Read(SetBrowseNativeError::Reference(
            ReadError::Backend(_)
        )))
    ));
    assert_eq!(*calls.lock().unwrap(), ["lookup", "printings", "set"]);
}
