use crate::disputes::{QUEUED_SQL, Report};
use crate::message::{ENQUEUE_SQL, Message};
use crate::support::{self, CASE_SQL, Case, RECORD_CASE_SQL};
use crate::value::{Js, Stop};
use crate::{
    ATTENTION_DIGEST, ATTENTION_REQUESTED, CASE_OPENED, CASE_RESOLVED, CUSTOMER_FEEDBACK,
    CUSTOMER_FEEDBACK_ORDER, FOLLOW_UP_REQUESTED, FULFILLMENT, FULFILLMENT_ORDER, INVENTORY,
    INVENTORY_ORDER, MARKETPLACE, MARKETPLACE_ORDER, ORDERING, ORDERING_ORDER, PLATFORM_OPERATIONS,
    PLATFORM_OPERATIONS_ORDER, PRICING, PRICING_ORDER, PROJECTION, REPLAY, SETTLEMENT,
    SETTLEMENT_ORDER, disputes, messages, operations,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error,
    GroupApplied, GroupRecovered, GroupRecovery, MemberPass, Receipt, Recovered, Recovery, Request,
    Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{SecondsFormat, Utc};
use tokio_postgres::Statement;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// The group's source endpoints, one per member in its order.
pub struct Sources<'a> {
    pub ordering: Endpoint<'a>,
    pub fulfillment: Endpoint<'a>,
    pub inventory: Endpoint<'a>,
    pub settlement: Endpoint<'a>,
    pub marketplace: Endpoint<'a>,
    pub customer_feedback: Endpoint<'a>,
    pub platform_operations: Endpoint<'a>,
    pub pricing: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 8] {
        [
            self.ordering,
            self.fulfillment,
            self.inventory,
            self.settlement,
            self.marketplace,
            self.customer_feedback,
            self.platform_operations,
            self.pricing,
        ]
    }
}

/// The eight members in manifest order under the group lease, each from its
/// own source endpoint. None means contention. The result is returned only
/// once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(MEMBERS, &sources.members(), target, control, owner).await
}

/// One leased step of the group's replay-only recovery over its eight
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(MEMBERS, &sources.members(), target, control, owner, request)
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
        MEMBERS,
        &sources.members(),
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// The parameter types PostgreSQL infers for each statement, in order. A
/// statement is refused unless the server infers exactly these.
pub const ENQUEUE_PARAMS: [Type; 15] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::INT8,
    Type::TIMESTAMPTZ,
    Type::TEXT,
    Type::INT4,
    Type::TIMESTAMPTZ,
    Type::TIMESTAMPTZ,
];
pub const RECORD_CASE_PARAMS: [Type; 7] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TIMESTAMPTZ,
    Type::INT8,
];
pub const CASE_PARAMS: [Type; 1] = [Type::TEXT];
pub const CASE_COLUMNS: [Type; 6] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TIMESTAMPTZ,
];

/// A value sent in text format, as node-postgres sends every bind, so
/// PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
struct TextBind<'a>(Option<&'a str>);

impl std::fmt::Debug for TextBind<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextBind")
    }
}
impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        ENQUEUE_PARAMS.contains(ty)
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
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// A throw in the incumbent handler quarantines the stream on both sides. A
/// row the incumbent's page read refuses itself, or a value this port does
/// not evaluate, stalls the member.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::Unported(_) => Error::State,
    }
}

/// The outbox clock's `new Date().toISOString()`.
fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

async fn prepared(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[Type],
) -> Result<Statement, Error> {
    let statement = handler.prepare(sql).await?;
    if statement.params() == params {
        Ok(statement)
    } else {
        Err(Error::State)
    }
}

async fn enqueue(
    handler: &Handler<'_>,
    projection: &str,
    row: &Fact,
    messages: &[Message],
) -> Result<(), Error> {
    if messages.is_empty() {
        return Ok(());
    }
    let statement = prepared(handler, ENQUEUE_SQL, &ENQUEUE_PARAMS).await?;
    for message in messages {
        for values in message.enqueues(row, projection, &now()) {
            let binds = values.each_ref().map(|value| TextBind(Some(value)));
            let params = binds.each_ref().map(|bind| bind as &(dyn ToSql + Sync));
            handler.execute(&statement, &params).await?;
        }
    }
    Ok(())
}

/// The stored case a later fact names, read in the handler's transaction.
async fn stored_case(handler: &Handler<'_>, row: &Fact) -> Result<Option<Case>, Error> {
    let id = support::case_id(row).map_err(stopped)?;
    let statement = prepared(handler, CASE_SQL, &CASE_PARAMS).await?;
    let columns = statement.columns().iter().map(|column| column.type_());
    if !columns.eq(CASE_COLUMNS.iter()) {
        return Err(Error::State);
    }
    let rows = handler
        .query(&statement, &[&TextBind(id.as_deref())])
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let column = |index: usize| {
        row.try_get::<_, String>(index)
            .map(Js::text)
            .map_err(|_| Error::Database)
    };
    Ok(Some(Case {
        id: column(0)?,
        order: column(1)?,
        buyer: column(2)?,
        seller: column(3)?,
    }))
}

