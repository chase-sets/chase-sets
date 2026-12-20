use crate::{
    FULFILLMENT, FULFILLMENT_ORDER, ORDERING, ORDERING_ORDER, PAYMENTS, PAYMENTS_ORDER, RECORD_SQL,
    Step, plan,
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

/// Each member's source endpoint, in the group's order.
pub struct Sources<'a> {
    pub ordering: Endpoint<'a>,
    pub payments: Endpoint<'a>,
    pub fulfillment: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn ordered(self) -> [Endpoint<'a>; 3] {
        [self.ordering, self.payments, self.fulfillment]
    }
}

/// Ordering, Payments, then Fulfillment under the group lease, each from its
/// own source endpoint. None means contention. The result is returned only
/// once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Orders, Payments, Shipments),
        &sources.ordered(),
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over all three
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Orders, Payments, Shipments),
        &sources.ordered(),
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
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Orders, Payments, Shipments),
        &sources.ordered(),
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// A value bound as node-postgres binds it: in text format, with null and
/// undefined as SQL NULL, for the types the server infers for the statement's
/// placeholders.
struct TextBind<'a>(Option<&'a str>);

impl std::fmt::Debug for TextBind<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextBind")
    }
}
impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::JSONB | Type::TIMESTAMPTZ)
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

/// The placeholder types PostgreSQL infers for the incumbent statement.
const RECORD_TYPES: &[Type] = &[Type::TEXT, Type::TEXT, Type::JSONB, Type::TIMESTAMPTZ];

/// Runs the fact's incumbent statements in order. A shape this port does not
/// render stalls the member; a handler that throws in the incumbent poisons
/// the stream on both sides.
async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let statements = match plan(row) {
        None => return Ok(()),
        Some(Step::Stall(_)) => return Err(Error::State),
        Some(Step::Throw(_)) => return Err(Error::Handler),
        Some(Step::Run(statements)) => statements,
    };
    for statement in statements {
        if statement.sql != RECORD_SQL || statement.values.len() != RECORD_TYPES.len() {
            return Err(Error::State);
        }
        let stmt = handler.prepare(statement.sql).await?;
        if stmt.params() != RECORD_TYPES {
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

struct Orders;
impl Projection for Orders {
    const REPLAY: Replay = ORDERING;
    const ORDER: u32 = ORDERING_ORDER;
    // context.json: the group resets by replay alone, over all three subscriptions.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Payments;
impl Projection for Payments {
    const REPLAY: Replay = PAYMENTS;
    const ORDER: u32 = PAYMENTS_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Shipments;
impl Projection for Shipments {
    const REPLAY: Replay = FULFILLMENT;
    const ORDER: u32 = FULFILLMENT_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}
