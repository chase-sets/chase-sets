//! `readSellerFundsHoldReason`: why seller funds must stay pending. The release
//! reads the holds the support hold projection writes, so an event that
//! projection has not applied may be a hold the release cannot see.
use chase_sets_projection_runner::{
    Replay,
    postgres::{Error, Handler, sweeps::Failed},
};
use chase_sets_settlement_support_hold_runner::{PAYMENTS, SETTLEMENT, SUPPORT};
use std::sync::atomic::{AtomicU32, Ordering};

/// The projection's three subscriptions, none of which is limited to a stream prefix.
pub(crate) const SOURCES: [Replay; 3] = [PAYMENTS, SETTLEMENT, SUPPORT];

/// The contexts it reads events in beside Settlement.
pub const FURTHER: &[&str] = &[PAYMENTS.source, SUPPORT.source];

/// The group's `revisionStale`: it was built at another revision and waits for
/// its rebuild. One that never ran has no row and is not stale.
const STALE: &str = "SELECT 1 FROM event_projection_group_revisions WHERE target_context_name = $1 AND projection_name = $2 AND projection_revision <> $3::text::bigint";

/// Where a subscription stands and whether a stream of it is blocked, at one
/// moment. A checkpoint its recovery marker does not vouch for counts as none.
const PLACE: &str = "SELECT COALESCE((SELECT checkpoint.last_global_position FROM event_subscription_checkpoints checkpoint JOIN event_projection_recovery_markers recovery ON recovery.projection_kind = 'subscription' AND recovery.projection_key = checkpoint.checkpoint_key WHERE checkpoint.checkpoint_key = $1 AND recovery.last_global_position >= checkpoint.last_global_position), 0)::bigint, EXISTS (SELECT 1 FROM event_projection_blocked_streams WHERE projection_key = $1 AND state IN ('blocked', 'retrying'))";

/// An event its source holds that it reads and has not come to.
const UNAPPLIED: &str = "SELECT 1 FROM event_store_events WHERE global_position > $1::bigint AND event_type = ANY($2::text[]) LIMIT 1";

/// Every reason, at most one for each source, or none when every recorded hold
/// is known. The checkpoint is read before the source, so progress made
/// meanwhile can only add a reason.
///
/// A source that cannot be read is a reason. Settlement's own database failing
/// ends the pass, which releases nothing either.
pub(super) async fn reasons(handler: &Handler<'_>) -> Result<Vec<Failed>, Error> {
    let revision = PAYMENTS.revision.to_string();
    let stale = handler
        .rows(STALE, &[&PAYMENTS.target, &PAYMENTS.projection, &revision])
        .await?;
    if !stale.is_empty() {
        return Ok(vec![reason("support-holds".into(), "rebuild-due")]);
    }
    let mut reasons = Vec::new();
    for source in SOURCES {
        if let Some(code) = behind(handler, &source).await? {
            reasons.push(reason(format!("support-holds.{}", source.source), code));
        }
    }
    Ok(reasons)
}

async fn behind(handler: &Handler<'_>, source: &Replay) -> Result<Option<&'static str>, Error> {
    let place = handler.rows(PLACE, &[&source.checkpoint]).await?;
    let place = place.first().ok_or(Error::State)?;
    if place.try_get(1).map_err(|_| Error::State)? {
        return Ok(Some("blocked-streams"));
    }
    let position: i64 = place.try_get(0).map_err(|_| Error::State)?;
    let unapplied = if source.source == source.target {
        handler
            .rows(UNAPPLIED, &[&position, &source.event_types])
            .await?
    } else {
        let read = handler
            .read_context(source.source, async |reader| {
                reader
                    .rows(UNAPPLIED, &[&position, &source.event_types])
                    .await
            })
            .await;
        match read {
            Err(Error::Source) => return Ok(Some("source-unreadable")),
            read => read?,
        }
    };
    Ok((!unapplied.is_empty()).then_some("events-unapplied"))
}

fn reason(item: String, code: &str) -> Failed {
    Failed {
        item,
        code: Some(code.into()),
    }
}

/// `HELD_PASSES_BEFORE_WARNING`: a projection that is only catching up is
/// current again well before this many passes in a row.
const NAMED_FROM: u32 = 3;

/// The reasons a pass names. `held` counts the passes in a row that had any, and
/// those before the third name none.
pub(crate) fn named(held: &AtomicU32, reasons: &[Failed]) -> Vec<Failed> {
    if reasons.is_empty() {
        held.store(0, Ordering::Relaxed);
        return Vec::new();
    }
    if held.fetch_add(1, Ordering::Relaxed) + 1 < NAMED_FROM {
        return Vec::new();
    }
    reasons.to_vec()
}
