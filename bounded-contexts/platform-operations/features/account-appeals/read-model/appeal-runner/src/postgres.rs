use crate::{
    APPEAL_ID_SQL, Decision, OPERATOR_VERSION_SQL, Plan, REPLAY, SELLER_VERSION_SQL, Statement,
    decide, filed, inserts, plan,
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
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Appeals, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Appeals, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Appeals, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Appeals, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::INT4)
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

struct Appeals;
impl Projection for Appeals {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // A non-object payload the incumbent's page read refuses itself, or a
        // value this port does not render: stall rather than quarantine.
        let Some(planned) = plan(row).map_err(|_| Error::State)? else {
            return Ok(());
        };
        // Every throw quarantines the stream on both sides; the writes before
        // it roll back with the fact.
        match planned {
            Plan::Throw => Err(Error::Handler),
            Plan::File { appeal, data } => {
                if let Some(existing) = version(handler, SELLER_VERSION_SQL, &appeal).await? {
                    return match filed(existing) {
                        Decision::Noop => Ok(()),
                        _ => Err(Error::Handler),
                    };
                }
                let [seller, operator] = inserts(&appeal, &data)
                    .map_err(|_| Error::State)?
                    .ok_or(Error::Handler)?;
                run(handler, &seller).await?;
                run(handler, &operator).await.map(drop)
            }
            Plan::Transition {
                key,
                version: at,
                change,
            } => {
                let resolved = text(handler, APPEAL_ID_SQL, &key).await?;
                let appeal = resolved.unwrap_or(key);
                let seller = version(handler, SELLER_VERSION_SQL, &appeal).await?;
                let operator = version(handler, OPERATOR_VERSION_SQL, &appeal).await?;
                match decide(seller, operator, at) {
                    Decision::Noop => Ok(()),
                    Decision::Throw => Err(Error::Handler),
                    Decision::Apply => {
                        // A lost version barrier throws in the incumbent.
                        for update in change.updates(&appeal, at) {
                            if run(handler, &update).await? != 1 {
                                return Err(Error::Handler);
                            }
                        }
                        Ok(())
                    }
                }
            }
        }
    }
}

/// The first row's only column as `decode` reads it, if there is a row.
async fn first<T>(
    handler: &mut Handler<'_>,
    sql: &'static str,
    key: &str,
    ty: Type,
    decode: impl Fn(&Row) -> Option<T>,
) -> Result<Option<T>, Error> {
    let planned = Statement {
        sql,
        values: vec![Some(key.to_owned())],
    };
    let rows = query(handler, &planned).await?;
    rows.first()
        .map(|row| {
            if row.len() != 1 || *row.columns()[0].type_() != ty {
                return Err(Error::State);
            }
            decode(row).ok_or(Error::State)
        })
        .transpose()
}

/// `projectionVersion`: the stored stream version, if the row exists.
async fn version(
    handler: &mut Handler<'_>,
    sql: &'static str,
    appeal: &str,
) -> Result<Option<i32>, Error> {
    first(handler, sql, appeal, Type::INT4, |row| row.try_get(0).ok()).await
}

/// `projectionAppealId`'s first row, if any.
async fn text(
    handler: &mut Handler<'_>,
    sql: &'static str,
    key: &str,
) -> Result<Option<String>, Error> {
    first(handler, sql, key, Type::TEXT, |row| row.try_get(0).ok()).await
}

async fn prepared(
    handler: &Handler<'_>,
    planned: &Statement,
) -> Result<tokio_postgres::Statement, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    Ok(stmt)
}

fn binds(planned: &Statement) -> Vec<TextBind<'_>> {
    planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect()
}

async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<u64, Error> {
    let stmt = prepared(handler, planned).await?;
    let binds = binds(planned);
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await
}

async fn query(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
    let stmt = prepared(handler, planned).await?;
    let binds = binds(planned);
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("apl_1"));
        assert!(matches!(bind.encode_format(&Type::INT4), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"apl_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::INT4, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::TEXT));
        assert!(TextBind::accepts(&Type::INT4));
        for ty in [Type::JSONB, Type::INT8, Type::TEXT_ARRAY, Type::TIMESTAMPTZ] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
