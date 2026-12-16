use crate::{REPLAY, envelope::plan};
use chase_sets_discovery_category_projection::apply::{Bind, apply};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, Receipt, Recovered,
    Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{DateTime, Utc};
use tokio_postgres::types::{ToSql, Type};

pub struct Endpoints<'a> {
    pub catalog: Endpoint<'a>,
    pub discovery: Endpoint<'a>,
    pub control: Endpoint<'a>,
}

impl<'a> From<Endpoints<'a>> for postgres::Endpoints<'a> {
    fn from(endpoints: Endpoints<'a>) -> Self {
        Self {
            source: endpoints.catalog,
            target: endpoints.discovery,
            control: endpoints.control,
        }
    }
}

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Category, endpoints.into(), owner).await
}

pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Category, endpoints.into(), owner).await
}

/// One leased step of the group's reset and replay (see `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Category, endpoints.into(), owner, request).await
}

/// An operator's retry of one blocked stream (see `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Category, endpoints.into(), owner, stream).await
}

struct Category;
impl Projection for Category {
    const REPLAY: Replay = REPLAY;
    // context.json: discovery-category-projection resets by replay alone.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let plan = plan(row).map_err(|_| Error::Handler)?;
        enum Value {
            Text(String),
            Nullable(Option<String>),
            Integer(i32),
        }
        let mut commands = Vec::new();
        apply(&plan, |s, args| {
            commands.push((
                s,
                args.iter()
                    .map(|arg| match arg {
                        Bind::Text(v) => Value::Text((*v).to_owned()),
                        Bind::Nullable(v) => Value::Nullable(v.map(str::to_owned)),
                        Bind::Integer(i) => Value::Integer(*i),
                    })
                    .collect::<Vec<_>>(),
            ));
            Ok::<_, Error>(())
        })?;
        for (sql, values) in commands {
            let stmt = handler.prepare(sql).await?;
            if stmt.params().len() != values.len() {
                return Err(Error::State);
            }
            let time: DateTime<Utc> = row.recorded_at.parse().map_err(|_| Error::State)?;
            let params = values
                .iter()
                .zip(stmt.params())
                .map(|(v, t)| -> Result<&(dyn ToSql + Sync), Error> {
                    match (v, t) {
                        (Value::Text(s), &Type::TIMESTAMPTZ) if s == &row.recorded_at => Ok(&time),
                        (Value::Text(s), &Type::TEXT) => Ok(s),
                        (Value::Nullable(s), &Type::TEXT) => Ok(s),
                        (Value::Integer(i), &Type::INT4) => Ok(i),
                        _ => Err(Error::State),
                    }
                })
                .collect::<Result<Vec<_>, _>>()?;

            handler.execute(&stmt, &params).await?;
        }
        Ok(())
    }
}
