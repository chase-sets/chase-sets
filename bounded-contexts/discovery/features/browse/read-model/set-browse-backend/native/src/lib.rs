//! Compose Set Browse with a caller-owned prepared read capability. No
//! connection, grant, TLS choice, or serving selector originates here.

use std::{error::Error, fmt, future::Future};

use chase_sets_discovery_search_paging::{Binding, lexical::SearchRow};
use chase_sets_discovery_search_postgres_parameters::{
    PreparedRows, bind_parameters,
    items::ItemRowError,
    read_port::{NativeSearchPort, PreparedSearchRead, ReadError, SearchReadCapability},
};
use chase_sets_discovery_set_browse::{
    GridResult, PrintingCount, ReferenceBatch, ReferenceRecord, SectionRow, SetBrowseReads,
    SetGrid, SetGridError, SetLookup, SetPrintings, SetRecord, SetSections, read_set_grid,
};
use postgres_types::Type;
use serde::de::DeserializeOwned;
use serde_json::Value;

const LOOKUP_COLUMNS: &[(&str, Type, bool)] = &[
    ("reference_record_id", Type::TEXT, false),
    ("type_key", Type::TEXT, false),
    ("key", Type::TEXT, false),
    ("slug", Type::TEXT, false),
    ("name", Type::TEXT, false),
    ("attributes", Type::JSONB, false),
    ("logo", Type::JSONB, true),
    ("symbol", Type::JSONB, true),
    ("status", Type::TEXT, false),
    ("updated_at", Type::TEXT, false),
];
const REFERENCE_COLUMNS: &[(&str, Type, bool)] = &[
    ("reference_record_id", Type::TEXT, false),
    ("type_key", Type::TEXT, false),
    ("key", Type::TEXT, false),
    ("name", Type::TEXT, false),
    ("attributes", Type::JSONB, false),
    ("relationships", Type::JSONB, false),
    ("status", Type::TEXT, false),
];

const PRINTING_COLUMNS: &[(&str, Type, bool)] = &[
    ("value", Type::TEXT, false),
    ("label", Type::TEXT, false),
    ("items", Type::INT4, false),
];

const SECTION_COLUMNS: &[(&str, Type, bool)] = &[
    ("reference_record_id", Type::TEXT, false),
    ("slug", Type::TEXT, false),
    ("name", Type::TEXT, false),
    ("items", Type::INT4, false),
];

/// Only these four Discovery-owned statements may cross the reference seam.
pub enum SetBrowseReferenceRead<'a> {
    Lookup(SetLookup<'a>),
    Ancestors(ReferenceBatch<'a>),
    Printings(SetPrintings<'a>),
    Sections(SetSections<'a>),
}

impl SetBrowseReferenceRead<'_> {
    pub const fn sql(&self) -> &'static str {
        match self {
            Self::Lookup(read) => read.statement(),
            Self::Ancestors(read) => read.statement(),
            Self::Printings(read) => read.statement(),
            Self::Sections(read) => read.statement(),
        }
    }

    fn bindings(&self) -> Vec<Binding> {
        match self {
            Self::Lookup(read) => vec![
                Binding::Text(read.slug.to_owned()),
                Binding::TextArray(
                    read.type_keys()
                        .iter()
                        .map(|key| (*key).to_owned())
                        .collect(),
                ),
            ],
            Self::Ancestors(read) => vec![Binding::TextArray(read.ids.to_vec())],
            Self::Printings(read) => vec![Binding::TextArray(read.tokens().to_vec())],
            Self::Sections(read) => vec![
                Binding::Text(read.release_id.to_owned()),
                Binding::TextArray(read.type_keys().iter().map(ToString::to_string).collect()),
            ],
        }
    }
}

/// The host implements this on the same capability used by native Search.
/// The four reference statements never widen Search's sealed statement type.
pub trait SetBrowseReadCapability: SearchReadCapability {
    fn prepare_reference(
        &self,
        read: SetBrowseReferenceRead<'_>,
    ) -> impl Future<Output = Result<Self::Read, Self::Error>> + Send;
}

pub struct NativeSetBrowse<C> {
    capability: C,
}

#[derive(Debug)]
pub enum SetBrowseNativeError<E> {
    Reference(ReadError<E>),
    Grid(SetGridError<ReadError<E>>),
}

impl<E> fmt::Display for SetBrowseNativeError<E> {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::Reference(_) => "Set browse reference read failed",
            Self::Grid(_) => "Set browse grid read failed",
        })
    }
}

