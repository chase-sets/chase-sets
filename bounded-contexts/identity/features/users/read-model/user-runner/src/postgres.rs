use crate::{
    AUTH_METHODS_READ_SQL, AUTH_METHODS_SQL, CONTACT_METHODS_READ_SQL, CONTACT_METHODS_SQL,
    LINK_OWNER_SQL, LINK_VIEW_SQL, LINKS_READ_SQL, LINKS_SQL, List, OWNED_TABLES,
    PASSKEYS_READ_SQL, PASSKEYS_SQL, REPLAY, STREAM_PREFIXES, Statement, Step, Stop, TRUNCATE,
    conflict_signal, contacts_after, links_after, lookup_writes, plan, sorted_after,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js, notes,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::Value;
use std::sync::OnceLock;
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Users, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Users, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Users, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Users, endpoints, owner, stream).await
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

/// `localeCompare` in the worker's default locale: V8 resolves an unset or
/// POSIX locale to en-US. The pinned ICU4X data must match the worker's ICU
/// (see the README).
fn collator() -> Result<&'static CollatorBorrowed<'static>, Error> {
    static COLLATOR: OnceLock<Option<CollatorBorrowed<'static>>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| Collator::try_new(locale!("en-US").into(), CollatorOptions::default()).ok())
        .as_ref()
        .ok_or(Error::State)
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

struct Users;
impl Projection for Users {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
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
                    user_id,
                    recorded_at,
                    change,
                } => {
                    let stored = read(
                        handler,
                        CONTACT_METHODS_READ_SQL,
                        &user_id,
                        "contact_methods",
                    )
                    .await?;
                    let methods = contacts_after(stored.as_ref(), &change).map_err(stopped)?;
                    let text = js::stringify(&Value::Array(methods.clone()));
                    run(
                        handler,
                        &update(CONTACT_METHODS_SQL, &user_id, text, &recorded_at),
                    )
                    .await?;
                    for statement in
                        lookup_writes(&user_id, &methods, &recorded_at).map_err(stopped)?
                    {
                        run(handler, &statement).await?;
                    }
                }
                Step::Sorted {
                    list,
                    user_id,
                    recorded_at,
                    change,
                } => {
                    let (read_sql, sql, column) = match list {
                        List::AuthMethods => {
                            (AUTH_METHODS_READ_SQL, AUTH_METHODS_SQL, "auth_methods")
                        }
                        List::Passkeys => {
                            (PASSKEYS_READ_SQL, PASSKEYS_SQL, "passkey_credential_ids")
                        }
                    };
                    let stored = read(handler, read_sql, &user_id, column).await?;
                    let collator = collator()?;
                    let next = sorted_after(stored.as_ref(), column, &change, &|a, b| {
                        collator.compare(a, b)
                    })
                    .map_err(stopped)?;
                    let text = Value::from(next).to_string();
                    run(handler, &update(sql, &user_id, text, &recorded_at)).await?;
                }
                Step::Link {
                    user_id,
                    recorded_at,
                    link,
                    provider_name,
                    provider_subject,
                    email,
                    linked_at,
                } => {
                    let stored =
                        read(handler, LINKS_READ_SQL, &user_id, "social_login_links").await?;
                    let collator = collator()?;
                    let links = links_after(
                        stored.as_ref(),
                        &link,
                        &provider_name,
                        &provider_subject,
                        &|a, b| collator.compare(a, b),
                    )
                    .map_err(stopped)?;
                    let text = js::stringify(&Value::Array(links));
                    run(handler, &update(LINKS_SQL, &user_id, text, &recorded_at)).await?;
                    let view = Statement {
                        sql: LINK_VIEW_SQL,
                        values: vec![
                            Some(provider_name.clone()),
                            Some(provider_subject.clone()),
                            Some(user_id.clone()),
                            Some(email),
                            linked_at,
                            Some(recorded_at),
                        ],
                    };
                    if run(handler, &view).await?.is_empty() {
                        // A view, never an authority: the first user's row is
                        // kept and the conflict is signalled, never halted on.
                        let owner = Statement {
                            sql: LINK_OWNER_SQL,
                            values: vec![
                                Some(provider_name.clone()),
                                Some(provider_subject.clone()),
                            ],
                        };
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

fn update(sql: &'static str, user_id: &str, text: String, recorded_at: &str) -> Statement {
    Statement {
        sql,
        values: vec![
            Some(user_id.to_owned()),
            Some(text),
            Some(recorded_at.to_owned()),
        ],
    }
}

/// A stored jsonb column, parsed as node-postgres parses it, from the first
/// row (`result.rows[0]?.column`).
async fn read(
    handler: &mut Handler<'_>,
    sql: &'static str,
    user_id: &str,
    column: &str,
) -> Result<Option<Value>, Error> {
    let read = Statement {
        sql,
        values: vec![Some(user_id.to_owned())],
    };
    match run(handler, &read).await?.first() {
        Some(row) => row
            .try_get::<_, Option<Value>>(column)
            .map_err(|_| Error::State),
        None => Ok(None),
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

    #[test]
    fn the_collator_is_available() {
        let collator = collator().unwrap();
        assert_eq!(collator.compare("a", "B"), std::cmp::Ordering::Less);
    }
}
