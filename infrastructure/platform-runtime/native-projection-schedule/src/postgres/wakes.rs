//! What a worker without Node does of the wake relay: it hears of commits, and keeps the relay's cursors
//! for a TypeScript worker that may follow it. It stores no wakes, since the schedule finds every event
//! by itself.
use super::{Control, STEP_LIMIT, cause, failure};
use crate::{Cause, Failure};
use chase_sets_managed_postgres::{PeerLoss, connect_hearing};
use chase_sets_platform_runtime::WorkerLeaseRow;
use std::{sync::Arc, time::Duration};
use tokio::{sync::Notify, time::timeout};
use tokio_postgres::types::Type;

const LISTEN: &str = "LISTEN platform_event_store_commits";

/// A session that only listens says nothing by itself, so a lost peer is looked for.
const PEER_LOSS: PeerLoss = PeerLoss {
    quiet: Duration::from_secs(30),
    probe_every: Duration::from_secs(10),
    probes: 3,
};

/// $1 to $3 are the relay's lease, $4 the source and $5 the position. Never moves a cursor back.
const KEEP: &str = "WITH active_lease AS (
  SELECT 1 FROM platform_control_leases
  WHERE lease_name = $1 AND owner_id = $2 AND fencing_token = $3 AND expires_at > now()
), kept AS (
  INSERT INTO platform_projection_wake_relay_cursors AS cursor (
    source_context_name, last_fanout_position, last_required_cursor, owner_id, fencing_token, metadata, updated_at
  )
  SELECT $4, $5, $4 || ':' || $5::text, $2, $3, '{\"reason\":\"native-schedule\"}'::jsonb, now()
  FROM active_lease
  ON CONFLICT (source_context_name) DO UPDATE SET
    last_fanout_position = EXCLUDED.last_fanout_position,
    last_required_cursor = EXCLUDED.last_required_cursor,
    owner_id = EXCLUDED.owner_id,
    fencing_token = EXCLUDED.fencing_token,
    metadata = cursor.metadata || EXCLUDED.metadata,
    updated_at = now()
  WHERE cursor.last_fanout_position < EXCLUDED.last_fanout_position
)
SELECT 1 FROM active_lease";

/// Listens for the commits of a database, past its pooler, and calls `heard` for them: once at the
/// beginning, for what came before, and once for those that come close together. Ends when it cannot
/// listen or its connection is lost.
pub async fn listen(url: &str, heard: impl Fn()) -> Failure {
    let news = Arc::new(Notify::new());
    let rings = Arc::clone(&news);
    let opening = connect_hearing(url, PEER_LOSS, move || rings.notify_one());
    let (db, driver) = match timeout(STEP_LIMIT, opening).await {
        Ok(Ok(opened)) => opened,
        Ok(Err(error)) => return cause(&error).into(),
        Err(_) => return Cause::Deadline.into(),
    };
    let listening = async {
        match timeout(STEP_LIMIT, db.client().batch_execute(LISTEN)).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return failure(error),
            Err(_) => return Cause::Deadline.into(),
        }
        loop {
            heard();
            news.notified().await;
        }
    };
    tokio::select! {
        _ = driver => Cause::Connect.into(),
        failure = listening => failure,
    }
}

impl Control<'_> {
    /// Moves the relay's cursor of a source on to `position`, up to which every append has settled.
    /// False when the lease is no longer this one.
    pub async fn keep_cursor(
        &self,
        lease: &WorkerLeaseRow,
        source: &str,
        position: i64,
    ) -> Result<bool, Failure> {
        self.any(
            KEEP,
            &[
                (&lease.lease_name, Type::TEXT),
                (&lease.owner_id, Type::TEXT),
                (&lease.fencing_token, Type::INT8),
                (&source, Type::TEXT),
                (&position, Type::INT8),
            ],
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The parity spec compares what both leave.
    #[test]
    fn it_listens_where_the_event_stores_tell() {
        let store = include_str!("../../../../event-core-postgres/event-store.ts");
        let channel = LISTEN.strip_prefix("LISTEN ").expect("a channel");
        let named = format!("DEFAULT_EVENT_STORE_WAKE_NOTIFICATION_CHANNEL = \"{channel}\"");
        assert!(store.contains(&named));
    }
}
