use crate::{
    IDENTITY, IDENTITY_ORDER, MARKETPLACE, MARKETPLACE_ORDER, MARKETPLACE_STREAM_PREFIXES, Plan,
    Statement as Planned, Stop, Then, identity, marketplace, refresh,
};
use bytes::BytesMut;
use chase_sets_marketplace_offer_runner::postgres::emit_buyer_offers;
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

/// Identity, then Marketplace, under the group lease: each from its own
/// source endpoint, in that order. None means contention. The result is
/// returned only once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    identity: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Accounts, Reviews),
        &[identity, marketplace],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over both
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    identity: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Accounts, Reviews),
        &[identity, marketplace],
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
    identity: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Accounts, Reviews),
        &[identity, marketplace],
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
async fn run(handler: &mut Handler<'_>, planned: &Planned) -> Result<Vec<Row>, Error> {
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

/// `RETURNING subject_account_id`, a NOT NULL text column.
fn subject(row: &Row) -> Result<Option<String>, Error> {
    row.try_get::<_, Option<String>>(0)
        .map_err(|_| Error::State)
}

async fn apply(
    handler: &mut Handler<'_>,
    row: &Fact,
    plan: Result<Option<Plan>, Stop>,
) -> Result<(), Error> {
    let Plan { statement, then } = match plan {
        Ok(Some(plan)) => plan,
        Ok(None) => return Ok(()),
        // A throw in the incumbent quarantines the stream on both sides.
        Err(Stop::Poison(_)) => return Err(Error::Handler),
        // A row the incumbent stalls on itself (a non-object payload) or
        // applies in a form this port does not build: stall the group rather
        // than quarantine its stream.
        Err(Stop::Data | Stop::Coercion(_)) => return Err(Error::State),
    };
    let rows = run(handler, &statement).await?;
    match then {
        Then::Nothing => {}
        Then::PatchOffers { buyer } => {
            // No row: the page already holds this status version or a later one.
            if !rows.is_empty() {
                Box::pin(emit_buyer_offers(handler, row, &buyer, "")).await?;
            }
        }
        Then::Refresh { account, at } => {
            run(handler, &refresh(account, at)).await?;
        }
        Then::RefreshReturned { at } => {
            let returned = match rows.first() {
                Some(row) => subject(row)?,
                None => None,
            };
            if let Some(account) = returned.filter(|a| !a.is_empty()) {
                run(handler, &refresh(Some(account), at)).await?;
            }
        }
        Then::RefreshEach { at } => {
            let mut accounts: Vec<Option<String>> = Vec::new();
            for row in &rows {
                let account = subject(row)?;
                if !accounts.contains(&account) {
                    accounts.push(account);
                }
            }
            for account in accounts {
                run(handler, &refresh(account, at.clone())).await?;
            }
        }
    }
    Ok(())
}

struct Accounts;
impl Projection for Accounts {
    const REPLAY: Replay = IDENTITY;
    const ORDER: u32 = IDENTITY_ORDER;
    // context.json: the group resets by replay alone, over both subscriptions.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row, identity(row)).await
    }
}

struct Reviews;
impl Projection for Reviews {
    const REPLAY: Replay = MARKETPLACE;
    const ORDER: u32 = MARKETPLACE_ORDER;
    const STREAM_PREFIXES: &'static [&'static str] = MARKETPLACE_STREAM_PREFIXES;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row, marketplace(row)).await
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
        assert!(TextBind::accepts(&Type::BOOL));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
    }
}
