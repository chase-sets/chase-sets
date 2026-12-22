use crate::{
    Cluster, IDENTITY, IDENTITY_ORDER, MARKETPLACE, MARKETPLACE_ORDER, PAYMENTS, PAYMENTS_ORDER,
    Plan, SETTLEMENT, SETTLEMENT_ORDER, Statement as Planned, Step, Stop, identity, marketplace,
    payments, refresh_reviews, settlement,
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

/// The group's source endpoints, one per member in its order.
pub struct Sources<'a> {
    pub identity: Endpoint<'a>,
    pub marketplace: Endpoint<'a>,
    pub payments: Endpoint<'a>,
    pub settlement: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 4] {
        [
            self.identity,
            self.marketplace,
            self.payments,
            self.settlement,
        ]
    }
}

/// Identity, Marketplace, Payments, then Settlement under the group lease,
/// each from its own source endpoint. None means contention. The result is
/// returned only once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Accounts, Reviews, Fraud, Holds),
        &sources.members(),
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over its four
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Accounts, Reviews, Fraud, Holds),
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
        (Accounts, Reviews, Fraud, Holds),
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

/// A row's one text column.
fn text(row: &Row) -> Result<Option<String>, Error> {
    row.try_get::<_, Option<String>>(0)
        .map_err(|_| Error::State)
}

/// The first row's text, or none without a row.
fn first(rows: &[Row]) -> Result<Option<String>, Error> {
    rows.first().map_or(Ok(None), text)
}

/// The incumbent's `refreshInstrumentClusterAccounts` and
/// `refreshAddressClusterAccounts` for a key it does not skip.
async fn refresh_sharing(
    handler: &Handler<'_>,
    cluster: Cluster,
    key: String,
    at: &Option<String>,
) -> Result<(), Error> {
    for row in &run(handler, &cluster.accounts(key)).await? {
        run(handler, &cluster.refresh(text(row)?, at.clone())).await?;
    }
    Ok(())
}

async fn apply(handler: &Handler<'_>, plan: Result<Option<Plan>, Stop>) -> Result<(), Error> {
    let steps = match plan {
        Ok(Some(steps)) => steps,
        Ok(None) => return Ok(()),
        // A throw in the incumbent quarantines the stream on both sides.
        Err(Stop::Poison(_)) => return Err(Error::Handler),
        // A row the incumbent stalls on itself (a non-object payload) or
        // applies in a form this port does not build: stall the group rather
        // than quarantine its stream.
        Err(Stop::Data | Stop::Coercion(_)) => return Err(Error::State),
    };
    let mut previous = None;
    for step in steps {
        match step {
            Step::Run(statement) => {
                run(handler, &statement).await?;
            }
            Step::ReadPrevious(read) => previous = first(&run(handler, &read).await?)?,
            Step::RefreshPrevious { cluster, at } => {
                if let Some(key) = previous.take().filter(|key: &String| !key.is_empty()) {
                    refresh_sharing(handler, cluster, key, &at).await?;
                }
            }
            Step::RefreshSharing { cluster, key, at } => {
                refresh_sharing(handler, cluster, key, &at).await?;
            }
            Step::RefreshReturned { update, at } => {
                let returned = first(&run(handler, &update).await?)?;
                if let Some(account) = returned.filter(|account| !account.is_empty()) {
                    run(handler, &refresh_reviews(Some(account), at)).await?;
                }
            }
            Step::RefreshEach { update, at } => {
                let mut accounts: Vec<Option<String>> = Vec::new();
                for row in &run(handler, &update).await? {
                    let account = text(row)?;
                    if !accounts.contains(&account) {
                        accounts.push(account);
                    }
                }
                for account in accounts {
                    run(handler, &refresh_reviews(account, at.clone())).await?;
                }
            }
        }
    }
    Ok(())
}

// context.json: the group resets by replay alone, over its four subscriptions.
struct Accounts;
impl Projection for Accounts {
    const REPLAY: Replay = IDENTITY;
    const ORDER: u32 = IDENTITY_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, identity(row)).await
    }
}

struct Reviews;
impl Projection for Reviews {
    const REPLAY: Replay = MARKETPLACE;
    const ORDER: u32 = MARKETPLACE_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, marketplace(row)).await
    }
}

struct Fraud;
impl Projection for Fraud {
    const REPLAY: Replay = PAYMENTS;
    const ORDER: u32 = PAYMENTS_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, payments(row)).await
    }
}

struct Holds;
impl Projection for Holds {
    const REPLAY: Replay = SETTLEMENT;
    const ORDER: u32 = SETTLEMENT_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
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
            TextBind(None).to_sql(&Type::BOOL, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
        assert_eq!(format!("{:?}", TextBind(Some("acc"))), "TextBind");
    }
}
