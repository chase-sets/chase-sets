use crate::{
    ACCOUNTS, ACCOUNTS_ORDER, Action, CONFLICTED_SQL, INSERT_SQL, LISTINGS, LISTINGS_ORDER,
    STORED_SQL, Stop, action,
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

/// The group's source endpoints, one per member in its order.
pub struct Sources<'a> {
    pub identity: Endpoint<'a>,
    pub marketplace: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 2] {
        [self.identity, self.marketplace]
    }
}

/// Identity, then Marketplace under the group lease, each from its own source
/// endpoint. None means contention. The result is returned only once the
/// drain and the lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Accounts, Listings),
        &sources.members(),
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over its two
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Accounts, Listings),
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
        (Accounts, Listings),
        &sources.members(),
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// `recordAppealableAction`. The first attribution of an action wins and is
/// never rewritten: the same one again changes nothing, and another one marks
/// the row conflicted and quarantines the stream.
async fn record(handler: &mut Handler<'_>, action: Action) -> Result<(), Error> {
    // PostgreSQL rejects a version past int4 in the incumbent's insert.
    let version = i32::try_from(action.version).map_err(|_| Error::Handler)?;
    let insert = handler.prepare(INSERT_SQL).await?;
    let inserted = handler
        .query(
            &insert,
            &[
                &action.id,
                &action.owner,
                &action.source,
                &action.stream,
                &version,
            ],
        )
        .await?;
    if inserted.len() == 1 {
        return Ok(());
    }
    let stored = handler.prepare(STORED_SQL).await?;
    let rows = handler.query(&stored, &[&action.id]).await?;
    let row = rows.first().ok_or(Error::Handler)?;
    let text = |name: &str| row.try_get::<_, String>(name).map_err(|_| Error::State);
    let known = text("owner_account_id")? == action.owner
        && text("source")? == action.source
        && text("source_stream_id")? == action.stream
        && row
            .try_get::<_, i32>("source_stream_version")
            .map_err(|_| Error::State)?
            == version;
    if known {
        return Ok(());
    }
    handler.on_rejection(CONFLICTED_SQL, vec![action.id]);
    Err(Error::Handler)
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Time => Error::State,
    }
}

macro_rules! member {
    ($name:ident, $replay:expr, $order:expr) => {
        struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json: the group resets by replay alone, over its two subscriptions.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                match action(row).map_err(stopped)? {
                    Some(action) => record(handler, action).await,
                    None => Ok(()),
                }
            }
        }
    };
}
member!(Accounts, ACCOUNTS, ACCOUNTS_ORDER);
member!(Listings, LISTINGS, LISTINGS_ORDER);
