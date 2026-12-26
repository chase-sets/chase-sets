use crate::{
    AUTHORIZATION_STREAM, CHECK_REPLAY, CHECK_TYPES, Group, MIRROR_REPLAY, MIRROR_STREAM, MIRRORED,
    Stop, buyer,
    check::{Charged, charged},
    mirror::{self, Statement},
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Audit, Handler, Projection,
        append::{Context, Decided, now},
    },
    recovery::Reset,
};
use serde_json::json;
use tokio_postgres::{
    Row,
    types::{Format, FromSqlOwned, IsNull, ToSql, Type, to_sql_checked},
};

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Mirror => postgres::run_once(InstrumentMirror, endpoints, owner).await,
        Group::Check => postgres::run_once(InstrumentCheck, endpoints, owner).await,
    }
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Option<Applied>, Error> {
    match group {
        Group::Mirror => postgres::run_fenced(InstrumentMirror, endpoints, owner).await,
        Group::Check => postgres::run_fenced(InstrumentCheck, endpoints, owner).await,
    }
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    match group {
        Group::Mirror => {
            postgres::recover_fenced(InstrumentMirror, endpoints, owner, request).await
        }
        Group::Check => postgres::recover_fenced(InstrumentCheck, endpoints, owner, request).await,
    }
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    match group {
        Group::Mirror => postgres::retry_fenced(InstrumentMirror, endpoints, owner, stream).await,
        Group::Check => postgres::retry_fenced(InstrumentCheck, endpoints, owner, stream).await,
    }
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // build the second.
        Stop::Data | Stop::Bind => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group signals.
pub struct InstrumentMirror;
impl Projection for InstrumentMirror {
    const REPLAY: Replay = MIRROR_REPLAY;
    // context.json: replay-only. A replayed publication is not newer than the
    // copy, so it writes and records nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(snapshot) = mirror::snapshot(row).map_err(stopped)? else {
            return Ok(());
        };
        if run(handler, &snapshot).await? == 0 {
            return Ok(());
        }
        run(handler, &mirror::clear(row).map_err(stopped)?).await?;
        for item in mirror::instruments(row).map_err(stopped)? {
            run(handler, &mirror::instrument(row, &item).map_err(stopped)?).await?;
        }
        // `buyerInstrumentHandoff`: the check reads this fact only once the copy
        // it speaks of has committed with it.
        let buyer = buyer(row).map_err(stopped)?;
        let context = context(handler, buyer).await?;
        let stream = format!("{MIRROR_STREAM}{buyer}");
        let head = first(handler, HEAD, &[&stream]).await?.unwrap_or(0);
        let event = Decided {
            kind: MIRRORED,
            payload: json!({ "buyerAccountId": buyer }),
        };
        handler.append(&context, &stream, head, &[event]).await
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct InstrumentCheck;
impl Projection for InstrumentCheck {
    const REPLAY: Replay = CHECK_REPLAY;
    // context.json: replay-only. A replayed fact checks the authorization as it
    // stands now, and one that has ended is left alone.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if !CHECK_TYPES.contains(&row.kind.as_str()) {
            return Ok(());
        }
        let buyer = buyer(row).map_err(stopped)?;
        let stream = format!("{AUTHORIZATION_STREAM}{buyer}");
        let history = handler.target_stream(&stream).await?;
        // A buyer who never authorized a charge has nothing to check.
        let Some(loaded) = history.last().map(|event| event.version) else {
            return Ok(());
        };
        let charged = charged(&history, buyer).map_err(stopped)?;
        if holds(handler, FOREIGN, &[&stream, &loaded, &buyer]).await? {
            return Err(Error::Handler);
        }
        let Some(charged) = charged else {
            return Ok(());
        };
        let Charged {
            instrument,
            category,
            ..
        } = charged;
        if holds(handler, USABLE, &[&buyer, &instrument, &category, &now()?]).await? {
            return Ok(());
        }
        let context = context(handler, buyer).await?;
        let events = charged
            .end(buyer, loaded)
            .map(|(kind, payload)| Decided { kind, payload });
        handler.append(&context, &stream, loaded, &events).await
    }
}

/// `buyerContext`: the fact's tenant and actor, for the buyer. Its trace is left
/// behind.
async fn context(handler: &Handler<'_>, buyer: &str) -> Result<Context, Error> {
    Ok(Context {
        audit: Audit {
            for_account_id: buyer.to_owned(),
            ..handler.source_audit().await?
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    })
}

/// The version `expectedVersion: "any"` appends after. The head stays locked
/// until this fact commits, so no one moves it meanwhile.
const HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
/// `privateRecord` and `load`: whether a fact of the history read is another
/// account's.
const FOREIGN: &str = "SELECT EXISTS (SELECT FROM event_store_events WHERE stream_id = $1 AND stream_version <= $2 AND for_account_id <> $3)";
/// `isEligibleInstrument` of the method in the category it was authorized in.
/// node-postgres reads a removal time to the millisecond, and an infinite one is
/// no time to JavaScript, so it is never later than now.
const USABLE: &str = "SELECT EXISTS (SELECT FROM marketplace_buyer_payment_instruments WHERE account_id = $1 AND instrument_id = $2 AND category = $3 AND readiness = 'ready' AND checkout_eligible AND (removed_at IS NULL OR (isfinite(removed_at) AND date_trunc('milliseconds', removed_at) > $4::text::timestamptz)))";

/// The first column of the one row a query may return.
async fn first<T: FromSqlOwned>(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Option<T>, Error> {
    let statement = handler.prepare(sql).await?;
    let rows = handler.query(&statement, params).await?;
    let read = |row: &Row| row.try_get(0).map_err(|_| Error::State);
    match rows.as_slice() {
        [] => Ok(None),
        [row] => read(row).map(Some),
        _ => Err(Error::State),
    }
}

async fn holds(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<bool, Error> {
    first(handler, sql, params).await?.ok_or(Error::State)
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::BOOL | Type::INT4 | Type::TIMESTAMPTZ
        )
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

/// Runs one of the mirror's planned writes and returns the rows it changed.
async fn run(handler: &Handler<'_>, planned: &Statement) -> Result<u64, Error> {
    let statement = handler.prepare(planned.sql).await?;
    let types = statement.params();
    if types.len() != planned.values.len() || !types.iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<_> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let params: Vec<_> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&statement, &params).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stop in [Stop::Data, Stop::Bind] {
            assert!(matches!(stopped(stop), Error::State));
        }
    }

    #[test]
    fn the_mirror_signals_and_the_check_reacts() {
        const { assert!(InstrumentMirror::SIGNALS && !InstrumentMirror::REACTION) }
        const { assert!(InstrumentCheck::REACTION && !InstrumentCheck::SIGNALS) }
        assert!(InstrumentMirror::STREAM_PREFIXES.is_empty());
        assert!(InstrumentCheck::STREAM_PREFIXES.is_empty());
    }

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("3"));
        assert!(matches!(bind.encode_format(&Type::INT4), Format::Text));
        assert!(matches!(bind.to_sql(&Type::INT4, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"3");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::JSONB, Type::INT8, Type::TEXT_ARRAY] {
            assert!(!TextBind::accepts(&ty), "{ty}");
        }
    }
}
