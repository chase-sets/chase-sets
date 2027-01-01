//! `Reads` over the platform API's pools. Each statement has a connection of its own, given back before the next.
use crate::{Reads, Rows, Unread};
use chase_sets_event_store::{DbError, Param, Pool, Row, Type, column};

#[derive(Clone, Copy)]
pub struct Pools<'a> {
    pub payments: &'a Pool,
    pub identity: &'a Pool,
}

async fn rows(pool: &Pool, sql: &str, params: &[&str]) -> Result<Rows, DbError> {
    let mut binds: Vec<Param<'_>> = Vec::with_capacity(params.len());
    for own in params {
        binds.push((own, Type::TEXT));
    }
    let found = pool.session().await?.query(sql, &binds).await?;
    let texts = |row: &Row| (0..row.len()).map(|at| column(row, at)).collect();
    found.iter().map(texts).collect()
}

impl Reads for Pools<'_> {
    async fn payments(&mut self, sql: &'static str, params: &[&str]) -> Result<Rows, Unread> {
        let found = rows(self.payments, sql, params).await;
        found.map_err(|error| format!("payments: {error}"))
    }
    async fn identity(&mut self, sql: &'static str, params: &[&str]) -> Result<Rows, Unread> {
        let found = rows(self.identity, sql, params).await;
        found.map_err(|error| format!("identity: {error}"))
    }
}
