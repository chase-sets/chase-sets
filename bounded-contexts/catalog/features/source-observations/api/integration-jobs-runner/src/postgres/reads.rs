//! What is read here for whoever asks, on a connection of the asker's own.
use chase_sets_projection_runner::postgres::{Error, Handler};
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

/// A worker's claim, or the connection of someone who holds none.
#[allow(async_fn_in_trait)]
pub trait Reads {
    async fn read(
        &self,
        sql: &'static str,
        binds: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<Vec<Row>, Error>;
}

impl Reads for Handler<'_> {
    async fn read(
        &self,
        sql: &'static str,
        binds: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<Vec<Row>, Error> {
        let binds: Vec<_> = binds.iter().map(|(bind, _)| *bind).collect();
        self.rows(sql, &binds).await
    }
}
