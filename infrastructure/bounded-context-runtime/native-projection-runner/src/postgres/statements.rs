//! The statements one transaction has prepared, by their text. A page repeats a handful
//! of them for each of its facts, and preparing one costs a round trip.
//!
//! None outlives its transaction, however that ends: a session behind a pooler may have
//! another server connection for the next one, and a migration may have run in between.
use std::{cell::RefCell, collections::HashMap};
use tokio_postgres::{Client, Error, Statement};

/// More than any handler repeats. A text beyond it is prepared again for each use.
const MOST: usize = 64;

/// What a transaction adds to its settings, so that a statement used often is planned for
/// its own values each time, as one that is prepared for one use is.
pub(super) const PLANS: &str = "SET LOCAL plan_cache_mode=force_custom_plan";

/// Only a text of the program itself is kept, never one put together while it runs.
#[derive(Default)]
pub(super) struct Statements(RefCell<HashMap<&'static str, Statement>>);

impl Statements {
    pub(super) async fn prepare(
        &self,
        client: &Client,
        sql: &'static str,
    ) -> Result<Statement, Error> {
        let kept = self.0.borrow().get(sql).cloned();
        if let Some(statement) = kept {
            return Ok(statement);
        }
        let statement = client.prepare(sql).await?;
        let mut kept = self.0.borrow_mut();
        if kept.len() < MOST {
            kept.insert(sql, statement.clone());
        }
        Ok(statement)
    }

    /// Closes them on the server too, without waiting for its answer.
    pub(super) fn close(&self) {
        self.0.borrow_mut().clear();
    }
}
