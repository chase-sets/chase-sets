const INSERT: &str = r#"INSERT INTO event_subscription_applications (
    projection_key,
    event_id,
    stream_id,
    stream_version,
    global_position,
    event_type,
    status,
    error_message,
    lease_owner_id,
    lease_fencing_token,
    started_at,
    updated_at
) VALUES ($1, $2, $3, $4::bigint, $5::bigint, $6, 'started', NULL, $7, $8::bigint, now(), now())
ON CONFLICT (projection_key, event_id)
DO NOTHING
RETURNING status"#;

const LOCK: &str = r#"SELECT status
FROM event_subscription_applications
WHERE projection_key = $1
  AND event_id = $2
FOR UPDATE"#;

const RECLAIM: &str = r#"UPDATE event_subscription_applications
SET status = 'started',
    error_message = NULL,
    lease_owner_id = $3,
    lease_fencing_token = $4::bigint,
    updated_at = now()
WHERE projection_key = $1
  AND event_id = $2
  AND status <> 'applied'
  AND (
    $4::bigint IS NULL
    OR lease_fencing_token IS NULL
    OR $4::bigint >= lease_fencing_token
  )"#;

const COMPLETE: &str = r#"UPDATE event_subscription_applications
SET status = $3,
    error_message = $4,
    output_global_positions = $6::bigint[],
    updated_at = now()
WHERE projection_key = $1
  AND event_id = $2
  AND ($5::bigint IS NULL OR lease_fencing_token = $5::bigint)"#;

const CLEAR_CASCADE: &str =
    "DELETE FROM event_projection_cascade_progress WHERE projection_key = $1 AND event_id = $2";

#[derive(Clone, Copy, Debug)]
pub struct ApplicationEvent<'a> {
    pub id: &'a str,
    pub stream_id: &'a str,
    pub stream_version: i64,
    pub global_position: i64,
    pub event_type: &'a str,
}

impl ApplicationEvent<'_> {
    pub(crate) fn valid_for_lease(self, key: &str, lease: ApplicationLease<'_>) -> bool {
        !key.is_empty()
            && !self.id.is_empty()
            && !self.stream_id.is_empty()
            && !self.event_type.is_empty()
            && self.stream_version > 0
            && self.global_position >= 0
            && !lease.owner_id.is_empty()
            && lease.fencing_token > 0
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ApplicationLease<'a> {
    pub owner_id: &'a str,
    pub fencing_token: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApplicationFailureKind {
    Transient,
    Poison,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApplicationCompletion<'a> {
    Applied {
        output_positions: Option<&'a [i64]>,
    },
    Failed {
        kind: ApplicationFailureKind,
        message: &'a str,
    },
}

impl<'a> ApplicationCompletion<'a> {
    pub fn status(self) -> &'static str {
        match self {
            Self::Applied { .. } => "applied",
            Self::Failed {
                kind: ApplicationFailureKind::Transient,
                ..
            } => "transient",
            Self::Failed {
                kind: ApplicationFailureKind::Poison,
                ..
            } => "poison",
        }
    }

    pub fn error_message(self) -> Option<&'a str> {
        match self {
            Self::Applied { .. } => None,
            Self::Failed { message, .. } => Some(message),
        }
    }

    pub fn output_positions(self) -> Option<&'a [i64]> {
        match self {
            Self::Applied { output_positions } => output_positions,
            Self::Failed { .. } => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum ApplicationOperation<'a> {
    Insert {
        key: &'a str,
        event: ApplicationEvent<'a>,
        lease: ApplicationLease<'a>,
    },
    Lock {
        key: &'a str,
        event_id: &'a str,
    },
    Reclaim {
        key: &'a str,
        event_id: &'a str,
        lease: ApplicationLease<'a>,
    },
    Complete {
        key: &'a str,
        event_id: &'a str,
        token: i64,
        completion: ApplicationCompletion<'a>,
    },
    ClearCascade {
        key: &'a str,
        event_id: &'a str,
    },
}

