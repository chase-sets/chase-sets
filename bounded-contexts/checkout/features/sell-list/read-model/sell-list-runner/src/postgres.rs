use crate::{
    CHECKOUT, CHECKOUT_ORDER, MARKETPLACE, MARKETPLACE_ORDER, OWNED_TABLES, Plan, SETTLEMENT,
    SETTLEMENT_ORDER, Statement as Planned, Stop, TRUNCATE, Then, checkout, marketplace,
    settlement,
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
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Checkout, Marketplace, then Settlement under the group lease: each from
/// its own source endpoint, in that order. None means contention. The result
/// is returned only once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    checkout: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    settlement: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Lines, Offers, Payouts),
        &[checkout, marketplace, settlement],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's truncating reset and replay over all three
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    checkout: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    settlement: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Lines, Offers, Payouts),
        &[checkout, marketplace, settlement],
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
    checkout: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    settlement: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Lines, Offers, Payouts),
        &[checkout, marketplace, settlement],
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(_: &Type) -> bool {
        true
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

/// Runs one planned statement and returns its rows (none for a statement
/// without RETURNING).
async fn run(handler: &Handler<'_>, planned: &Planned) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() {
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

async fn apply(handler: &Handler<'_>, plan: Result<Option<Plan>, Stop>) -> Result<(), Error> {
    let Plan { statements, then } = match plan {
        Ok(Some(plan)) => plan,
        Ok(None) => return Ok(()),
        // A throw in the incumbent quarantines the stream on both sides.
        Err(Stop::Poison(_)) => return Err(Error::Handler),
        // A row the incumbent stalls on itself (a non-object payload) or
        // applies in a form this port does not build: stall the group rather
        // than quarantine its stream.
        Err(Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_)) => return Err(Error::State),
    };
    let mut rows = Vec::new();
    for statement in &statements {
        rows = run(handler, statement).await?;
    }
    match then {
        Then::Nothing => {}
        Then::IfReturned(follow) => {
            if !rows.is_empty() {
                run(handler, &follow).await?;
            }
        }
    }
    Ok(())
}

struct Lines;
impl Projection for Lines {
    const REPLAY: Replay = CHECKOUT;
    const ORDER: u32 = CHECKOUT_ORDER;
    // context.json: the group resets by truncating its owned tables, which the
    // first member runs for the group.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, checkout(row)).await
    }
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
}

struct Offers;
impl Projection for Offers {
    const REPLAY: Replay = MARKETPLACE;
    const ORDER: u32 = MARKETPLACE_ORDER;
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, marketplace(row)).await
    }
}

struct Payouts;
impl Projection for Payouts {
    const REPLAY: Replay = SETTLEMENT;
    const ORDER: u32 = SETTLEMENT_ORDER;
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, settlement(row)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("{\"a\"}"));
        assert!(matches!(
            bind.encode_format(&Type::TEXT_ARRAY),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TEXT_ARRAY, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"{\"a\"}");
        assert!(matches!(
            TextBind(None).to_sql(&Type::INT4, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::JSONB));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
    }
}
