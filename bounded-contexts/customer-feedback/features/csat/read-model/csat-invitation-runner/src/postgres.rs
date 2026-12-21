use crate::policy::{self, Candidate, Outcome};
use crate::{OWNED_TABLES, REPLAY, STATEMENTS, STREAM_PREFIXES, Statement, Stop, TRUNCATE, plan};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, row::iso_millis},
    recovery::Reset,
};
use chrono::{DateTime, Datelike, Utc};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, Json, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Invitations, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Invitations, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Invitations, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Invitations, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The placeholder types PostgreSQL infers from the two tables and the
/// policy read: text ids, states and references, the boolean redaction
/// switches and consent, the smallint rating, the integer schema version,
/// the bigint stream version, timestamptz times and jsonb decisions,
/// diagnostics and holds.
const ACCEPTED: [Type; 7] = [
    Type::TEXT,
    Type::BOOL,
    Type::INT2,
    Type::INT4,
    Type::INT8,
    Type::TIMESTAMPTZ,
    Type::JSONB,
];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        ACCEPTED.contains(ty)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// A throw in the incumbent handler quarantines the stream on both sides. A
/// row the incumbent's page read refuses itself, or a bind this port does not
/// build, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) => Error::State,
    }
}

struct Invitations;
impl Projection for Invitations {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(planned) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        // The invitation first, then the audit, as the handler awaits them.
        run(handler, &planned.invitation).await?;
        let Some(mut audit) = planned.audit else {
            return Ok(());
        };
        audit.values.push(Some(cutoff(handler).await?));
        run(handler, &audit).await
    }
}

/// `recordPrivacyAudit`'s cutoff: the retention policy resolved now, and
/// `toISOString` of now less its structural audit days.
async fn cutoff(handler: &mut Handler<'_>) -> Result<String, Error> {
    // `Date.now()`: whole milliseconds since the epoch.
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .ok_or(Error::State)?;
    let candidates = query(
        handler,
        policy::ACTIVE_SQL,
        &[Some(policy::POLICY_KEY.to_owned())],
    )
    .await?
    .iter()
    .map(candidate)
    .collect::<Result<Vec<_>, _>>()?;
    let days = match policy::resolve(&candidates, now) {
        Outcome::Value(days) => days,
        Outcome::Throw => return Err(Error::Handler),
        Outcome::Unknown => return Err(Error::State),
    };
    let at = policy::cutoff_ms(now, days);
    DateTime::<Utc>::from_timestamp_millis(at)
        .and_then(iso_millis)
        .ok_or(Error::State)
}

/// One active document: its value and `Date.parse` of each window bound as
/// node-postgres parses them, `None` outside the years read plainly.
fn candidate(row: &Row) -> Result<Candidate, Error> {
    let millis = |at: DateTime<Utc>| {
        (100..=9999)
            .contains(&at.year())
            .then(|| at.timestamp_millis())
    };
    let value = row
        .try_get::<_, Json<serde_json::Value>>(0)
        .map_err(|_| Error::State)?
        .0;
    let from = row
        .try_get::<_, DateTime<Utc>>(1)
        .map_err(|_| Error::State)?;
    let until = row
        .try_get::<_, Option<DateTime<Utc>>>(2)
        .map_err(|_| Error::State)?;
    Ok(Candidate {
        value,
        from_ms: millis(from),
        until_ms: match until {
            None => Some(None),
            Some(until) => millis(until).map(Some),
        },
    })
}

/// Runs a planned statement in the pass's transaction.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
    let count = STATEMENTS
        .iter()
        .find(|(sql, _)| *sql == planned.sql)
        .map(|(_, count)| *count)
        .ok_or(Error::State)?;
    if planned.values.len() != count {
        return Err(Error::State);
    }
    query(handler, planned.sql, &planned.values).await.map(drop)
}

async fn query(
    handler: &mut Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params().len() != values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v.as_deref())).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeDelta;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("inv_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"inv_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in ACCEPTED {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::JSON, Type::TEXT_ARRAY, Type::NUMERIC, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::ArrayBind("invitationId"),
            Stop::ObjectBind("invitationId"),
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn the_cutoff_is_whole_days_before_now() {
        let now = DateTime::parse_from_rfc3339("2026-12-21T10:00:00.123Z")
            .unwrap()
            .with_timezone(&Utc);
        let at = policy::cutoff_ms(now.timestamp_millis(), 2);
        assert_eq!(
            DateTime::<Utc>::from_timestamp_millis(at)
                .and_then(iso_millis)
                .as_deref(),
            Some("2026-12-19T10:00:00.123Z")
        );
        assert_eq!(
            now - TimeDelta::days(2),
            DateTime::<Utc>::from_timestamp_millis(at).unwrap()
        );
    }
}
