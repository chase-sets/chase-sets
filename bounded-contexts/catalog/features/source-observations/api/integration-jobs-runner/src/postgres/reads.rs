//! What is read and stored here for whoever asks, on a connection of the asker's own.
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

/// The same with an open transaction, which its caller ends.
#[allow(async_fn_in_trait)]
pub trait Writes: Reads {
    /// How many rows it changed.
    async fn change(
        &self,
        sql: &'static str,
        binds: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<u64, Error>;

    /// A new id, as `createId` makes one.
    async fn mint(&self, prefix: &'static str) -> Result<String, Error>;
}

impl Writes for Handler<'_> {
    async fn change(
        &self,
        sql: &'static str,
        binds: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<u64, Error> {
        let binds: Vec<_> = binds.iter().map(|(bind, _)| *bind).collect();
        self.run(sql, &binds).await
    }

    async fn mint(&self, prefix: &'static str) -> Result<String, Error> {
        Handler::mint(self, prefix).await
    }
}

/// Binds that are all texts.
pub fn texts<'a, const N: usize>(
    binds: [&'a (dyn ToSql + Sync); N],
) -> [(&'a (dyn ToSql + Sync), Type); N] {
    binds.map(|bind| (bind, Type::TEXT))
}
