use crate::plan::{self, Stop, Text};
use crate::{CAPTURED, CREATED, ORDERING, ORDERING_ORDER, PAYMENTS, PAYMENTS_ORDER, REFUNDED};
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
pub(crate) const UPSERT_ORDER: &str = "INSERT INTO support_order_refund_sources (
       order_id, line_ids, item_subtotal_amount, sales_tax_amount, taxable_amount, total_amount
     ) VALUES ($1, $2::jsonb, $3, $4, $5, $6)
     ON CONFLICT (order_id) DO UPDATE
     SET line_ids = EXCLUDED.line_ids,
         item_subtotal_amount = EXCLUDED.item_subtotal_amount,
         sales_tax_amount = EXCLUDED.sales_tax_amount,
         taxable_amount = EXCLUDED.taxable_amount,
         total_amount = EXCLUDED.total_amount";
pub(crate) const UPSERT_PAID: &str =
    "INSERT INTO support_order_refund_payments (payment_id, order_id, paid_amount)
           VALUES ($1, $2, $3)
           ON CONFLICT (payment_id, order_id) DO UPDATE SET paid_amount = EXCLUDED.paid_amount";
pub(crate) const UPSERT_CAPTURED: &str =
    "INSERT INTO support_order_refund_payments (payment_id, order_id, captured_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (payment_id, order_id) DO UPDATE SET captured_at = EXCLUDED.captured_at";
pub(crate) const UPSERT_REFUNDED: &str =
    "INSERT INTO support_order_refund_payments (payment_id, order_id, refunded_amount)
           VALUES ($1, $2, $3)
           ON CONFLICT (payment_id, order_id) DO UPDATE SET refunded_amount = EXCLUDED.refunded_amount";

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
        (Orders, Payments),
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
        (Orders, Payments),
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
        (Orders, Payments),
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
        matches!(
            *ty,
            Type::TEXT | Type::NUMERIC | Type::JSONB | Type::TIMESTAMPTZ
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

struct Orders;
impl Projection for Orders {
    const REPLAY: Replay = ORDERING;
    const ORDER: u32 = ORDERING_ORDER;
    // context.json: the group resets by replay alone, over both subscriptions.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let order = plan::order(&row.payload).map_err(stopped)?;
        let types = [
            Type::TEXT,
            Type::JSONB,
            Type::NUMERIC,
            Type::NUMERIC,
            Type::NUMERIC,
            Type::NUMERIC,
        ];
        let binds = [
            &Bind::from(&order.order),
            &Bind::Text(order.lines),
            &Bind::from(&order.subtotal),
            &Bind::from(&order.sales_tax),
            &Bind::from(&order.taxable),
            &Bind::from(&order.total),
        ];
        run(handler, UPSERT_ORDER, &types, &binds).await
    }
}

struct Payments;
impl Projection for Payments {
    const REPLAY: Replay = PAYMENTS;
    const ORDER: u32 = PAYMENTS_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let (sql, value) = match row.kind.as_str() {
            CREATED => (UPSERT_PAID, Type::NUMERIC),
            CAPTURED => (UPSERT_CAPTURED, Type::TIMESTAMPTZ),
            REFUNDED => (UPSERT_REFUNDED, Type::NUMERIC),
            _ => return Err(Error::State),
        };
        let types = [Type::TEXT, Type::TEXT, value];
        for paid in plan::payments(&row.kind, &row.payload).map_err(stopped)? {
            let binds = [&paid.payment, &paid.order, &paid.value].map(Bind::from);
            run(handler, sql, &types, &binds.each_ref()).await?;
        }
        Ok(())
    }
}
