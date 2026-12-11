const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended('event_subscription_checkpoints:' || $1::text, 0))";

const LOAD_RECOVERY_STATE: &str = r#"SELECT checkpoint.last_global_position,
       recovery.last_global_position AS recovery_global_position
FROM event_subscription_checkpoints AS checkpoint
LEFT JOIN event_projection_recovery_markers AS recovery
  ON recovery.projection_kind = 'subscription'
 AND recovery.projection_key = checkpoint.checkpoint_key
WHERE checkpoint.checkpoint_key = $1"#;

const SAVE: &str = r#"WITH saved_checkpoint AS (
    INSERT INTO event_subscription_checkpoints (
        checkpoint_key,
        projection_name,
        source_context_name,
        subscription_version,
        last_global_position,
        lease_owner_id,
        lease_fencing_token,
        updated_at
    ) VALUES ($1, $2, $3, $4, $5::bigint, $6, $7::bigint, now())
    ON CONFLICT (checkpoint_key)
    DO UPDATE SET
        last_global_position = CASE
            WHEN NOT EXISTS (
                SELECT 1
                FROM event_projection_recovery_markers AS recovery
                WHERE recovery.projection_kind = 'subscription'
                    AND recovery.projection_key = event_subscription_checkpoints.checkpoint_key
                    AND recovery.last_global_position >= event_subscription_checkpoints.last_global_position
            ) THEN EXCLUDED.last_global_position
            ELSE GREATEST(event_subscription_checkpoints.last_global_position, EXCLUDED.last_global_position)
        END,
        lease_owner_id = EXCLUDED.lease_owner_id,
        lease_fencing_token = GREATEST(
            COALESCE(event_subscription_checkpoints.lease_fencing_token, 0),
            COALESCE(EXCLUDED.lease_fencing_token, 0)
        ),
        updated_at = EXCLUDED.updated_at
    WHERE EXCLUDED.lease_fencing_token IS NULL
        OR event_subscription_checkpoints.lease_fencing_token IS NULL
        OR EXCLUDED.lease_fencing_token >= event_subscription_checkpoints.lease_fencing_token
    RETURNING checkpoint_key, last_global_position, updated_at
)
INSERT INTO event_projection_recovery_markers (
    projection_kind,
    projection_key,
    last_global_position,
    updated_at
)
SELECT 'subscription', checkpoint_key, last_global_position, updated_at
FROM saved_checkpoint
ON CONFLICT (projection_kind, projection_key)
DO UPDATE SET
    last_global_position = GREATEST(
        event_projection_recovery_markers.last_global_position,
        EXCLUDED.last_global_position
    ),
    updated_at = EXCLUDED.updated_at"#;

#[derive(Clone, Copy, Debug)]
pub struct FencedCheckpointBindings<'a> {
    pub key: &'a str,
    pub projection: &'a str,
    pub source_context: &'a str,
    pub subscription_version: i32,
    pub global_position: i64,
    pub owner: &'a str,
    pub fencing_token: i64,
}

#[derive(Clone, Copy, Debug)]
pub enum CheckpointOperation<'a> {
    Begin,
    Lock(&'a str),
    Save(FencedCheckpointBindings<'a>),
    Commit,
    Rollback,
}

impl CheckpointOperation<'_> {
    pub fn statement(self) -> &'static str {
        match self {
            Self::Begin => "BEGIN",
            Self::Lock(_) => LOCK,
            Self::Save(_) => SAVE,
            Self::Commit => "COMMIT",
            Self::Rollback => "ROLLBACK",
        }
    }
}

pub struct FencedCheckpoint<'a> {
    key: String,
    projection: &'a str,
    source_context: &'a str,
    version: i32,
    position: i64,
    owner: &'a str,
    token: i64,
}

#[derive(Debug, Eq, PartialEq)]
pub enum CheckpointWriteCause<E> {
    LeaseLost,
    StaleFence,
    Transport(E),
    CommitUnconfirmed(E),
}

