use crate::{
    AUTHENTICITY, AUTHENTICITY_ORDER, FULFILLMENT, FULFILLMENT_ORDER, IDENTITY, IDENTITY_ORDER,
    ORDERING, ORDERING_ORDER, PAYMENTS, PAYMENTS_ORDER, SETTLEMENT, SETTLEMENT_ORDER, Step, plan,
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

/// The group's source endpoints, one per member in its order.
pub struct Sources<'a> {
    pub ordering: Endpoint<'a>,
    pub fulfillment: Endpoint<'a>,
    pub identity: Endpoint<'a>,
    pub payments: Endpoint<'a>,
    pub authenticity: Endpoint<'a>,
    pub settlement: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 6] {
        [
            self.ordering,
            self.fulfillment,
            self.identity,
            self.payments,
            self.authenticity,
            self.settlement,
        ]
    }
}

/// Ordering, Fulfillment, Identity, Payments, Authenticity, then Settlement
/// under the group lease, each from its own source endpoint. None means
/// contention. The result is returned only once the drain and the lease release
/// are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Orders, Shipments, Badges, Captures, Cases, Linkage),
        &sources.members(),
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over its six
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Orders, Shipments, Badges, Captures, Cases, Linkage),
        &sources.members(),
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
        (Orders, Shipments, Badges, Captures, Cases, Linkage),
        &sources.members(),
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
struct TextBind<'a>(Option<&'a str>);

impl std::fmt::Debug for TextBind<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextBind")
    }
}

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

/// Runs the fact's incumbent statements in order. A shape this port does not
/// bind stalls the member; a handler that throws in the incumbent quarantines
/// the stream on both sides.
async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let statements = match plan(row) {
        None => return Ok(()),
        Some(Step::Stall(_)) => return Err(Error::State),
        Some(Step::Throw(_)) => return Err(Error::Handler),
        Some(Step::Run(statements)) => statements,
    };
    for statement in statements {
        let stmt = handler.prepare(statement.sql).await?;
        if stmt.params().len() != statement.values.len() {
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

// context.json: the group resets by replay alone, over its six subscriptions.
struct Orders;
impl Projection for Orders {
    const REPLAY: Replay = ORDERING;
    const ORDER: u32 = ORDERING_ORDER;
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

struct Badges;
impl Projection for Badges {
    const REPLAY: Replay = IDENTITY;
    const ORDER: u32 = IDENTITY_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Captures;
impl Projection for Captures {
    const REPLAY: Replay = PAYMENTS;
    const ORDER: u32 = PAYMENTS_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Cases;
impl Projection for Cases {
    const REPLAY: Replay = AUTHENTICITY;
    const ORDER: u32 = AUTHENTICITY_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Linkage;
impl Projection for Linkage {
    const REPLAY: Replay = SETTLEMENT;
    const ORDER: u32 = SETTLEMENT_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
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
            TextBind(None).to_sql(&Type::BOOL, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
        assert_eq!(format!("{:?}", TextBind(Some("acc"))), "TextBind");
    }
}
