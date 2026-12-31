//! A step asks some things many times over. It prepares such a statement once, as preparing one costs
//! a question of its own.
use super::{Catalog, Context, Error, Handler, ToSql};
use std::{cell::RefCell, collections::HashMap};
use tokio_postgres::{Row, Statement};

/// PostgreSQL plans a statement for its own values this many times, and later perhaps for any. One
/// that is used more often is prepared again, so that each use has a plan of its own.
const PLANNED: usize = 5;

/// What one transaction has prepared, and how often each was used. None outlives it.
#[derive(Default)]
pub(super) struct Statements(RefCell<HashMap<&'static str, (Statement, usize)>>);

impl Statements {
    fn again(&self, sql: &'static str) -> Option<Statement> {
        let mut kept = self.0.borrow_mut();
        let (statement, used) = kept.get_mut(sql)?;
        *used += 1;
        (*used <= PLANNED).then(|| statement.clone())
    }

    fn keep(&self, sql: &'static str, statement: &Statement) {
        self.0.borrow_mut().insert(sql, (statement.clone(), 1));
    }
}

impl<'a, 'h> Catalog<'a, 'h> {
    pub fn new(handler: &'a mut Handler<'h>, context: &'a Context) -> Self {
        Self {
            handler,
            context,
            statements: Statements::default(),
        }
    }

    async fn statement(&self, sql: &'static str) -> Result<Statement, Error> {
        if let Some(statement) = self.statements.again(sql) {
            return Ok(statement);
        }
        let statement = self.handler.prepare(sql).await?;
        self.statements.keep(sql, &statement);
        Ok(statement)
    }

    pub(super) async fn read(
        &self,
        sql: &'static str,
        binds: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        let statement = self.statement(sql).await?;
        self.handler.query(&statement, binds).await
    }

    pub(super) async fn run(
        &self,
        sql: &'static str,
        binds: &[&(dyn ToSql + Sync)],
    ) -> Result<u64, Error> {
        let statement = self.statement(sql).await?;
        self.handler.execute(&statement, binds).await
    }
}
