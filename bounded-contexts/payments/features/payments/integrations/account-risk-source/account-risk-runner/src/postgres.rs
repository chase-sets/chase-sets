use crate::{
    CLOSED_SQL, HOLD_SQL, OPENED_SQL, OWNED_TABLES, PAYMENTS, PAYMENTS_ORDER, SETTLEMENT,
    SETTLEMENT_ORDER, Step, TRUNCATE, WARNING_SQL, plan,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Settlement, then Payments, under the group lease: each from its own source
/// endpoint, in that order. None means contention. The result is returned only
/// once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    settlement: Endpoint<'_>,
    payments: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Holds, Fraud),
        &[settlement, payments],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's truncating reset and replay over both
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    settlement: Endpoint<'_>,
    payments: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Holds, Fraud),
        &[settlement, payments],
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    settlement: Endpoint<'_>,
    payments: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Holds, Fraud),
        &[settlement, payments],
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// A value bound as node-postgres binds it: in text format, with null and
/// undefined as SQL NULL, for the types the server infers for these
/// statements' placeholders.
struct TextBind<'a>(Option<&'a str>);

impl std::fmt::Debug for TextBind<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextBind")
    }
}
impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::BOOL | Type::TIMESTAMPTZ)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(s) => {
                out.extend_from_slice(s.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// The placeholder types PostgreSQL infers for each incumbent statement.
fn types(sql: &str) -> Option<&'static [Type]> {
    const ACCOUNT_FLAG_TIME: &[Type] = &[Type::TEXT, Type::BOOL, Type::TIMESTAMPTZ];
    const ACCOUNT_TIME: &[Type] = &[Type::TEXT, Type::TIMESTAMPTZ];
    match sql {
        HOLD_SQL | CLOSED_SQL => Some(ACCOUNT_FLAG_TIME),
        WARNING_SQL | OPENED_SQL => Some(ACCOUNT_TIME),
        _ => None,
    }
}

/// Runs the fact's one incumbent statement. A shape this port does not bind
/// stalls the member; a handler that throws in the incumbent poisons the
/// stream on both sides.
async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let statement = match plan(row) {
        None => return Ok(()),
        Some(Step::Stall(_)) => return Err(Error::State),
        Some(Step::Throw(_)) => return Err(Error::Handler),
        Some(Step::Run(statement)) => statement,
    };
    let types = types(statement.sql).ok_or(Error::State)?;
    let stmt = handler.prepare(statement.sql).await?;
    if stmt.params() != types || types.len() != statement.values.len() {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = statement
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let params: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &params).await.map(drop)
}

struct Holds;
impl Projection for Holds {
    const REPLAY: Replay = SETTLEMENT;
    const ORDER: u32 = SETTLEMENT_ORDER;
    // context.json: the group resets by truncating its owned table, once for
    // both subscriptions, from its first member.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Fraud;
impl Projection for Fraud {
    const REPLAY: Replay = PAYMENTS;
    const ORDER: u32 = PAYMENTS_ORDER;
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}
