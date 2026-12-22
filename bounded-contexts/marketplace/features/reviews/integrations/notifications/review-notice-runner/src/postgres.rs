use crate::{
    EMAIL_SQL, ENQUEUE_SQL, Enqueue, REPLAY, REVIEW_SQL, Review, Role, STREAM_PREFIXES, Stop,
    lookup, plan, subject_role,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{SecondsFormat, Utc};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Source and target are Marketplace's database, control the group lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Notices, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Notices, endpoints, owner).await
}

/// One leased step of the group's replay-only recovery (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Notices, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Notices, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The parameter types PostgreSQL infers for the enqueue, in order. The
/// statement is refused unless the server infers exactly these.
pub const PARAMS: [Type; 15] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::INT8,
    Type::TIMESTAMPTZ,
    Type::TEXT,
    Type::INT4,
    Type::TIMESTAMPTZ,
    Type::TIMESTAMPTZ,
];

/// The review read's columns: the order, the author's role, the subject, the
/// hold and the author's name.
pub const REVIEW_COLUMNS: [Type; 5] = [Type::TEXT, Type::TEXT, Type::TEXT, Type::BOOL, Type::TEXT];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses the position, the attempts and the times exactly as it
/// parses the incumbent's (a malformed time fails on both sides).
#[derive(Debug)]
struct TextBind<'a>(&'a str);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        PARAMS.contains(ty)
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

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or a value this port does not
/// render, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::Unrendered(_) => Error::State,
    }
}

/// The outbox clock's `new Date().toISOString()`.
fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

struct Notices;
impl Projection for Notices {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only, with no owned tables. A replayed delivery
    // upserts the same outbox row, keeping a sent one's message and schedule.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(id) = lookup(row).map_err(stopped)? else {
            return Ok(());
        };
        let Some(review) = read_review(handler, &id).await? else {
            return Ok(());
        };
        let subject = subject_role(&review.author_role).map_err(stopped)?;
        let email = match subject {
            Role::Buyer => read_buyer_email(handler, &review.order_id).await?,
            Role::Seller => None,
        };
        for enqueue in plan(row, &review, subject, email.as_deref(), &now()).map_err(stopped)? {
            run(handler, &enqueue).await?;
        }
        Ok(())
    }
}

/// The revealed review, or `None` where the handler writes nothing: no stored
/// review, or a held one.
async fn read_review(handler: &mut Handler<'_>, id: &str) -> Result<Option<Review>, Error> {
    let stmt = handler.prepare(REVIEW_SQL).await?;
    if stmt.params() != [Type::TEXT]
        || !stmt
            .columns()
            .iter()
            .map(|c| c.type_())
            .eq(REVIEW_COLUMNS.iter())
    {
        return Err(Error::State);
    }
    let rows = handler.query(&stmt, &[&TextBind(id)]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let database = |_| Error::Database;
    if row.try_get(3).map_err(database)? {
        return Ok(None);
    }
    Ok(Some(Review {
        order_id: row.try_get(0).map_err(database)?,
        author_role: row.try_get(1).map_err(database)?,
        subject_account_id: row.try_get(2).map_err(database)?,
        author_display_name: row.try_get(4).map_err(database)?,
    }))
}

/// The email captured with the review's order, or none.
async fn read_buyer_email(handler: &mut Handler<'_>, order: &str) -> Result<Option<String>, Error> {
    let stmt = handler.prepare(EMAIL_SQL).await?;
    if stmt.params() != [Type::TEXT]
        || stmt.columns().len() != 1
        || *stmt.columns()[0].type_() != Type::TEXT
    {
        return Err(Error::State);
    }
    let rows = handler.query(&stmt, &[&TextBind(order)]).await?;
    match rows.first() {
        None => Ok(None),
        Some(row) => row.try_get(0).map_err(|_| Error::Database),
    }
}

async fn run(handler: &mut Handler<'_>, values: &Enqueue) -> Result<u64, Error> {
    let stmt = handler.prepare(ENQUEUE_SQL).await?;
    if stmt.params() != PARAMS {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v)).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text() {
        let mut out = BytesMut::new();
        let bind = TextBind("2026-12-01T00:00:00.000Z");
        assert!(matches!(
            bind.encode_format(&Type::TIMESTAMPTZ),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TIMESTAMPTZ, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"2026-12-01T00:00:00.000Z");
        for ty in &PARAMS {
            assert!(TextBind::accepts(ty));
        }
        for ty in [Type::JSONB, Type::NUMERIC, Type::BOOL, Type::TEXT_ARRAY] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn the_clock_renders_as_to_iso_string() {
        let at = now();
        assert_eq!(at.len(), 24, "{at}");
        assert!(at.ends_with('Z'), "{at}");
        assert_eq!(&at[19..20], ".");
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("reviewId")), Error::Handler));
        for stall in [Stop::Data, Stop::Unrendered("reviewId")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