impl ApplicationOperation<'_> {
    pub fn statement(self) -> &'static str {
        match self {
            Self::Insert { .. } => INSERT,
            Self::Lock { .. } => LOCK,
            Self::Reclaim { .. } => RECLAIM,
            Self::Complete { .. } => COMPLETE,
            Self::ClearCascade { .. } => CLEAR_CASCADE,
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum ApplicationReply {
    Status(Option<String>),
    Affected(u64),
}

#[derive(Debug, Eq, PartialEq)]
pub enum ApplicationError<E> {
    InvalidInput,
    LeaseLost,
    MissingApplication,
    StaleFence,
    InvalidReply,
    Query(E),
}

#[derive(Debug)]
pub enum ApplicationClaim<'a> {
    AlreadyApplied,
    Claimed(ClaimedApplication<'a>),
}

#[derive(Debug)]
pub struct ClaimedApplication<'a> {
    key: &'a str,
    event_id: &'a str,
    token: i64,
}

/// The caller owns the target transaction and must execute every operation
/// on that same transaction, including handler effects and completion.
pub async fn claim_subscription_application<'a, E>(
    key: &'a str,
    event: ApplicationEvent<'a>,
    lease: ApplicationLease<'_>,
    lease_active: impl FnMut() -> bool,
    execute: impl AsyncFnMut(ApplicationOperation<'_>) -> Result<ApplicationReply, E>,
) -> Result<ApplicationClaim<'a>, ApplicationError<E>> {
    claim_from(key, event, lease, None, lease_active, execute).await
}

/// The claim of an event whose insert this transaction may have executed before, with
/// the reply to it.
pub(crate) async fn claim_from<'a, E>(
    key: &'a str,
    event: ApplicationEvent<'a>,
    lease: ApplicationLease<'_>,
    inserted: Option<ApplicationReply>,
    mut lease_active: impl FnMut() -> bool,
    mut execute: impl AsyncFnMut(ApplicationOperation<'_>) -> Result<ApplicationReply, E>,
) -> Result<ApplicationClaim<'a>, ApplicationError<E>> {
    use ApplicationError::{
        InvalidInput, InvalidReply, LeaseLost, MissingApplication, Query, StaleFence,
    };
    if !event.valid_for_lease(key, lease) {
        return Err(InvalidInput);
    }
    if !lease_active() {
        return Err(LeaseLost);
    }

    let claimed = || {
        ApplicationClaim::Claimed(ClaimedApplication {
            key,
            event_id: event.id,
            token: lease.fencing_token,
        })
    };
    let inserted = match inserted {
        Some(reply) => reply,
        None => execute(ApplicationOperation::Insert { key, event, lease })
            .await
            .map_err(Query)?,
    };
    if !lease_active() {
        return Err(LeaseLost);
    }
    match inserted {
        ApplicationReply::Status(Some(status)) if status == "started" => return Ok(claimed()),
        ApplicationReply::Status(None) => (),
        _ => return Err(InvalidReply),
    }

    let locked = execute(ApplicationOperation::Lock {
        key,
        event_id: event.id,
    })
    .await
    .map_err(Query)?;
    if !lease_active() {
        return Err(LeaseLost);
    }
    match locked {
        ApplicationReply::Status(Some(status)) if status == "applied" => {
            return Ok(ApplicationClaim::AlreadyApplied);
        }
        ApplicationReply::Status(Some(status))
            if matches!(status.as_str(), "started" | "poison" | "transient") => {}
        ApplicationReply::Status(_) => return Err(MissingApplication),
        _ => return Err(InvalidReply),
    }

    let reclaimed = execute(ApplicationOperation::Reclaim {
        key,
        event_id: event.id,
        lease,
    })
    .await
    .map_err(Query)?;
    if !lease_active() {
        return Err(LeaseLost);
    }
    match reclaimed {
        ApplicationReply::Affected(1) => Ok(claimed()),
        ApplicationReply::Affected(0) => Err(StaleFence),
        _ => Err(InvalidReply),
    }
}

