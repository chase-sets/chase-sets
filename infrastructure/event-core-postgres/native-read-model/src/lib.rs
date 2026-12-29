const EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY: i64 = -8_041_932_795_057_830_931;
const DEFAULT_EVENTS_TABLE: &str = "event_store_events";
/// It waits for the appends in progress for at most five seconds, the statement
/// limit most readers run under. New appends queue behind it while it waits, so
/// this is also how long it can hold them up.
const READ_HEAD: &str = r#"WITH patience AS MATERIALIZED (
    SELECT set_config('lock_timeout', '5s', true)
), append_fence AS MATERIALIZED (
    SELECT pg_advisory_xact_lock($1::bigint) FROM patience
)
SELECT COALESCE(
         pg_sequence_last_value(pg_get_serial_sequence($2, 'global_position')::regclass),
         0
       )::text AS head
FROM append_fence"#;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct GapSafeEventStoreHead(i64);

impl GapSafeEventStoreHead {
    pub fn global_position(self) -> i64 {
        self.0
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum ReadEventStoreHeadError<E> {
    Query(E),
    InvalidPosition,
}

/// Use the same exclusive append fence as the incumbent reader. Appenders
/// hold its shared side until commit; the position sequence must use CACHE 1.
/// The executor owns the source connection and runs this as one statement.
///
/// When the wait for the fence runs out the query fails with SQLSTATE 55P03
/// (`lock_not_available`) and nothing was read: the reader tries again later.
/// The limit is local to the statement's transaction, so it never reaches the
/// next user of a pooled connection. A reader inside a longer transaction takes
/// the head in a savepoint and rolls back to it, which releases the fence and
/// restores the transaction's own `lock_timeout`.
pub async fn read_gap_safe_event_store_head<E>(
    query: impl AsyncFnOnce(&'static str, i64, &'static str) -> Result<Option<String>, E>,
) -> Result<GapSafeEventStoreHead, ReadEventStoreHeadError<E>> {
    let head = query(
        READ_HEAD,
        EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY,
        DEFAULT_EVENTS_TABLE,
    )
    .await
    .map_err(ReadEventStoreHeadError::Query)?;
    let Some(head) = head else {
        return Ok(GapSafeEventStoreHead(0));
    };
    let position = head
        .parse::<i64>()
        .ok()
        .filter(|position| *position >= 0 && position.to_string() == head)
        .ok_or(ReadEventStoreHeadError::InvalidPosition)?;
    Ok(GapSafeEventStoreHead(position))
}
mod event_page;

pub use event_page::{
    EventPage, EventPageInput, EventPageParam, EventPageRefusal, EventPageStatement,
};
