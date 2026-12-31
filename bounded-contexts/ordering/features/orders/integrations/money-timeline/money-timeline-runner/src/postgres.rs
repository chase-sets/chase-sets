use crate::{
    CANCELLED_SQL, CLOSED_SQL, COVERAGE_SQL, FAILED_SQL, ISSUED_SQL, OPENED_SQL, PAYMENTS,
    PAYMENTS_ORDER, REFUNDED_SQL, REQUESTED_SQL, RESOLVED_SQL, RETURN_DECIDED_SQL, SETTLEMENT,
    SETTLEMENT_ORDER, SUPPORT, SUPPORT_ORDER, Stop, plan,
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

/// Payments, then Platform Operations, then Settlement, under the group
/// lease: each from its own source endpoint, in manifest order. None means
/// contention. The result is returned only once the drain and the lease
/// release are confirmed.
pub async fn run_group_fenced(
    payments: Endpoint<'_>,
    support: Endpoint<'_>,
    settlement: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Refunds, Support, Coverage),
        &[payments, support, settlement],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over all three
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    payments: Endpoint<'_>,
    support: Endpoint<'_>,
    settlement: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Refunds, Support, Coverage),
        &[payments, support, settlement],
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
#[allow(clippy::too_many_arguments)]
pub async fn retry_group_fenced(
    payments: Endpoint<'_>,
    support: Endpoint<'_>,
    settlement: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Refunds, Support, Coverage),
        &[payments, support, settlement],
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
        matches!(
            *ty,
            Type::TEXT | Type::BOOL | Type::TIMESTAMPTZ | Type::INT8 | Type::NUMERIC
        )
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
pub(crate) fn types(sql: &str) -> Option<&'static [Type]> {
    const REQUESTED: &[Type] = &[
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::NUMERIC,
        Type::TEXT,
        Type::TIMESTAMPTZ,
        Type::INT8,
    ];
    const REFUNDED: &[Type] = &[Type::TEXT, Type::NUMERIC, Type::TEXT, Type::TIMESTAMPTZ];
    const OPENED: &[Type] = &[
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TIMESTAMPTZ,
        Type::INT8,
    ];
    const RESOLVED: &[Type] = &[
        Type::TEXT,
        Type::TEXT,
        Type::NUMERIC,
        Type::BOOL,
        Type::TIMESTAMPTZ,
        Type::INT8,
    ];
    const RETURN_DECIDED: &[Type] = &[
        Type::TEXT,
        Type::NUMERIC,
        Type::BOOL,
        Type::TIMESTAMPTZ,
        Type::INT8,
    ];
    const KEY_TIME_VERSION: &[Type] = &[Type::TEXT, Type::TIMESTAMPTZ, Type::INT8];
    match sql {
        REQUESTED_SQL => Some(REQUESTED),
        REFUNDED_SQL => Some(REFUNDED),
        OPENED_SQL => Some(OPENED),
        RESOLVED_SQL => Some(RESOLVED),
        RETURN_DECIDED_SQL => Some(RETURN_DECIDED),
        ISSUED_SQL | FAILED_SQL | CLOSED_SQL | CANCELLED_SQL | COVERAGE_SQL => {
            Some(KEY_TIME_VERSION)
        }
        _ => None,
    }
}

/// Runs the fact's incumbent statements in order. A shape this port does not
/// bind stalls the member; a read that throws in the incumbent poisons the
/// stream on both sides. A refused statement rolls the fact back.
async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let statements = match plan(row) {
        None => return Ok(()),
        Some(Err(Stop::Stall(_))) => return Err(Error::State),
        Some(Err(Stop::Throw(_))) => return Err(Error::Handler),
        Some(Ok(statements)) => statements,
    };
    for statement in &statements {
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
        let params: Vec<&(dyn ToSql + Sync)> =
            binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
        handler.execute(&stmt, &params).await?;
    }
    Ok(())
}

struct Refunds;
impl Projection for Refunds {
    const REPLAY: Replay = PAYMENTS;
    const ORDER: u32 = PAYMENTS_ORDER;
    // context.json: the group resets by replay alone, over all three subscriptions.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Support;
impl Projection for Support {
    const REPLAY: Replay = SUPPORT;
    const ORDER: u32 = SUPPORT_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Coverage;
impl Projection for Coverage {
    const REPLAY: Replay = SETTLEMENT;
    const ORDER: u32 = SETTLEMENT_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}
