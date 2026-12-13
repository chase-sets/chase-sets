use crate::{SEARCH_READS, admission};
use chase_sets_discovery_search_paging::lexical::{
    Statement, StatementKind, semantic::QueryEmbeddingPort, text::TextPreparer,
};
use chase_sets_discovery_search_postgres_parameters::{
    Parameter,
    items::ItemCell,
    read_port::{
        NativeSearchPort, PreparedSearchRead, ReadError, ResultColumn, SearchReadCapability,
    },
};
use chase_sets_discovery_search_request::{ObservedSearch, read_search};
use chase_sets_managed_postgres::ManagedClient;
use std::{
    cmp::Ordering,
    collections::BTreeMap,
    fmt,
    sync::{
        Arc,
        atomic::{AtomicU16, Ordering::Relaxed},
    },
};
use tokio_postgres::{
    Row, Statement as Prepared,
    types::{Kind, ToSql, Type},
};

#[derive(Debug)]
pub enum Error {
    Identity,
    Statement,
    Query,
    Row,
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "item search refused: {self:?}")
    }
}
impl std::error::Error for Error {}

pub struct NativeSearchReader {
    session: Arc<ManagedClient>,
    vector: Option<Type>,
}

impl NativeSearchReader {
    /// The owner polls the managed driver. Expected identity is supplied by
    /// trusted configuration independently of the connection string.
    pub async fn admit(client: ManagedClient, role: &str, database: &str) -> Result<Self, Error> {
        let db = client.client();
        let identity = db
            .query_one(admission::IDENTITY, &[&role, &database])
            .await
            .map_err(|_| Error::Identity)?;
        if !identity
            .try_get::<_, bool>(0)
            .map_err(|_| Error::Identity)?
        {
            return Err(Error::Identity);
        }
        let vector = match db
            .query_opt(admission::VECTOR, &[])
            .await
            .map_err(|_| Error::Identity)?
        {
            None => None,
            Some(row) => {
                let oid: u32 = row.try_get(0).map_err(|_| Error::Identity)?;
                let schema: String = row.try_get(1).map_err(|_| Error::Identity)?;
                let prepared = db.prepare(admission::DESCRIBE_VECTOR).await.ok();
                prepared.as_ref().and_then(|s| match s.params() {
                    [ty] if ty.oid() == oid
                        && ty.schema() == schema
                        && ty.name() == "halfvec"
                        && matches!(ty.kind(), Kind::Simple) =>
                    {
                        Some(ty.clone())
                    }
                    _ => None,
                })
            }
        };
        Ok(Self {
            session: Arc::new(client),
            vector,
        })
    }

    pub async fn read(
        &self,
        query: &str,
        expansions: &BTreeMap<String, String>,
        embedding: Option<&impl QueryEmbeddingPort>,
        collate: impl Fn(&str, &str) -> Ordering + Send + Sync,
    ) -> (ObservedSearch<ReadError<Error>>, Vec<StatementKind>) {
        let cap = Capability {
            reader: self,
            completed: Arc::default(),
        };
        let port = NativeSearchPort::new(&cap);
        let response = read_search(
            query,
            &port,
            &TextPreparer {
                port: &port,
                expansions,
            },
            embedding,
            self.vector.is_some() && embedding.is_some(),
            collate,
        )
        .await;
        let bits = cap.completed.load(Relaxed);
        (
            response,
            SEARCH_READS
                .into_iter()
                .filter(|k| bits & (1 << *k as usize) != 0)
                .collect(),
        )
    }
}

struct Capability<'a> {
    reader: &'a NativeSearchReader,
    completed: Arc<AtomicU16>,
}
struct Read {
    session: Arc<ManagedClient>,
    statement: Prepared,
    columns: Vec<ResultColumn>,
    kind: StatementKind,
    completed: Arc<AtomicU16>,
}

impl SearchReadCapability for Capability<'_> {
    type Error = Error;
    type Read = Read;
    fn vector_halfvec(&self) -> Option<&Type> {
        self.reader.vector.as_ref()
    }
    async fn prepare(&self, stmt: &Statement) -> Result<Read, Error> {
        let kind = stmt
            .kind()
            .filter(|k| SEARCH_READS.contains(k))
            .ok_or(Error::Statement)?;
        if kind == StatementKind::SemanticCandidates && self.reader.vector.is_none() {
            return Err(Error::Statement);
        }
        let statement = self
            .reader
            .session
            .client()
            .prepare(stmt.sql())
            .await
            .map_err(|_| Error::Statement)?;
        let columns = statement
            .columns()
            .iter()
            .map(|col| ResultColumn {
                name: col.name().into(),
                data_type: col.type_().clone(),
            })
            .collect();
        Ok(Read {
            session: self.reader.session.clone(),
            statement,
            columns,
            kind,
            completed: self.completed.clone(),
        })
    }
}
impl PreparedSearchRead for Read {
    type Error = Error;
    type Row = Row;
    fn parameter_types(&self) -> &[Type] {
        self.statement.params()
    }
    fn result_columns(&self) -> &[ResultColumn] {
        &self.columns
    }
    async fn read(&self, params: &[Parameter<'_>]) -> Result<Vec<Row>, Error> {
        let params: Vec<&(dyn ToSql + Sync)> = params.iter().map(|p| p as _).collect();
        let rows = self
            .session
            .client()
            .query(&self.statement, &params)
            .await
            .map_err(|_| Error::Query)?;
        self.completed.fetch_or(1 << self.kind as usize, Relaxed);
        Ok(rows)
    }
    fn cell(&self, row: &Row, position: usize) -> Result<Option<ItemCell>, Error> {
        row.try_get(position).map_err(|_| Error::Row)
    }
}
