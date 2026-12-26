//! What each pass clears up before it claims (`recoverExpiredClaimedOperations`).
//! Each function is one transaction of the incumbent's, and `at` is the instant
//! they all share.
use super::{Bind, count, rows};
use crate::sql;
use crate::write_back::{Ended, REPORTED, WriteBack};
use chase_sets_projection_runner::postgres::append::{Context, Decided};
use chase_sets_projection_runner::postgres::{Audit, Error, Handler};

/// Who the worker's reports are by.
pub(crate) const USER: &str = "usr_channels_worker";

/// Order pulls whose claim ran out may be claimed again.
pub async fn order_pulls(handler: &Handler<'_>, at: &str) -> Result<u64, Error> {
    count(handler, sql::ORDER_PULLS_EXPIRED, &[Bind::text(at)]).await
}

/// Live exports whose claim ran out may be claimed again.
pub async fn live_exports(handler: &Handler<'_>, at: &str) -> Result<u64, Error> {
    count(handler, sql::LIVE_EXPORTS_EXPIRED, &[Bind::text(at)]).await
}

/// Write-backs whose claim ran out end unknown, and Fulfillment is told so.
pub async fn write_backs(handler: &mut Handler<'_>, at: &str) -> Result<u64, Error> {
    end(handler, sql::WRITE_BACKS_EXPIRED, Ended::LeaseExpired, at).await
}

/// `endWorkOfDisconnectedConnections`: work nobody can claim any more ends.
pub async fn disconnected(handler: &mut Handler<'_>, at: &str) -> Result<u64, Error> {
    let listings = count(handler, sql::DISCONNECTED_LISTINGS, &[Bind::text(at)]).await?;
    let write_backs = end(
        handler,
        sql::DISCONNECTED_WRITE_BACKS,
        Ended::NotConnected,
        at,
    )
    .await?;
    Ok(listings + write_backs)
}

/// `expireReadyToShipCanaries`.
pub async fn canaries(handler: &Handler<'_>, at: &str) -> Result<u64, Error> {
    count(handler, sql::CANARIES_EXPIRED, &[Bind::text(at)]).await
}

/// Ends the write-backs `sql` names and reports each (`reportTrackingWriteBack`).
async fn end(
    handler: &mut Handler<'_>,
    sql: &'static str,
    ended: Ended,
    at: &str,
) -> Result<u64, Error> {
    let found = rows(handler, sql, &[Bind::text(at)]).await?;
    // The incumbent reads every row before it reports the first.
    let read = found.iter().map(WriteBack::read);
    let work: Vec<WriteBack> = read.collect::<Option<_>>().ok_or(Error::State)?;
    for write_back in &work {
        let context = Context {
            audit: Audit {
                tenant_id: write_back.tenant.clone(),
                performed_by_user_id: USER.into(),
                for_account_id: write_back.account.clone(),
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        };
        let events = [Decided {
            kind: REPORTED,
            payload: write_back.reported(ended, at),
        }];
        handler
            .append(&context, &write_back.stream(), 0, &events)
            .await?;
    }
    Ok(work.len() as u64)
}
