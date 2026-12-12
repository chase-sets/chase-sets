use crate::{
    EVENT_TYPES, KEY, PROJECTION,
    postgres::{Error, Receipt, source::Source, target::Target},
};
use chase_sets_bounded_context_runtime::*;
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) async fn pass(
    s: &Source,
    t: &mut Target<'_>,
    owner: &str,
    token: i64,
    active: &impl Fn() -> bool,
) -> Result<Receipt, Error> {
    let prep = prepare_subscription_replay(
        KEY,
        active,
        async |sql, k| t.recovery(sql, k).await,
        async |sql, k, table| s.head(sql, k, table).await,
    )
    .await
    .map_err(|_| Error::Recovery)?;
    let page = prep
        .read_page(
            SubscriptionPageSelection {
                event_types: &EVENT_TYPES,
                stream_prefixes: &[],
                limit: 100,
            },
            active,
            async |sql, k, table| s.head(sql, k, table).await,
            async |stmt| s.page(stmt).await,
        )
        .await
        .map_err(|_| Error::Source)?;
    let lease = SubscriptionCheckpointLease {
        projection: PROJECTION,
        source_context: "catalog",
        subscription_version: 2,
        owner,
        fencing_token: token,
    };
    let mut clock = IdleCheckpointClock::default();
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64
    };
    let (checkpoint, processed) = match page.into_idle() {
        Ok(idle) => {
            let r = idle
                .settle(lease, &mut clock, now, true, active, async |op| {
                    t.write_checkpoint(op).await
                })
                .await
                .map_err(|_| Error::Cursor)?;
            (r.last_global_position, 0)
        }
        Err(page) => {
            let r = page
                .apply_batched(
                    t,
                    ApplySubscriptionPageSettings {
                        lease,
                        policy: SubscriptionErrorPolicy::StrictPerStream,
                        checkpoint_stride: 100.try_into().unwrap(),
                        settle_idle_checkpoints: true,
                        target_context: "discovery",
                        batch_bounded_cascades: false,
                        budget_escalation_ms: 60_000.try_into().unwrap(),
                    },
                    &mut clock,
                    now,
                    active,
                    |e| EVENT_TYPES.contains(&e.kind.as_str()),
                    |err| SubscriptionHandlerFailure {
                        kind: if matches!(err, Error::Handler) {
                            SubscriptionHandlerFailureKind::Permanent
                        } else {
                            SubscriptionHandlerFailureKind::Transient
                        },
                        message: if matches!(err, Error::Handler) {
                            "category mutation rejected"
                        } else {
                            "category transaction interrupted"
                        },
                        stack: None,
                    },
                )
                .await
                .map_err(|_| Error::Database)?;
            (r.last_checkpointed_global_position, r.processed)
        }
    };
    let confirmed = load_checkpoint_recovery_state(KEY, async |sql, k| t.recovery(sql, k).await)
        .await
        .map_err(|_| Error::Recovery)?;
    if !active() || confirmed.recovery_required || confirmed.checkpoint != Some(checkpoint) {
        return Err(Error::Cursor);
    }
    Ok(Receipt::Applied {
        checkpoint,
        processed,
    })
}
