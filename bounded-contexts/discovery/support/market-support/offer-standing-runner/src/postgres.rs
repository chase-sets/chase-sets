use crate::{OWNED_TABLES, REPLAY, TRUNCATE};
use chase_sets_discovery_offer_standing::{
    Effect, Event, Failure, StandingTransaction, Timing, project,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        realtime::{self, Patch},
        row::node_row,
    },
    recovery::Reset,
};
use serde_json::Value;
use tokio_postgres::types::{ToSql, Type};

/// Source is Marketplace's event store, target Discovery's database, control
/// the group lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Standing, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Standing, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Standing, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Standing, endpoints, owner, stream).await
}

struct Standing;

impl Projection for Standing {
    const REPLAY: Replay = REPLAY;
    // context.json: the group resets by truncating its owned table. The
    // realtime outbox is not owned: a replay rewrites the same rows (keyed by
    // position and patch key) and sends their wake hints again, as the
    // incumbent's rebuild does.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let event = Event {
            event_type: row.kind.clone(),
            // The incumbent binds the stream version to an integer column.
            stream_version: i32::try_from(row.version).map_err(|_| Error::State)?,
            global_position: row.position.to_string(),
            timing: Timing {
                recorded_at: row.recorded_at.clone(),
            },
            data: row.payload.clone(),
        };
        let mut tx = Transaction {
            handler,
            position: row.position,
        };
        project(&mut tx, &event)
            .await
            .map_err(|failure| match failure {
                // A fact or row this port does not decode, which the incumbent may
                // apply: stall the group rather than quarantine the stream.
                Failure::InvalidEvent | Failure::InvalidRow | Failure::InvalidPage => Error::State,
                Failure::Transaction(error) => error,
            })
    }
}

struct Transaction<'h, 'a> {
    handler: &'h Handler<'a>,
    position: i64,
}

impl Transaction<'_, '_> {
    /// Prepares an incumbent statement and checks the types the server
    /// inferred for it against the binds the incumbent sends.
    async fn statement(
        &self,
        sql: &'static str,
        types: &[Type],
    ) -> Result<tokio_postgres::Statement, Error> {
        let stmt = self.handler.prepare(sql).await?;
        if stmt.params() != types {
            return Err(Error::State);
        }
        Ok(stmt)
    }
}

impl StandingTransaction for Transaction<'_, '_> {
    type Error = Error;

    async fn update(
        &mut self,
        sql: &'static str,
        account: &str,
        away: bool,
        version: i32,
    ) -> Result<bool, Error> {
        let stmt = self
            .statement(sql, &[Type::TEXT, Type::BOOL, Type::INT4])
            .await?;
        let params: [&(dyn ToSql + Sync); 3] = [&account, &away, &version];
        Ok(!self.handler.query(&stmt, &params).await?.is_empty())
    }

    async fn submitted_after(
        &mut self,
        sql: &'static str,
        account: &str,
        cursor: &str,
    ) -> Result<Vec<String>, Error> {
        let stmt = self.statement(sql, &[Type::TEXT, Type::TEXT]).await?;
        self.handler
            .query(&stmt, &[&account, &cursor])
            .await?
            .iter()
            .map(|row| row.try_get::<_, String>(0).map_err(|_| Error::State))
            .collect()
    }

    async fn load(&mut self, sql: &'static str, offer_id: &str) -> Result<Option<Value>, Error> {
        let stmt = self.statement(sql, &[Type::TEXT]).await?;
        match self.handler.query(&stmt, &[&offer_id]).await?.as_slice() {
            [] => Ok(None),
            [row] => Ok(Some(Value::Object(node_row(row)?))),
            _ => Err(Error::State),
        }
    }

    async fn record(&mut self, effect: Effect<'_>) -> Result<(), Error> {
        if effect.source_global_position != self.position.to_string() {
            return Err(Error::State);
        }
        let topics = effect.patch["topics"]
            .as_array()
            .and_then(|topics| {
                topics
                    .iter()
                    .map(|t| t.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
            })
            .ok_or(Error::State)?;
        realtime::record(
            self.handler,
            &Patch {
                source_global_position: self.position,
                projection_name: effect.projection_name,
                patch_key: &effect.patch_key,
                topics: &topics,
                recorded_at: effect.recorded_at,
                patch: &effect.patch,
            },
        )
        .await
    }
}
