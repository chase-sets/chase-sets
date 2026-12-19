use crate::plan::{self, Stop, Text};
use crate::{ORDERING, ORDERING_ORDER, PAYMENTS, PAYMENTS_ORDER};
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

/// The incumbent's statements, verbatim.
const DELETE_LINES: &str = "DELETE FROM support_order_affected_line_amounts WHERE order_id = $1";
const UPSERT_PRICED_LINE: &str = "INSERT INTO support_order_affected_line_amounts (
             order_id,
             line_id,
             amount,
             currency_code,
             updated_at
           )
           SELECT $1, $2, $3, currency_code, now()
           FROM support_order_payment_currencies
           WHERE order_id = $1
           ON CONFLICT (order_id, line_id) DO UPDATE
           SET amount = EXCLUDED.amount,
               currency_code = EXCLUDED.currency_code,
               updated_at = EXCLUDED.updated_at";
const INSERT_UNPRICED_LINE: &str = "INSERT INTO support_order_affected_line_amounts (
             order_id,
             line_id,
             amount,
             currency_code,
             updated_at
           )
           SELECT $1, $2, $3, NULL, now()
           WHERE NOT EXISTS (
             SELECT 1
             FROM support_order_affected_line_amounts
             WHERE order_id = $1 AND line_id = $2
           )";
const UPSERT_CURRENCY: &str =
    "INSERT INTO support_order_payment_currencies (order_id, currency_code, updated_at)
           VALUES ($1, $2, now())
           ON CONFLICT (order_id) DO UPDATE
           SET currency_code = EXCLUDED.currency_code,
               updated_at = EXCLUDED.updated_at";
const PRICE_LINES: &str = "UPDATE support_order_affected_line_amounts
           SET currency_code = $2,
               updated_at = now()
           WHERE order_id = $1";

/// Ordering, then Payments, under the group lease: each from its own source
/// endpoint, in that order. None means contention. The result is returned only
/// once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    ordering: Endpoint<'_>,
    payments: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Lines, Currencies),
        &[ordering, payments],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over both
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    ordering: Endpoint<'_>,
    payments: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Lines, Currencies),
        &[ordering, payments],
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
    ordering: Endpoint<'_>,
    payments: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Lines, Currencies),
        &[ordering, payments],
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
enum Bind {
    Null,
    Text(String),
}

impl From<&Text> for Bind {
    fn from(value: &Text) -> Self {
        value.clone().map_or(Self::Null, Self::Text)
    }
}

/// A shape this port does not bind stalls the member; a read that throws in
/// the incumbent poisons the stream on both sides.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Stall(_) => Error::State,
        Stop::Poison(_) => Error::Handler,
    }
}
impl std::fmt::Debug for Bind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Bind")
    }
}
impl ToSql for Bind {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::NUMERIC)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        Ok(match self {
            Self::Null => IsNull::Yes,
            Self::Text(s) => {
                out.extend_from_slice(s.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// Runs one incumbent statement. Its placeholders must be the types PostgreSQL
/// inferred when the incumbent bound the same values.
async fn run(
    handler: &Handler<'_>,
    sql: &'static str,
    types: &[Type],
    binds: &[&Bind],
) -> Result<(), Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params() != types || types.len() != binds.len() {
        return Err(Error::State);
    }
    let params: Vec<&(dyn ToSql + Sync)> =
        binds.iter().map(|b| *b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &params).await.map(drop)
}

struct Lines;
impl Projection for Lines {
    const REPLAY: Replay = ORDERING;
    const ORDER: u32 = ORDERING_ORDER;
    // context.json: the group resets by replay alone, over both subscriptions.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let plan = plan::lines(&row.payload).map_err(stopped)?;
        let order = Bind::from(&plan.order);
        run(handler, DELETE_LINES, &[Type::TEXT], &[&order]).await?;
        // In the incumbent's order: the delete, then each item read as it is
        // written. A throw rolls the fact's transaction back.
        for item in &plan.items {
            let line = &Bind::from(&item.line);
            let amount = &Bind::from(&item.amount);
            run(
                handler,
                UPSERT_PRICED_LINE,
                &[Type::TEXT, Type::TEXT, Type::NUMERIC],
                &[&order, line, amount],
            )
            .await?;
            run(
                handler,
                INSERT_UNPRICED_LINE,
                &[Type::TEXT, Type::TEXT, Type::NUMERIC],
                &[&order, line, amount],
            )
            .await?;
        }
        plan.stop.map_or(Ok(()), |stop| Err(stopped(stop)))
    }
}

struct Currencies;
impl Projection for Currencies {
    const REPLAY: Replay = PAYMENTS;
    const ORDER: u32 = PAYMENTS_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let plan = plan::currencies(&row.payload).map_err(stopped)?;
        let currency = Bind::Text(plan.currency);
        // Each order id binds at its own statements, so an earlier item's
        // refusal quarantines before a later unported shape is read.
        for order in &plan.orders {
            let order = &Bind::from(order);
            run(
                handler,
                UPSERT_CURRENCY,
                &[Type::TEXT, Type::TEXT],
                &[order, &currency],
            )
            .await?;
            run(
                handler,
                PRICE_LINES,
                &[Type::TEXT, Type::TEXT],
                &[order, &currency],
            )
            .await?;
        }
        plan.stop.map_or(Ok(()), |stop| Err(stopped(stop)))
    }
}
