//! The event store as an API command uses it: load a stream, decide, and append at the version that
//! was read. Rows, ids, locks and refusals are those of `event-store.ts`, so a stream can be written
//! from either runtime. README.md names what is not here.

mod id;
#[cfg(test)]
mod incumbent_tests;
mod pool;
pub mod room;
mod store;
mod wakes;
mod watch;

pub use id::{create_id, is_id};
pub use pool::{DbError, Limits, Param, Pool, Session, column};
pub use store::{
    Append, AppendIdentified, Context, Expected, Identified, NewEvent, Recorded, StoreError,
    Stored, Trace, append, append_all, append_at, append_identified, fold_stream, now,
    read_recorded, read_stream, read_to_head,
};
pub use tokio_postgres::{
    Client, Row, SimpleQueryRow,
    types::{FromSql, ToSql, Type},
};
pub use watch::{Operation, watch};
