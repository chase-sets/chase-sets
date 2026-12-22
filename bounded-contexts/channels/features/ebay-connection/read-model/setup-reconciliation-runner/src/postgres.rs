use crate::{
    CADENCE_SECONDS, CONNECTED, DISCONNECTED, FALLBACK_REVISION, REPLAY, STREAM_PREFIXES, Stop,
    Work, connection_stream, plan,
};
use bytes::BytesMut;
use chase_sets_channels_connection_runner::connected;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
    time,
};
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::{
    Row,
    types::{Format, FromSql, IsNull, Json, ToSql, Type, to_sql_checked},
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(EbaySetup, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(EbaySetup, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(EbaySetup, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(EbaySetup, endpoints, owner, stream).await
}

// The incumbent's statements, byte for byte.
/// The connection's stream, locked against its writer until the page commits.
pub const HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id=$1 FOR UPDATE";
pub const OPENED: &str = "SELECT event_type,payload,tenant_id,for_account_id FROM event_store_events WHERE stream_id=$1 AND stream_version=1";
pub const LATEST: &str =
    "SELECT event_type FROM event_store_events WHERE stream_id=$1 AND stream_version=$2";
pub const FIRST_ACTIVATION: &str = r#"SELECT occurred_at FROM event_store_events
      WHERE stream_id=$1 AND event_type='channels.connection.activated' ORDER BY stream_version LIMIT 1"#;
pub const DISCONNECT: &str = r#"INSERT INTO channels_ebay_setup_lifecycle (connection_id,disconnected) VALUES ($1,true)
            ON CONFLICT (connection_id) DO UPDATE SET disconnected=true WHERE NOT channels_ebay_setup_lifecycle.disconnected"#;
pub const OPEN: &str = "INSERT INTO channels_ebay_setup_lifecycle (connection_id) VALUES ($1) ON CONFLICT DO NOTHING";
pub const RETIRE: &str = r#"UPDATE channels_ebay_setup_cycles SET retired=true,due_at=NULL,lease_id=NULL,lease_until=NULL
      WHERE connection_id=$1 AND NOT retired"#;
pub const GENERATION: &str = "SELECT setup_generation FROM channels_ebay_setup_cycles WHERE connection_id=$1 ORDER BY setup_generation DESC LIMIT 1";
pub const CYCLE: &str = r#"INSERT INTO channels_ebay_setup_cycles (connection_id, setup_generation, account_id, selected_at, policy_revision, due_at, retired)
            SELECT connection_id,$2,$3,$4,$5,
              CASE WHEN NOT (disconnected OR $7) AND first_activated_at IS NOT NULL
                THEN GREATEST(first_activated_at,$4::timestamptz) + $6 * interval '1 second' END,
              disconnected OR $7
              FROM channels_ebay_setup_lifecycle WHERE connection_id=$1
              ON CONFLICT (connection_id, setup_generation) DO NOTHING"#;
pub const ACTIVATE: &str = "UPDATE channels_ebay_setup_lifecycle SET first_activated_at=$2 WHERE connection_id=$1 AND first_activated_at IS NULL";
pub const ARM: &str = r#"UPDATE channels_ebay_setup_cycles SET due_at=GREATEST(selected_at,$2::timestamptz) + $3 * interval '1 second'
            WHERE connection_id=$1 AND NOT retired AND due_at IS NULL
              AND EXISTS (SELECT 1 FROM channels_ebay_setup_lifecycle WHERE connection_id=$1 AND NOT disconnected)"#;

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One value sent in text format, as node-postgres sends every bind, so
/// PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(&'a str);

const ACCEPTED: [Type; 5] = [
    Type::TEXT,
    Type::INT8,
    Type::TIMESTAMPTZ,
    Type::FLOAT8,
    Type::BOOL,
];

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        ACCEPTED.contains(ty)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        out.extend_from_slice(self.0.as_bytes());
        Ok(IsNull::No)
    }
    to_sql_checked!();
}

/// A fact the incumbent's codec refuses quarantines the stream on both sides.
/// One its page read refuses stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data => Error::State,
    }
}

struct EbaySetup;
impl Projection for EbaySetup {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only. The cycles hold the claims and results of the
    // runner that checks a seller's setup, which no fact restores.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(work) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        let id = work.connection();
        let stream = connection_stream(id);
        let Some(connection) = lock(handler, id, &stream).await? else {
            return Ok(());
        };
        if connection.ended {
            query(handler, DISCONNECT, &[id]).await?;
            query(handler, RETIRE, &[id]).await?;
        } else {
            query(handler, OPEN, &[id]).await?;
        }
        match work {
            Work::Selected { generation, .. } => {
                select(handler, id, &connection.account, generation, row).await
            }
            Work::Activated { .. } => activate(handler, id, &stream).await,
            Work::Disconnected { .. } => Ok(()),
        }
    }
}

/// An eBay connection as its own stream records it now, not as the fact did.
struct Connection {
    account: String,
    /// Its latest fact is its disconnection.
    ended: bool,
}