impl<E: Error + 'static> Error for SetBrowseNativeError<E> {}

impl<C: SetBrowseReadCapability> NativeSetBrowse<C> {
    pub fn new(capability: C) -> Self {
        Self { capability }
    }

    async fn references<R: DeserializeOwned>(
        &self,
        read: SetBrowseReferenceRead<'_>,
        columns: &[(&'static str, Type, bool)],
    ) -> Result<Vec<R>, ReadError<C::Error>> {
        let bindings = read.bindings();
        let prepared = self
            .capability
            .prepare_reference(read)
            .await
            .map_err(ReadError::Backend)?;
        let parameters = bind_parameters(&bindings, prepared.parameter_types(), None)
            .map_err(ReadError::Parameters)?;
        let decoder = PreparedRows::new(
            columns.iter().cloned(),
            prepared
                .result_columns()
                .iter()
                .map(|column| (column.name.as_str(), &column.data_type)),
            decode_reference::<R>,
        )
        .map_err(ReadError::Rows)?;
        let rows = prepared
            .read(&parameters)
            .await
            .map_err(ReadError::Backend)?;
        decoder
            .decode_all(rows, |row, index| prepared.cell(row, index))
            .map_err(ReadError::Rows)
    }
}

fn decode_reference<R: DeserializeOwned>(row: SearchRow) -> Result<R, ItemRowError> {
    serde_json::from_value(Value::Object(row)).map_err(|_| ItemRowError::Content)
}

impl<C: SetBrowseReadCapability + Send> SetBrowseReads for NativeSetBrowse<C> {
    type Item = Value;
    type Error = SetBrowseNativeError<C::Error>;

    async fn lookup_set(&mut self, read: SetLookup<'_>) -> Result<Option<SetRecord>, Self::Error> {
        let mut rows = self
            .references(SetBrowseReferenceRead::Lookup(read), LOOKUP_COLUMNS)
            .await
            .map_err(SetBrowseNativeError::Reference)?;
        if rows.len() > 1 {
            return Err(SetBrowseNativeError::Reference(ReadError::Cardinality));
        }
        Ok(rows.pop())
    }

    async fn reference_batch(
        &mut self,
        read: ReferenceBatch<'_>,
    ) -> Result<Vec<ReferenceRecord>, Self::Error> {
        self.references(SetBrowseReferenceRead::Ancestors(read), REFERENCE_COLUMNS)
            .await
            .map_err(SetBrowseNativeError::Reference)
    }

    async fn set_printings(
        &mut self,
        read: SetPrintings<'_>,
    ) -> Result<Vec<PrintingCount>, Self::Error> {
        self.references(SetBrowseReferenceRead::Printings(read), PRINTING_COLUMNS)
            .await
            .map_err(SetBrowseNativeError::Reference)
    }

    async fn set_sections(
        &mut self,
        read: SetSections<'_>,
    ) -> Result<Vec<SectionRow>, Self::Error> {
        self.references(SetBrowseReferenceRead::Sections(read), SECTION_COLUMNS)
            .await
            .map_err(SetBrowseNativeError::Reference)
    }

    async fn search_grid(&mut self, read: SetGrid<'_>) -> Result<GridResult<Value>, Self::Error> {
        let grid = read_set_grid(&NativeSearchPort::new(&self.capability), read)
            .await
            .map_err(SetBrowseNativeError::Grid)?;
        Ok(GridResult {
            items: grid.items.into_iter().map(Value::Object).collect(),
            total: grid.total,
        })
    }
}

#[cfg(test)]
mod tests;
