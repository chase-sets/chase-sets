//! Bind the Discovery search planner to an already-owned read capability.
//! This module has no PostgreSQL client, login, TLS or endpoint registration.
use std::{error::Error, fmt, future::Future};

use chase_sets_discovery_search_paging::lexical::{
    CategoryCount, FacetGroupRead, FacetSummary, FacetValueRow, LexicalListProjection,
    LexicalQueryPort, LexicalRankTransport, ListRows, MarketSummaryRow, SearchRow, Statement,
    correction::{CorrectionQueryPort, Terms},
    interpretation::CatalogOptionRow,
    recovery::RecoveryQueryPort,
    semantic::SemanticQueryPort,
    text::ServedSetCodes,
};
use futures_util::future::{try_join, try_join_all};
use postgres_types::Type;

use crate::{
    BindError, Parameter, PreparedRows, bind_parameters, hydration,
    items::{ItemCell, ItemListShape, ItemRowError, prepare_items},
};

#[cfg(test)]
mod tests;

pub struct ResultColumn {
    pub name: String,
    pub data_type: Type,
}

fn columns(description: &[ResultColumn]) -> impl Iterator<Item = (&str, &Type)> {
    description
        .iter()
        .map(|column| (column.name.as_str(), &column.data_type))
}

/// The same prepared statement must supply the description and the rows.
/// The owner provides binary cells, SQL cancellation and error recovery.
pub trait PreparedSearchRead: Send + Sync {
    type Error: Error + Send + Sync + 'static;
    type Row: Send;

    fn parameter_types(&self) -> &[Type];
    fn result_columns(&self) -> &[ResultColumn];
    fn read(
        &self,
        parameters: &[Parameter<'_>],
    ) -> impl Future<Output = Result<Vec<Self::Row>, Self::Error>> + Send;
    fn cell(&self, row: &Self::Row, position: usize) -> Result<Option<ItemCell>, Self::Error>;
}

/// Implement only on an explicitly admitted Discovery read capability.
/// The transport owner takes a compiler-authored statement, not request SQL.
pub trait SearchReadCapability: Sync {
    type Error: Error + Send + Sync + 'static;
    type Read: PreparedSearchRead<Error = Self::Error>;

    fn prepare(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Self::Read, Self::Error>> + Send;

    /// Exact type identity resolved from the trusted pgvector extension on
    /// this server. None refuses vector reads, not ordinary lexical reads.
    fn vector_halfvec(&self) -> Option<&Type>;
}

#[derive(Debug)]
pub enum ReadError<E> {
    Backend(E),
    Parameters(BindError),
    Rows(ItemRowError),
    Cardinality,
}

impl<E> fmt::Display for ReadError<E> {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Backend(_) => out.write_str("Discovery search statement read failed"),
            Self::Parameters(error) => write!(out, "{error}"),
            Self::Rows(error) => write!(out, "{error}"),
            Self::Cardinality => out.write_str("Discovery search singleton cardinality changed"),
        }
    }
}

impl<E: Error + Send + Sync + 'static> Error for ReadError<E> {}

pub struct NativeSearchPort<'a, C> {
    capability: &'a C,
}

impl<'a, C: SearchReadCapability> NativeSearchPort<'a, C> {
    pub fn new(capability: &'a C) -> Self {
        Self { capability }
    }

    async fn read<R>(
        &self,
        statement: &Statement,
        result: impl FnOnce(&[ResultColumn]) -> Result<PreparedRows<R>, ItemRowError> + Send,
    ) -> Result<Vec<R>, ReadError<C::Error>> {
        let prepared = self
            .capability
            .prepare(statement)
            .await
            .map_err(ReadError::Backend)?;
        let parameters = bind_parameters(
            statement.bindings(),
            prepared.parameter_types(),
            self.capability.vector_halfvec(),
        )
        .map_err(ReadError::Parameters)?;
        let decoder = result(prepared.result_columns()).map_err(ReadError::Rows)?;
        let rows = prepared
            .read(&parameters)
            .await
            .map_err(ReadError::Backend)?;
        decoder
            .decode_all(rows, |row, index| prepared.cell(row, index))
            .map_err(ReadError::Rows)
    }

    async fn items(
        &self,
        shape: ItemListShape,
        statement: &Statement,
    ) -> Result<Vec<SearchRow>, ReadError<C::Error>> {
        self.read(statement, |description| {
            prepare_items(shape, columns(description))
        })
        .await
    }
}

