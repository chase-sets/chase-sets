//! The statements one transaction has prepared, by their text. A page repeats a handful
//! of them for each of its facts, and preparing one costs a round trip.
//!
//! None outlives its transaction, however that ends: a session behind a pooler may have
//! another server connection for the next one, and a migration may have run in between.
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError},
};
use tokio_postgres::{
    Client, Error, Statement,
    error::{ErrorPosition, SqlState},
    types::{ToSql, Type},
};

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

/// A value and the type of the column it goes to or is compared with.
pub(super) type Typed<'a> = (&'a (dyn ToSql + Sync), Type);

/// A statement a handler is about to send.
pub(super) enum Question {
    Prepared(Statement),
    /// One whose parameters are known to be of these types. It goes to the server together with
    /// them, unnamed, so it takes one round trip, is planned for its own values and leaves
    /// nothing behind on a session that a pooler gives to someone else next.
    Typed(&'static str, Arc<[Type]>),
}

/// A context and the text of a statement on its database.
type Of = (&'static str, &'static str);

/// What PostgreSQL said the parameters of a statement are when a job prepared it. Only texts of the
/// program itself are kept, so there are no more of them than it has.
static TYPES: LazyLock<Mutex<HashMap<Of, Arc<[Type]>>>> = LazyLock::new(Mutex::default);

fn kept() -> MutexGuard<'static, HashMap<Of, Arc<[Type]>>> {
    TYPES.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(super) fn types(of: Of) -> Option<Arc<[Type]>> {
    kept().get(&of).cloned()
}

pub(super) fn learn(of: Of, statement: &Statement) {
    kept().insert(of, statement.params().into());
}

pub(super) fn forget(of: Of) {
    kept().remove(&of);
}

/// Whether PostgreSQL could not read a statement that it could read before, as when a migration
/// changed a column. It then points at a place in the text.
pub(super) fn unread(error: &Error) -> bool {
    let error = error.as_db_error();
    error.is_some_and(|error| is_unread(error.code(), error.position()))
}

fn is_unread(code: &SqlState, at: Option<&ErrorPosition>) -> bool {
    code.code().starts_with("42") && matches!(at, Some(ErrorPosition::Original(_)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_statement_is_unread_only_where_its_own_text_is_at_fault() {
        let own = ErrorPosition::Original(8);
        assert!(is_unread(&SqlState::UNDEFINED_COLUMN, Some(&own)));
        assert!(is_unread(&SqlState::UNDEFINED_FUNCTION, Some(&own)));
        // As the statement of a trigger, a right that is missing and a value that is no number.
        let inner = ErrorPosition::Internal {
            position: 8,
            query: String::new(),
        };
        assert!(!is_unread(&SqlState::UNDEFINED_COLUMN, Some(&inner)));
        assert!(!is_unread(&SqlState::INSUFFICIENT_PRIVILEGE, None));
        let value = &SqlState::INVALID_TEXT_REPRESENTATION;
        assert!(!is_unread(value, Some(&own)));
    }
}