impl ClaimedApplication<'_> {
    /// Mark successful handler effects as applied in the transaction that
    /// issued this claim. Do not commit an error result.
    pub async fn complete<E>(
        self,
        output_positions: Option<&[i64]>,
        lease_active: impl FnMut() -> bool,
        execute: impl AsyncFnOnce(ApplicationOperation<'_>) -> Result<ApplicationReply, E>,
    ) -> Result<(), ApplicationError<E>> {
        self.finish(
            ApplicationCompletion::Applied { output_positions },
            lease_active,
            execute,
        )
        .await
    }

    pub(crate) async fn finish<E>(
        self,
        completion: ApplicationCompletion<'_>,
        mut lease_active: impl FnMut() -> bool,
        execute: impl AsyncFnOnce(ApplicationOperation<'_>) -> Result<ApplicationReply, E>,
    ) -> Result<(), ApplicationError<E>> {
        use ApplicationError::{LeaseLost, Query};
        let operation = self.completion(completion)?;
        if !lease_active() {
            return Err(LeaseLost);
        }
        let reply = execute(operation).await.map_err(Query)?;
        if !lease_active() {
            return Err(LeaseLost);
        }
        completed(&reply)
    }

    /// What marks the application. `completed` has to accept the reply to it.
    pub(crate) fn completion<'c, E>(
        &'c self,
        completion: ApplicationCompletion<'c>,
    ) -> Result<ApplicationOperation<'c>, ApplicationError<E>> {
        if completion
            .output_positions()
            .is_some_and(|positions| positions.iter().any(|position| *position < 0))
        {
            return Err(ApplicationError::InvalidInput);
        }
        Ok(ApplicationOperation::Complete {
            key: self.key,
            event_id: self.event_id,
            token: self.token,
            completion,
        })
    }
}

pub(crate) fn completed<E>(reply: &ApplicationReply) -> Result<(), ApplicationError<E>> {
    match reply {
        ApplicationReply::Affected(1) => Ok(()),
        ApplicationReply::Affected(0) => Err(ApplicationError::StaleFence),
        _ => Err(ApplicationError::InvalidReply),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    const EVENT: ApplicationEvent<'static> = ApplicationEvent {
        id: "event",
        stream_id: "stream",
        stream_version: 1,
        global_position: 1,
        event_type: "Changed",
    };
    const LEASE: ApplicationLease<'static> = ApplicationLease {
        owner_id: "worker",
        fencing_token: 7,
    };

    #[test]
    fn losing_the_lease_during_the_claim_never_returns_an_application_permit() {
        let active = Cell::new(true);
        let claim = claim_subscription_application(
            "projection",
            EVENT,
            LEASE,
            || active.get(),
            async |op| {
                assert!(matches!(op, ApplicationOperation::Insert { .. }));
                active.set(false);
                Ok::<_, ()>(ApplicationReply::Status(Some("started".into())))
            },
        );
        assert!(matches!(
            pin!(claim).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(Err(ApplicationError::LeaseLost))
        ));
    }

    #[test]
    fn refuses_completion_after_lease_loss_or_with_invalid_output_positions() {
        let future = async {
            let claim = async || match claim_subscription_application(
                "projection",
                EVENT,
                LEASE,
                || true,
                async |_| Ok::<_, ()>(ApplicationReply::Status(Some("started".into()))),
            )
            .await
            .unwrap()
            {
                ApplicationClaim::Claimed(claim) => claim,
                ApplicationClaim::AlreadyApplied => panic!("inserted ledger row should be claimed"),
            };
            assert_eq!(
                claim()
                    .await
                    .complete::<()>(None, || false, async |_| panic!("lease lost"))
                    .await,
                Err(ApplicationError::LeaseLost),
            );
            assert_eq!(
                claim()
                    .await
                    .complete::<()>(Some(&[-1]), || true, async |_| panic!("invalid output"))
                    .await,
                Err(ApplicationError::InvalidInput),
            );
        };
        assert_eq!(
            pin!(future).poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(())
        );
    }
}