async fn apply_case(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    match row.kind.as_str() {
        CASE_OPENED => {
            let (case, messages) = support::opened(row).map_err(stopped)?;
            let statement = prepared(handler, RECORD_CASE_SQL, &RECORD_CASE_PARAMS).await?;
            let binds = case.each_ref().map(|value| TextBind(value.as_deref()));
            let params = binds.each_ref().map(|bind| bind as &(dyn ToSql + Sync));
            handler.execute(&statement, &params).await?;
            enqueue(handler, PROJECTION, row, &messages).await
        }
        CASE_RESOLVED => {
            let messages = support::resolved(row).map_err(stopped)?;
            enqueue(handler, PROJECTION, row, &messages).await
        }
        _ => {
            let Some(case) = stored_case(handler, row).await? else {
                return Ok(());
            };
            let messages = support::followed(row, &case).map_err(stopped)?;
            enqueue(handler, PROJECTION, row, &messages).await
        }
    }
}

async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    if PLATFORM_OPERATIONS.event_types.contains(&row.kind.as_str()) {
        return apply_case(handler, row).await;
    }
    let messages = match row.kind.as_str() {
        ATTENTION_REQUESTED | FOLLOW_UP_REQUESTED | ATTENTION_DIGEST => {
            let tenant = handler.source_audit().await?.tenant_id;
            let message = operations::feedback(row, &tenant).map_err(stopped)?;
            message.into_iter().collect()
        }
        _ => messages(row).map_err(stopped)?,
    };
    enqueue(handler, PROJECTION, row, &messages).await
}

/// Whether a notification under one of these keys was queued before.
async fn is_queued(handler: &Handler<'_>, keys: &Vec<String>) -> Result<bool, Error> {
    let statement = prepared(handler, QUEUED_SQL, &[Type::TEXT_ARRAY]).await?;
    let rows = handler.query(&statement, &[keys]).await?;
    let row = rows.first().ok_or(Error::State)?;
    row.try_get(0).map_err(|_| Error::State)
}

/// What Payments reports of a dispute, told to the seller of each order whose later
/// news is not queued yet.
struct PaymentDisputes;
impl Projection for PaymentDisputes {
    const REPLAY: Replay = REPLAY;
    const ORDER: u32 = disputes::ORDER;
    // context.json: replay-only, owning no table. A replayed report upserts the same
    // rows, keeping a sent one's message and schedule.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let report = Report::read(row).map_err(stopped)?;
        for payout in report.payouts() {
            let payout = payout.map_err(stopped)?;
            let later = report.later(&payout);
            if !later.is_empty() && is_queued(handler, &later).await? {
                continue;
            }
            let message = report.message(&payout).map_err(stopped)?;
            enqueue(handler, REPLAY.projection, row, &[message]).await?;
        }
        Ok(())
    }
}

/// One pass of the payment dispute group, as the next functions are for its recovery
/// and its retry (see the shared runner's functions of the same names).
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(PaymentDisputes, endpoints, owner).await
}
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(PaymentDisputes, endpoints, owner).await
}
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(PaymentDisputes, endpoints, owner, request).await
}
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(PaymentDisputes, endpoints, owner, stream).await
}

macro_rules! members {
    ($($name:ident $replay:ident $order:ident;)+) => {
        $(struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json declares `append-only-no-reset`: like a replay-only
            // group, a reset clears the subscriptions and keeps every outbox
            // and case row. A replayed delivery upserts the same row, keeping
            // a sent one's message and schedule.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                apply(handler, row).await
            }
        })+
        type Members = ($($name,)+);
        const MEMBERS: Members = ($($name,)+);
    };
}
members! {
    Ordering ORDERING ORDERING_ORDER;
    Fulfillment FULFILLMENT FULFILLMENT_ORDER;
    Inventory INVENTORY INVENTORY_ORDER;
    Settlement SETTLEMENT SETTLEMENT_ORDER;
    Marketplace MARKETPLACE MARKETPLACE_ORDER;
    CustomerFeedback CUSTOMER_FEEDBACK CUSTOMER_FEEDBACK_ORDER;
    PlatformOperations PLATFORM_OPERATIONS PLATFORM_OPERATIONS_ORDER;
    Pricing PRICING PRICING_ORDER;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::REPLAYS;

    #[test]
    fn the_members_are_the_replays_in_their_orders() {
        let keys = <Members as postgres::Members>::REPLAYS
            .iter()
            .map(|r| r.checkpoint);
        assert!(keys.eq(REPLAYS.iter().map(|(r, _)| r.checkpoint)));
        assert_eq!(
            <Members as postgres::Members>::ORDERS,
            REPLAYS.map(|(_, order)| order)
        );
    }

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("7"));
        assert!(matches!(bind.encode_format(&Type::INT8), Format::Text));
        assert!(matches!(bind.to_sql(&Type::INT8, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"7");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in ENQUEUE_PARAMS.iter().chain(&RECORD_CASE_PARAMS) {
            assert!(TextBind::accepts(ty));
        }
        for ty in [Type::BOOL, Type::NUMERIC, Type::JSONB, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn the_clock_renders_as_to_iso_string() {
        let at = now();
        assert_eq!((at.len(), &at[19..20], &at[23..]), (24, ".", "Z"), "{at}");
    }

    #[test]
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("orderId")), Error::Handler));
        for stall in [Stop::Data, Stop::Unported("orderId")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
