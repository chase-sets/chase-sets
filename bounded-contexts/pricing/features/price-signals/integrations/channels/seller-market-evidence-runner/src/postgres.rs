use crate::{
    ADMITTED, ASK, ASKS, CAPTURE, CHANNELS, CHANNELS_ORDER, CLOSED, ERASE, FORGET_ACCOUNT,
    FORGET_SUBJECT, IDENTITY, IDENTITY_ORDER, IS_ERASED, IS_WITHDRAWN, OUTDATE, READS, SALE, SALES,
    SELLER, Seller, Stop, WITHDRAW, WITHDRAWN, account, capture, columns, expired, products,
    replaces, resolvable, subject,
};
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::types::ToSql;

/// The group's source endpoints, one per member in its order.
pub struct Sources<'a> {
    pub channels: Endpoint<'a>,
    pub identity: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 2] {
        [self.channels, self.identity]
    }
}

/// Both members in manifest order under the group lease, each from its own
/// source endpoint. None means contention. The result is returned only once
/// the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(MEMBERS, &sources.members(), target, control, owner).await
}

/// One leased step of the group's replay-only recovery over both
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

/// A throw in the incumbent handler quarantines the stream on both sides. A
/// row the incumbent's page read refuses itself, or a value this port does
/// not evaluate, stalls the member.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::Unported(_) => Error::State,
    }
}

fn now() -> Result<i64, Error> {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    let ms = since.ok().map(|since| since.as_millis());
    ms.and_then(|ms| i64::try_from(ms).ok()).ok_or(Error::State)
}

/// Runs one statement and tells how many rows it changed.
async fn run(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, values).await
}

/// Whether a query finds anything.
async fn found(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<bool, Error> {
    let statement = handler.prepare(sql).await?;
    Ok(!handler.query(&statement, values).await?.is_empty())
}

/// The seller Channels links to a pseudonym, or none once it has unlinked it.
async fn seller(handler: &Handler<'_>, subject: &str) -> Result<Option<Seller>, Error> {
    if !resolvable(subject) {
        return Ok(None);
    }
    handler
        .read_context(READS[0], async |channels| {
            let rows = channels.rows(SELLER, &[&subject]).await?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            let text = |at: usize| row.try_get(at).map_err(|_| Error::Source);
            Ok(Some(Seller {
                account: text(0)?,
                connection: text(1)?,
            }))
        })
        .await
}

async fn admitted(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let subject = subject(row).map_err(stopped)?;
    if expired(row, now()?).map_err(stopped)?
        || found(handler, IS_WITHDRAWN, &[&subject, &row.recorded_at]).await?
    {
        return Ok(());
    }
    let Some(seller) = seller(handler, subject).await? else {
        return Ok(());
    };
    if found(handler, IS_ERASED, &[&seller.account]).await? {
        return Ok(());
    }
    for product in products(row).map_err(stopped)? {
        let values = capture(row, &seller, product).map_err(stopped)?;
        let params = values.each_ref().map(|value| value as &(dyn ToSql + Sync));
        // A capture that is there already keeps the rows it came with.
        if run(handler, CAPTURE, &params).await? == 0 {
            continue;
        }
        let [
            request,
            listed,
            account,
            _,
            _,
            item,
            currency,
            captured,
            _,
            _,
            status,
            coverage,
            _,
            _,
            _,
        ] = &values;
        let key: [&(dyn ToSql + Sync); 4] = [request, listed, account, item];
        if let Some(sales) = columns(product, "sales", &SALE).map_err(stopped)? {
            let columns = sales.iter().map(|column| column as &(dyn ToSql + Sync));
            run(
                handler,
                SALES,
                &Vec::from_iter(key.into_iter().chain(columns)),
            )
            .await?;
        }
        if let Some(asks) = columns(product, "listings", &ASK).map_err(stopped)? {
            let columns = asks.iter().map(|column| column as &(dyn ToSql + Sync));
            run(
                handler,
                ASKS,
                &Vec::from_iter(key.into_iter().chain(columns)),
            )
            .await?;
        }
        if replaces(status.as_deref(), coverage.as_deref()) {
            run(handler, OUTDATE, &[account, item, currency, captured]).await?;
        }
    }
    Ok(())
}

async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    match row.kind.as_str() {
        ADMITTED => admitted(handler, row).await?,
        WITHDRAWN => {
            let subject = subject(row).map_err(stopped)?;
            run(handler, WITHDRAW, &[&subject, &row.recorded_at]).await?;
            run(handler, FORGET_SUBJECT, &[&subject, &row.recorded_at]).await?;
        }
        CLOSED => {
            let account = account(row).map_err(stopped)?;
            run(handler, ERASE, &[&account, &row.recorded_at]).await?;
            run(handler, FORGET_ACCOUNT, &[&account]).await?;
        }
        _ => {}
    }
    Ok(())
}

macro_rules! members {
    ($($name:ident $replay:ident $order:ident $reads:expr;)+) => {
        $(struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json: the group resets by replay alone, and keeps its rows.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            const READS: &'static [&'static str] = $reads;
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                apply(handler, row).await
            }
        })+
        type Members = ($($name,)+);
        const MEMBERS: Members = ($($name,)+);
    };
}
members! {
    Evidence CHANNELS CHANNELS_ORDER READS;
    Accounts IDENTITY IDENTITY_ORDER &[];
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
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("subject")), Error::Handler));
        for stall in [Stop::Data, Stop::Unported("capturedAt")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
