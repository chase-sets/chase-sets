use crate::{LINK_OWNER_SQL, REPLAY, Statement, Step, Stop, conflict_signal, lookup_writes, plan};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, notes,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use serde_json::Value;
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(AuthUsers, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(AuthUsers, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(AuthUsers, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(AuthUsers, endpoints, owner, stream).await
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
            Type::TEXT | Type::TIMESTAMPTZ | Type::BOOL | Type::JSONB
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

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent stalls on itself (a non-object payload) or applies in a form
/// this port does not build stalls the group rather than quarantine.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data
        | Stop::ArrayBind(_)
        | Stop::ObjectBind(_)
        | Stop::Shape(_)
        | Stop::Stored(_) => Error::State,
    }
}

struct AuthUsers;
impl Projection for AuthUsers {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let steps = match plan(row) {
            Ok(Some(steps)) => steps,
            Ok(None) => return Ok(()),
            Err(stop) => return Err(stopped(stop)),
        };
        for step in steps {
            match step {
                Step::Write(statement) => {
                    run(handler, &statement).await?;
                }
                Step::Contacts {
                    update,
                    user_id,
                    recorded_at,
                } => {
                    // `updated.rows[0]?.contact_methods ?? []`.
                    let methods = match run(handler, &update).await?.first() {
                        Some(row) => row
                            .try_get::<_, Option<Value>>("contact_methods")
                            .map_err(|_| Error::State)?,
                        None => None,
                    };
                    let methods = match methods {
                        None | Some(Value::Null) => Vec::new(),
                        Some(Value::Array(items)) => items,
                        // Both updates always return an array.
                        Some(_) => return Err(stopped(Stop::Stored("contact_methods"))),
                    };
                    for statement in
                        lookup_writes(&user_id, &methods, &recorded_at).map_err(stopped)?
                    {
                        run(handler, &statement).await?;
                    }
                }
                Step::Link {
                    view,
                    user_id,
                    provider_name,
                    provider_subject,
                } => {
                    if run(handler, &view).await?.is_empty() {
                        // A view, never an authority: the first user's row is
                        // kept and the conflict is signalled, never halted on.
                        let owner = Statement::new(
                            LINK_OWNER_SQL,
                            vec![Some(provider_name.clone()), Some(provider_subject.clone())],
                        );
                        let owners = run(handler, &owner)
                            .await?
                            .iter()
                            .map(|row| row.try_get::<_, String>("user_id"))
                            .collect::<Result<Vec<_>, _>>()
                            .map_err(|_| Error::State)?;
                        let signal =
                            conflict_signal(&provider_name, &provider_subject, &owners, &user_id);
                        notes::warn(format_args!("social_login_link_conflict {signal}"));
                    }
                }
            }
        }
        Ok(())
    }
}

/// Runs one planned statement and returns its rows (none for a write).
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("true"));
        assert!(matches!(bind.encode_format(&Type::BOOL), Format::Text));
        assert!(matches!(bind.to_sql(&Type::BOOL, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"true");
        assert!(matches!(
            TextBind(None).to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::TEXT, Type::TIMESTAMPTZ, Type::BOOL, Type::JSONB] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::JSON, Type::TEXT_ARRAY, Type::TIMESTAMP, Type::INT8] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
