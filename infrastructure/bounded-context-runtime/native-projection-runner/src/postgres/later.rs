//! The writes of an open page that wait to be sent together. Each has a statement and its
//! values as they go out, so a handler keeps nothing alive for them.
use super::{Error, lease::together};
use std::cell::{Cell, RefCell};
use std::fmt;
use tokio_postgres::{
    Client, Statement,
    types::{Format, IsNull, ToSql, Type, to_sql_checked},
};

/// How many go out at once, as with the ledger's: few enough that they usually end soon
/// after the time they were given.
const MOST: usize = 50;
/// How many bytes of values wait at most before they are sent.
const MOST_BYTES: usize = 1024 * 1024;

/// A value as PostgreSQL gets it: in its format, or null.
struct Encoded(Format, Option<Vec<u8>>);

impl fmt::Debug for Encoded {
    /// Without the value.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("Encoded").finish_non_exhaustive()
    }
}

impl ToSql for Encoded {
    fn accepts(_: &Type) -> bool {
        true
    }
    fn encode_format(&self, _: &Type) -> Format {
        self.0
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut bytes::BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        Ok(match &self.1 {
            None => IsNull::Yes,
            Some(bytes) => {
                out.extend_from_slice(bytes);
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

struct Write {
    statement: Statement,
    values: Vec<Encoded>,
}

fn encoded(types: &[Type], values: &[&(dyn ToSql + Sync)]) -> Result<Vec<Encoded>, Error> {
    if types.len() != values.len() {
        return Err(Error::State);
    }
    let encode = |(ty, value): (&Type, &&(dyn ToSql + Sync))| {
        let mut out = bytes::BytesMut::new();
        // What `Client::execute` makes of a value it cannot send: nothing that PostgreSQL
        // rejected.
        let null = value.to_sql_checked(ty, &mut out);
        let null = matches!(null.map_err(|_| Error::Database)?, IsNull::Yes);
        Ok(Encoded(
            value.encode_format(ty),
            (!null).then(|| out.to_vec()),
        ))
    };
    types.iter().zip(values).map(encode).collect()
}

#[derive(Default)]
pub(super) struct Later {
    writes: RefCell<Vec<Write>>,
    bytes: Cell<usize>,
    /// Whether one of those sent since the transaction began failed.
    failed: Cell<bool>,
}

impl Later {
    /// Keeps the write for later. True once so many wait that they are to be sent.
    pub(super) fn add(
        &self,
        statement: &Statement,
        values: &[&(dyn ToSql + Sync)],
    ) -> Result<bool, Error> {
        let values = encoded(statement.params(), values)?;
        let bytes = values.iter().filter_map(|value| value.1.as_ref());
        self.bytes
            .set(self.bytes.get() + bytes.map(Vec::len).sum::<usize>());
        let statement = statement.clone();
        let mut writes = self.writes.borrow_mut();
        writes.push(Write { statement, values });
        Ok(writes.len() >= MOST || self.bytes.get() >= MOST_BYTES)
    }

    pub(super) fn is_empty(&self) -> bool {
        self.writes.borrow().is_empty()
    }

    /// Sends them in their order without waiting for the answers in between. Everything is
    /// on its way once this has been polled for the first time, so what is sent after that
    /// runs after them. Which fact a write belongs to that fails is not known here, so the
    /// failure is a passing one, and `failed` says that each fact has to run alone.
    pub(super) async fn send(&self, client: &Client) -> Result<(), Error> {
        let writes = self.take();
        let sent = writes.iter().map(|write| {
            let values: Vec<_> = write.values.iter().map(|v| v as _).collect();
            async move { client.execute(&write.statement, &values).await }
        });
        if together(sent).await.iter().any(Result::is_err) {
            self.failed.set(true);
            return Err(Error::Database);
        }
        Ok(())
    }

    fn take(&self) -> Vec<Write> {
        self.bytes.set(0);
        self.writes.take()
    }

    /// Forgets those that were not sent: their transaction has ended.
    pub(super) fn clear(&self) {
        self.take();
    }

    /// Whether one failed, asked once.
    pub(super) fn failed(&self) -> bool {
        self.failed.take()
    }
}

#[cfg(test)]
#[path = "later_tests.rs"]
mod tests;