/// `lockSetupConnection`. `None`: no such connection, or not eBay's.
async fn lock(
    handler: &mut Handler<'_>,
    id: &str,
    stream: &str,
) -> Result<Option<Connection>, Error> {
    let rows = query(handler, HEAD, &[stream]).await?;
    let Some(head) = rows.first() else {
        return Ok(None);
    };
    let version = get::<i64>(head, 0)?.to_string();
    let rows = query(handler, OPENED, &[stream]).await?;
    let Some(opened) = rows.first() else {
        return Ok(None);
    };
    if get::<&str>(opened, 0)? != CONNECTED {
        return Ok(None);
    }
    let payload = get::<Json<Value>>(opened, 1)?.0;
    let event = payload
        .as_object()
        .and_then(connected)
        .ok_or(Error::Handler)?;
    if event.connection != id
        || event.provider != "ebay"
        || Some(event.account) != get::<Option<&str>>(opened, 3)?
    {
        return Ok(None);
    }
    let rows = query(handler, LATEST, &[stream, &version]).await?;
    let Some(latest) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Connection {
        account: event.account.to_owned(),
        ended: get::<&str>(latest, 0)? == DISCONNECTED,
    }))
}

/// Opens the selection's cycle, retiring the one before it. A generation older
/// than the latest opens retired; the latest again changes nothing.
async fn select(
    handler: &mut Handler<'_>,
    id: &str,
    account: &str,
    generation: i64,
    row: &Fact,
) -> Result<(), Error> {
    let latest = match query(handler, GENERATION, &[id]).await?.first() {
        Some(row) => get::<i64>(row, 0)?,
        None => 0,
    };
    if latest == generation {
        return Ok(());
    }
    let superseded = latest > generation;
    if !superseded {
        query(handler, RETIRE, &[id]).await?;
    }
    let binds = [
        id,
        &generation.to_string(),
        account,
        &row.occurred_at,
        FALLBACK_REVISION,
        CADENCE_SECONDS,
        if superseded { "true" } else { "false" },
    ];
    query(handler, CYCLE, &binds).await.map(drop)
}

/// Anchors the connection on its first activation and arms the open cycle.
async fn activate(handler: &mut Handler<'_>, id: &str, stream: &str) -> Result<(), Error> {
    let rows = query(handler, FIRST_ACTIVATION, &[stream]).await?;
    let Some(first) = rows.first() else {
        return Ok(());
    };
    let first = date(get(first, 0)?).ok_or(Error::State)?;
    query(handler, ACTIVATE, &[id, &first]).await?;
    query(handler, ARM, &[id, &first, CADENCE_SECONDS])
        .await
        .map(drop)
}

/// The instant of the `Date` node-postgres reads and binds again: whole
/// milliseconds, the rest cut off. `None` before 1970, which no fact is.
fn date(at: SystemTime) -> Option<String> {
    let since = at.duration_since(UNIX_EPOCH).ok()?;
    time::iso(i64::try_from(since.as_millis()).ok()?)
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, column: usize) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::State)
}

/// Runs a statement in the pass's transaction.
async fn query(
    handler: &mut Handler<'_>,
    sql: &'static str,
    values: &[&str],
) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params().len() != values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v)).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_bind_is_sent_as_text() {
        let mut out = BytesMut::new();
        let bind = TextBind("86400");
        assert!(matches!(bind.encode_format(&Type::FLOAT8), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::FLOAT8, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"86400");
        for ty in ACCEPTED {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::INT4, Type::JSONB, Type::TIMESTAMP, Type::TEXT_ARRAY] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_refused_decode_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Data), Error::State));
    }

    #[test]
    fn a_date_keeps_whole_milliseconds() {
        let at = UNIX_EPOCH + Duration::from_micros(1_796_083_200_570_999);
        assert_eq!(date(at).as_deref(), Some("2026-12-01T00:00:00.570Z"));
        assert_eq!(date(UNIX_EPOCH - Duration::from_micros(1)), None);
    }

    /// Every statement is the incumbent's own text.
    #[test]
    fn the_statements_are_the_incumbents() {
        let connection = include_str!("../../setup-reconciliation-connection.ts");
        let projection = include_str!("../../setup-reconciliation-projection.ts");
        for (source, statements) in [
            (connection, &[HEAD, OPENED, LATEST, FIRST_ACTIVATION][..]),
            (
                projection,
                &[
                    DISCONNECT, OPEN, RETIRE, GENERATION, CYCLE, ACTIVATE, ARM,
                ][..],
            ),
        ] {
            let source = source.replace("\r\n", "\n");
            for sql in statements {
                assert_eq!(source.matches(sql).count(), 1, "{sql}");
            }
        }
        // The read this group leaves out belongs to the runner that claims a cycle.
        assert_eq!(connection.matches("SELECT ").count(), 5);
        assert_eq!(projection.matches(".query").count(), 7);
    }
}
