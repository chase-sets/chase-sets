use crate::outcomes::{INSERT_SQL, PLACEHOLDERS, Stop, plan};
use crate::{
    AUTH, AUTH_ORDER, DISCOVERY, DISCOVERY_ORDER, FULFILLMENT, FULFILLMENT_ORDER, IDENTITY,
    IDENTITY_ORDER, INVENTORY, INVENTORY_ORDER, MARKETPLACE, MARKETPLACE_ORDER, OWNED_TABLES,
    PAYMENTS, PAYMENTS_ORDER, PLATFORM_OPERATIONS, PLATFORM_OPERATIONS_ORDER, SETTLEMENT,
    SETTLEMENT_ORDER, TRUNCATE,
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
    pub auth: Endpoint<'a>,
    pub identity: Endpoint<'a>,
    pub discovery: Endpoint<'a>,
    pub fulfillment: Endpoint<'a>,
    pub payments: Endpoint<'a>,
    pub settlement: Endpoint<'a>,
    pub platform_operations: Endpoint<'a>,
    pub marketplace: Endpoint<'a>,
    pub inventory: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 9] {
        [
            self.auth,
            self.identity,
            self.discovery,
            self.fulfillment,
            self.payments,
            self.settlement,
            self.platform_operations,
            self.marketplace,
            self.inventory,
        ]
    }
}

/// The nine members in manifest order under the group lease, each from its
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

/// One leased step of the group's truncating reset and replay over its nine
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
        matches!(*ty, Type::TEXT | Type::TIMESTAMPTZ)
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

/// The types PostgreSQL infers from the table: text, but for the eighth, the
/// outcome's time.
fn placeholder(index: usize) -> Type {
    if index == 7 {
        Type::TIMESTAMPTZ
    } else {
        Type::TEXT
    }
}

/// A throw in the incumbent handler quarantines the stream on both sides. A
/// row the incumbent's page read refuses itself, or a value this port does
/// not evaluate, stalls the member.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Coercion(_) | Stop::Time => Error::State,
    }
}

async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let Some(outcome) = plan(row).map_err(stopped)? else {
        return Ok(());
    };
    let audit = handler.source_audit().await?;
    let values = outcome.binds(audit.performed_by_user_id, audit.for_account_id);
    let statement = handler.prepare(INSERT_SQL).await?;
    if statement.params().len() != PLACEHOLDERS
        || (statement.params().iter().enumerate()).any(|(i, ty)| *ty != placeholder(i))
    {
        return Err(Error::State);
    }
    let binds = values.each_ref().map(|value| TextBind(value.as_deref()));
    let params = binds.each_ref().map(|bind| bind as &(dyn ToSql + Sync));
    handler.execute(&statement, &params).await.map(drop)
}

macro_rules! members {
    ($($name:ident $replay:ident $order:ident;)+) => {
        $(struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json: the group resets by truncating its owned table,
            // once for the nine subscriptions, from its first member.
            const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
            async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
                postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
            }
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                apply(handler, row).await
            }
        })+
        type Members = ($($name,)+);
        const MEMBERS: Members = ($($name,)+);
    };
}
members! {
    Auth AUTH AUTH_ORDER;
    Identity IDENTITY IDENTITY_ORDER;
    Discovery DISCOVERY DISCOVERY_ORDER;
    Fulfillment FULFILLMENT FULFILLMENT_ORDER;
    Payments PAYMENTS PAYMENTS_ORDER;
    Settlement SETTLEMENT SETTLEMENT_ORDER;
    PlatformOperations PLATFORM_OPERATIONS PLATFORM_OPERATIONS_ORDER;
    Marketplace MARKETPLACE MARKETPLACE_ORDER;
    Inventory INVENTORY INVENTORY_ORDER;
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
        assert!(keys.eq(REPLAYS.iter().map(|r| r.checkpoint)));
        assert_eq!(
            <Members as postgres::Members>::ORDERS,
            [1, 2, 3, 4, 5, 6, 7, 8, 9]
        );
    }

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("ses_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"ses_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::TEXT, Type::TIMESTAMPTZ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::BOOL, Type::INT8, Type::JSONB, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Coercion("sessionId"), Stop::Time] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