#[derive(Debug, Eq, PartialEq)]
pub struct CheckpointWriteError<E> {
    pub cause: CheckpointWriteCause<E>,
    pub rollback_failure: Option<E>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CheckpointRecoveryRow {
    pub last_global_position: i64,
    pub recovery_global_position: Option<i64>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CheckpointRecoveryState {
    pub checkpoint: Option<i64>,
    pub recovery_required: bool,
}

#[derive(Debug, Eq, PartialEq)]
pub enum CheckpointRecoveryReadError<E> {
    Query(E),
    NegativePosition,
}

/// Read the checkpoint and its marker in a single snapshot. The caller's
/// executor must decode both PostgreSQL bigint columns without rounding.
pub async fn load_checkpoint_recovery_state<E>(
    checkpoint_key: &str,
    query: impl AsyncFnOnce(&'static str, &str) -> Result<Option<CheckpointRecoveryRow>, E>,
) -> Result<CheckpointRecoveryState, CheckpointRecoveryReadError<E>> {
    let Some(row) = query(LOAD_RECOVERY_STATE, checkpoint_key)
        .await
        .map_err(CheckpointRecoveryReadError::Query)?
    else {
        return Ok(CheckpointRecoveryState {
            checkpoint: None,
            recovery_required: false,
        });
    };
    let checkpoint = row.last_global_position;
    let marker = row.recovery_global_position;
    if checkpoint < 0 || marker.is_some_and(|position| position < 0) {
        return Err(CheckpointRecoveryReadError::NegativePosition);
    }
    Ok(CheckpointRecoveryState {
        checkpoint: Some(checkpoint),
        recovery_required: checkpoint != 0 && marker.is_none_or(|position| position < checkpoint),
    })
}

impl<'a> FencedCheckpoint<'a> {
    /// This is the worker path. An absent or unparseable lease must never
    /// fall back to the separate, unfenced inline-write capability.
    pub fn new(
        projection: &'a str,
        source_context: &'a str,
        version: i32,
        position: i64,
        owner: &'a str,
        token: i64,
    ) -> Option<Self> {
        if version < 1 || position < 0 || token < 1 || owner.is_empty() {
            return None;
        }
        Some(Self {
            key: format!("{projection}:{source_context}:v{version}"),
            projection,
            source_context,
            version,
            position,
            owner,
            token,
        })
    }

    pub(crate) fn key(&self) -> &str {
        &self.key
    }

    /// The executor is a single caller-owned checkpoint connection. It must
    /// apply its transaction deadlines and roll back or discard the session if
    /// this future is cancelled before a confirmed commit.
    /// The active check observes this particular lease, not merely its receipt.
    /// No SQL error or ambiguous commit is retried here.
    pub async fn persist<E>(
        &self,
        mut lease_active: impl FnMut() -> bool,
        mut execute: impl AsyncFnMut(CheckpointOperation<'_>) -> Result<u64, E>,
    ) -> Result<(), CheckpointWriteError<E>> {
        use CheckpointOperation::{Begin, Commit, Lock, Rollback, Save};
        use CheckpointWriteCause::{CommitUnconfirmed, LeaseLost, StaleFence, Transport};

        if !lease_active() {
            return Err(CheckpointWriteError {
                cause: LeaseLost,
                rollback_failure: None,
            });
        }
        let result: Result<(), CheckpointWriteCause<E>> = async {
            execute(Begin).await.map_err(Transport)?;
            if !lease_active() {
                return Err(LeaseLost);
            }
            execute(Lock(&self.key)).await.map_err(Transport)?;
            if !lease_active() {
                return Err(LeaseLost);
            }
            let rows = execute(Save(FencedCheckpointBindings {
                key: &self.key,
                projection: self.projection,
                source_context: self.source_context,
                subscription_version: self.version,
                global_position: self.position,
                owner: self.owner,
                fencing_token: self.token,
            }))
            .await
            .map_err(Transport)?;
            if !lease_active() {
                return Err(LeaseLost);
            }
            if rows == 0 {
                return Err(StaleFence);
            }
            execute(Commit).await.map_err(CommitUnconfirmed)?;
            Ok(())
        }
        .await;
        match result {
            Ok(()) => Ok(()),
            Err(cause) => Err(CheckpointWriteError {
                cause,
                rollback_failure: execute(Rollback).await.err(),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::future::pending;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    #[test]
    fn refuses_invalid_identity_values_without_a_write() {
        for (version, position, owner, token) in [
            (0, 1, "worker", 3),
            (1, -1, "worker", 3),
            (1, 1, "", 3),
            (1, 1, "worker", 0),
        ] {
            assert!(
                FencedCheckpoint::new("items", "catalog", version, position, owner, token)
                    .is_none()
            );
        }
        assert!(FencedCheckpoint::new("items", "catalog", 1, 0, "worker", i64::MAX).is_some());
    }

    #[test]
    fn pending_lock_cannot_allow_a_write_or_commit() {
        let work = FencedCheckpoint::new("items", "catalog", 1, 1, "worker", 1).unwrap();
        let locked = Cell::new(false);
        let future = work.persist(
            || true,
            async |operation| match operation {
                CheckpointOperation::Begin => Ok::<_, ()>(0),
                CheckpointOperation::Lock(key) => {
                    assert_eq!(key, "items:catalog:v1");
                    locked.set(true);
                    pending().await
                }
                _ => panic!("operation attempted before the checkpoint lock was acquired"),
            },
        );
        assert!(matches!(
            pin!(future).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ));
        assert!(locked.get());
    }
}
