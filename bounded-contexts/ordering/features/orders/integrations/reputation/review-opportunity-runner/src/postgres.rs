use crate::{
    FULFILLMENT, FULFILLMENT_ORDER, MARKETPLACE, MARKETPLACE_ORDER, OPPORTUNITY_SQL, ORDERING,
    ORDERING_ORDER, Plan, REVIEW_LOOKUP_SQL, REVIEW_SUBMITTED_SQL, REVIEW_WITHDRAWN_SQL,
    SHIPMENT_CREATED_SQL, SHIPMENT_DELIVERED_SQL, SOURCES_SQL, SUPPORT, SUPPORT_LOOKUP_SQL,
    SUPPORT_ORDER, SUPPORT_RECORD_SQL, SourceSteps, Statement, Stop, SupportStep, plan, truthy,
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

/// Ordering, Fulfillment, Platform Operations, then Marketplace, under the
/// group lease: each from its own source endpoint, in manifest order. None
/// means contention. The result is returned only once the drain and the lease
/// release are confirmed.
pub async fn run_group_fenced(
    ordering: Endpoint<'_>,
    fulfillment: Endpoint<'_>,
    support: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Orders, Shipments, Support, Reviews),
        &[ordering, fulfillment, support, marketplace],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over all four
/// subscriptions (see the shared runner's `recover_group_fenced`).
#[allow(clippy::too_many_arguments)]
pub async fn recover_group_fenced(
    ordering: Endpoint<'_>,
    fulfillment: Endpoint<'_>,
    support: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Orders, Shipments, Support, Reviews),
        &[ordering, fulfillment, support, marketplace],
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
    ordering: Endpoint<'_>,
    fulfillment: Endpoint<'_>,
    support: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Orders, Shipments, Support, Reviews),
        &[ordering, fulfillment, support, marketplace],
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
            Type::TEXT | Type::BOOL | Type::TIMESTAMPTZ | Type::INT8 | Type::JSONB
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
fn types(sql: &str) -> Option<&'static [Type]> {
    const KEY: &[Type] = &[Type::TEXT];
    const KEY_TIME: &[Type] = &[Type::TEXT, Type::TIMESTAMPTZ];
    const TWO_KEYS_TIME: &[Type] = &[Type::TEXT, Type::TEXT, Type::TIMESTAMPTZ];
    const PAGE: &[Type] = &[Type::TEXT, Type::INT8, Type::INT8, Type::JSONB, Type::BOOL];
    const REVIEW: &[Type] = &[
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TIMESTAMPTZ,
    ];
    const SOURCE: &[Type] = &[Type::TEXT, Type::TEXT, Type::INT8];
    match sql {
        OPPORTUNITY_SQL => Some(PAGE),
        SUPPORT_RECORD_SQL | SHIPMENT_CREATED_SQL => Some(TWO_KEYS_TIME),
        SUPPORT_LOOKUP_SQL | REVIEW_LOOKUP_SQL => Some(KEY),
        SHIPMENT_DELIVERED_SQL | REVIEW_WITHDRAWN_SQL => Some(KEY_TIME),
        REVIEW_SUBMITTED_SQL => Some(REVIEW),
        SOURCES_SQL => Some(SOURCE),
        _ => None,
    }
}

/// Prepares a statement and checks its placeholders against the types this
/// port binds as text.
async fn prepared(
    handler: &Handler<'_>,
    statement: &Statement,
) -> Result<tokio_postgres::Statement, Error> {
    let types = types(statement.sql).ok_or(Error::State)?;
    let stmt = handler.prepare(statement.sql).await?;
    if stmt.params() != types || types.len() != statement.values.len() {
        return Err(Error::State);
    }
    Ok(stmt)
}

fn binds(statement: &Statement) -> Vec<TextBind<'_>> {
    statement
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect()
}

async fn execute(handler: &Handler<'_>, statement: &Statement) -> Result<(), Error> {
    let stmt = prepared(handler, statement).await?;
    let binds = binds(statement);
    let params: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &params).await?;
    Ok(())
}

/// `(await db.query(...)).rows[0]?.order_id`.
async fn order(handler: &Handler<'_>, statement: &Statement) -> Result<Option<String>, Error> {
    let stmt = prepared(handler, statement).await?;
    let binds = binds(statement);
    let params: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    let rows = handler.query(&stmt, &params).await?;
    rows.first()
        .map(|row| {
            row.try_get::<_, Option<String>>(0)
                .map_err(|_| Error::State)
        })
        .transpose()
        .map(Option::flatten)
}

/// Runs a fact's statements and lookups in the incumbent's order. A shape this
/// port does not bind stalls the member; a throw poisons the stream on both
/// sides. A refused statement rolls the fact back.
async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let steps = match plan(row) {
        None => return Ok(()),
        Some(Err(Stop::Stall(_))) => return Err(Error::State),
        Some(Err(Stop::Throw(_))) => return Err(Error::Handler),
        Some(Ok(Plan::Opportunity(statement))) => return execute(handler, &statement).await,
        Some(Ok(Plan::Source(steps))) => steps,
    };
    let SourceSteps {
        source,
        position,
        mut order,
        support,
        shipment_created,
        delivered,
        submitted,
        review,
        withdrawn,
    } = *steps;
    match support {
        Some(SupportStep::Record(statement)) => execute(handler, &statement).await?,
        Some(SupportStep::Lookup(request)) => {
            order = self::order(handler, &lookup(SUPPORT_LOOKUP_SQL, request)).await?;
        }
        None => {}
    }
    if let Some(statement) = shipment_created {
        execute(handler, &statement).await?;
    }
    if let Some(statement) = delivered {
        order = self::order(handler, &statement).await?;
    }
    if let Some(statement) = submitted {
        execute(handler, &statement).await?;
    }
    if !truthy(&order)
        && let Some(review) = review
    {
        order = self::order(handler, &lookup(REVIEW_LOOKUP_SQL, review)).await?;
    }
    if let Some(statement) = withdrawn {
        execute(handler, &statement).await?;
    }
    if !truthy(&order) {
        return Ok(());
    }
    let sources = Statement {
        sql: SOURCES_SQL,
        values: vec![order, Some(source.to_owned()), Some(position)],
    };
    execute(handler, &sources).await
}

fn lookup(sql: &'static str, key: String) -> Statement {
    Statement {
        sql,
        values: vec![Some(key)],
    }
}

struct Orders;
impl Projection for Orders {
    const REPLAY: Replay = ORDERING;
    const ORDER: u32 = ORDERING_ORDER;
    // context.json: the group resets by replay alone, over all four subscriptions.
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

struct Support;
impl Projection for Support {
    const REPLAY: Replay = SUPPORT;
    const ORDER: u32 = SUPPORT_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Reviews;
impl Projection for Reviews {
    const REPLAY: Replay = MARKETPLACE;
    const ORDER: u32 = MARKETPLACE_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}