fn at_most_one<R, E>(mut rows: Vec<R>) -> Result<Option<R>, ReadError<E>> {
    if rows.len() > 1 {
        return Err(ReadError::Cardinality);
    }
    Ok(rows.pop())
}

impl<C: SearchReadCapability> LexicalQueryPort for NativeSearchPort<'_, C> {
    type Error = ReadError<C::Error>;

    fn rank_transport(&self) -> LexicalRankTransport {
        LexicalRankTransport::PostgresText
    }

    fn text_market_price(&self) -> bool {
        true
    }

    async fn list(
        &self,
        projection: LexicalListProjection,
        count: Option<&Statement>,
        list: &Statement,
    ) -> Result<ListRows, Self::Error> {
        let shape = ItemListShape::try_from(projection).map_err(ReadError::Rows)?;
        let items = self.items(shape, list);
        let Some(count) = count else {
            return Ok(ListRows {
                items: items.await?,
                count: None,
            });
        };
        let (items, count) = try_join(
            items,
            self.read(count, |description| {
                hydration::prepare_total(columns(description))
            }),
        )
        .await?;
        Ok(ListRows {
            items,
            count: Some(at_most_one(count)?.ok_or(ReadError::Cardinality)?),
        })
    }

    async fn structured_hits(&self, statement: &Statement) -> Result<Vec<SearchRow>, Self::Error> {
        self.items(ItemListShape::Structured, statement).await
    }

    async fn market_summaries(
        &self,
        statement: &Statement,
    ) -> Result<Vec<MarketSummaryRow>, Self::Error> {
        self.read(statement, |description| {
            hydration::prepare_market_summaries(columns(description))
        })
        .await
    }

    async fn facet_summaries(
        &self,
        statement: &Statement,
    ) -> Result<Vec<FacetSummary>, Self::Error> {
        self.read(statement, |description| {
            hydration::prepare_facet_summaries(columns(description))
        })
        .await
    }

    async fn facet_values(
        &self,
        reads: &[FacetGroupRead<'_>],
    ) -> Result<Vec<Vec<FacetValueRow>>, Self::Error> {
        try_join_all(reads.iter().map(|read| {
            self.read(&read.query.statement, move |description| {
                hydration::prepare_facet_values(read.summary.kind, columns(description))
            })
        }))
        .await
    }

    async fn category_counts(
        &self,
        statement: &Statement,
    ) -> Result<Vec<CategoryCount>, Self::Error> {
        self.read(statement, |description| {
            hydration::prepare_categories(columns(description))
        })
        .await
    }
}

impl<C: SearchReadCapability> CorrectionQueryPort for NativeSearchPort<'_, C> {
    async fn correction_terms(&self, statement: &Statement) -> Result<Terms, Self::Error> {
        let rows = self
            .read(statement, |description| {
                hydration::prepare_correction_terms(columns(description))
            })
            .await?;
        Ok(at_most_one(rows)?.unwrap_or_default())
    }
}

impl<C: SearchReadCapability> RecoveryQueryPort for NativeSearchPort<'_, C> {
    async fn interpretation_options(
        &self,
        statement: &Statement,
    ) -> Result<Vec<CatalogOptionRow>, Self::Error> {
        self.read(statement, |description| {
            hydration::prepare_catalog_options(columns(description))
        })
        .await
    }
}

impl<C: SearchReadCapability> ServedSetCodes for NativeSearchPort<'_, C> {
    type Error = ReadError<C::Error>;

    async fn served_set_codes(&self, statement: &Statement) -> Result<Vec<String>, Self::Error> {
        self.read(statement, |description| {
            hydration::prepare_served_set_codes(columns(description))
        })
        .await
    }
}

impl<C: SearchReadCapability> SemanticQueryPort for NativeSearchPort<'_, C> {
    type Error = ReadError<C::Error>;

    fn text_market_price(&self) -> bool {
        true
    }

    async fn semantic_candidates(
        &self,
        statement: &Statement,
    ) -> Result<Vec<SearchRow>, Self::Error> {
        self.items(ItemListShape::Semantic, statement).await
    }

    async fn market_summaries(
        &self,
        statement: &Statement,
    ) -> Result<Vec<MarketSummaryRow>, Self::Error> {
        LexicalQueryPort::market_summaries(self, statement).await
    }
}
