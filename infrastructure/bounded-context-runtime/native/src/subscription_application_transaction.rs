use std::future::Future;

use crate::{
    ApplicationClaim, ApplicationCompletion, ApplicationError, ApplicationEvent,
    ApplicationFailureKind, ApplicationLease, ApplicationOperation, ApplicationReply,
    ClaimedApplication, claim_subscription_application, subscription_application::completed,
};

#[derive(Debug, Eq, PartialEq)]
pub enum SubscriptionHandlerProgress {
    Complete {
        output_global_positions: Option<Vec<i64>>,
    },
    CascadeIncomplete {
        refreshed: u64,
    },
}

pub trait SubscriptionEvent {
    fn application_identity(&self) -> ApplicationEvent<'_>;
}

/// One target transaction on one connection. Begin must install the
/// transaction's deadlines before returning. Handler writes use this same
/// transaction; cancellation must roll it back or discard the connection.
pub trait SubscriptionApplicationTransaction<T> {
    type Error;

    fn begin(&mut self) -> impl Future<Output = Result<(), Self::Error>>;
    fn ledger(
        &mut self,
        op: ApplicationOperation<'_>,
    ) -> impl Future<Output = Result<ApplicationReply, Self::Error>>;
    /// Executes the operations in this order and returns the replies in it. None
    /// depends on the reply to another, so a target may send them all at once. The
    /// first that fails is the failure of all.
    fn ledger_all(
        &mut self,
        operations: &[ApplicationOperation<'_>],
    ) -> impl Future<Output = Result<Vec<ApplicationReply>, Self::Error>> {
        async move {
            let mut replies = Vec::with_capacity(operations.len());
            for operation in operations {
                replies.push(self.ledger(*operation).await?);
            }
            Ok(replies)
        }
    }
    fn apply(
        &mut self,
        event: &T,
    ) -> impl Future<Output = Result<SubscriptionHandlerProgress, Self::Error>>;
    fn commit(&mut self) -> impl Future<Output = Result<(), Self::Error>>;
    fn rollback(&mut self) -> impl Future<Output = Result<(), Self::Error>>;

    /// Whether the rollback just confirmed also cleared what the handler was
    /// refused for. The event is then applied once more, as one attempt.
    fn cleared(&mut self) -> bool {
        false
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum AppliedSubscriptionEvent {
    AlreadyApplied,
    Applied,
    /// The chunk committed, but this event must be revisited without
    /// checkpointing over it.
    CascadeIncomplete {
        refreshed: u64,
    },
}

#[derive(Debug, Eq, PartialEq)]
pub enum ApplySubscriptionEventCause<E> {
    LeaseLost,
    Begin(E),
    Ledger(ApplicationError<E>),
    Handler(E),
    CommitUnconfirmed(E),
}

#[derive(Debug, Eq, PartialEq)]
pub struct ApplySubscriptionEventError<E> {
    pub cause: ApplySubscriptionEventCause<E>,
    pub rollback_failure: Option<E>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum RecordedApplicationFailure {
    AlreadyApplied,
    Recorded,
}

/// After an application has rolled back, claim the failure receipt in a
/// fresh transaction. A concurrent successful application wins over failure.
/// Poison stream quarantine is a separate subsequent operation.
pub async fn record_subscription_application_failure<
    T: SubscriptionEvent,
    D: SubscriptionApplicationTransaction<T>,
>(
    db: &mut D,
    key: &str,
    event: &T,
    lease: ApplicationLease<'_>,
    kind: ApplicationFailureKind,
    message: &str,
    lease_active: impl FnMut() -> bool,
) -> Result<RecordedApplicationFailure, ApplySubscriptionEventError<D::Error>> {
    use ApplySubscriptionEventCause::Ledger;
    let identity = event.application_identity();
    with_application_transaction(db, lease_active, async |db: &mut D, active: &mut _| {
        let claim =
            claim_subscription_application(key, identity, lease, &mut *active, async |op| {
                db.ledger(op).await
            })
            .await
            .map_err(Ledger)?;
        match claim {
            ApplicationClaim::AlreadyApplied => Ok(RecordedApplicationFailure::AlreadyApplied),
            ApplicationClaim::Claimed(claim) => {
                claim
                    .finish(
                        ApplicationCompletion::Failed { kind, message },
                        active,
                        async |op| db.ledger(op).await,
                    )
                    .await
                    .map_err(Ledger)?;
                Ok(RecordedApplicationFailure::Recorded)
            }
        }
    })
    .await
}

/// Port of the leased, individual-event application transaction. Blocked
/// stream selection and failure recording belong to the surrounding replay
/// loop, not this transaction.
pub async fn apply_subscription_event<
    T: SubscriptionEvent,
    D: SubscriptionApplicationTransaction<T>,
>(
    db: &mut D,
    key: &str,
    event: &T,
    lease: ApplicationLease<'_>,
    mut lease_active: impl FnMut() -> bool,
) -> Result<AppliedSubscriptionEvent, ApplySubscriptionEventError<D::Error>> {
    let first = attempt(db, key, event, lease, &mut lease_active).await;
    let refused = matches!(
        first,
        Err(ApplySubscriptionEventError {
            cause: ApplySubscriptionEventCause::Handler(_),
            rollback_failure: None,
        })
    );
    if refused && db.cleared() {
        attempt(db, key, event, lease, lease_active).await
    } else {
        first
    }
}

async fn attempt<T: SubscriptionEvent, D: SubscriptionApplicationTransaction<T>>(
    db: &mut D,
    key: &str,
    event: &T,
    lease: ApplicationLease<'_>,
    lease_active: impl FnMut() -> bool,
) -> Result<AppliedSubscriptionEvent, ApplySubscriptionEventError<D::Error>> {
    use ApplySubscriptionEventCause::{Handler, LeaseLost, Ledger};
    let identity = event.application_identity();
    with_application_transaction(
        db,
        lease_active,
        async |db: &mut D, lease_active: &mut _| {
            let claim = claim_subscription_application(
                key,
                identity,
                lease,
                &mut *lease_active,
                async |op| db.ledger(op).await,
            )
            .await
            .map_err(Ledger)?;

            let outcome = match claim {
                ApplicationClaim::AlreadyApplied => AppliedSubscriptionEvent::AlreadyApplied,
                ApplicationClaim::Claimed(claim) => {
                    if !lease_active() {
                        return Err(LeaseLost);
                    }
                    let progress = db.apply(event).await.map_err(Handler)?;
                    if !lease_active() {
                        return Err(LeaseLost);
                    }
                    match progress {
                        SubscriptionHandlerProgress::CascadeIncomplete { refreshed } => {
                            AppliedSubscriptionEvent::CascadeIncomplete { refreshed }
                        }
                        SubscriptionHandlerProgress::Complete {
                            output_global_positions,
                        } => {
                            let clear = ApplicationOperation::ClearCascade {
                                key,
                                event_id: identity.id,
                            };
                            let output = output_global_positions.as_deref();
                            complete_application(db, Some(clear), &claim, output, lease_active)
                                .await
                                .map_err(Ledger)?;
                            AppliedSubscriptionEvent::Applied
                        }
                    }
                }
            };
            Ok(outcome)
        },
    )
    .await
}

/// Marks the claimed event applied, behind the removal of its cascade's cursors where
/// there may be some. The lease is asked for before the two and after them, and the
/// caller's commit follows only then.
pub(crate) async fn complete_application<T, D: SubscriptionApplicationTransaction<T>>(
    db: &mut D,
    clear: Option<ApplicationOperation<'_>>,
    claim: &ClaimedApplication<'_>,
    output_positions: Option<&[i64]>,
    lease_active: &mut impl FnMut() -> bool,
) -> Result<(), ApplicationError<D::Error>> {
    use ApplicationError::{InvalidReply, LeaseLost, Query};
    let completion = claim.completion(ApplicationCompletion::Applied { output_positions })?;
    if !lease_active() {
        return Err(LeaseLost);
    }
    let clears = clear.is_some();
    let operations: Vec<_> = clear.into_iter().chain([completion]).collect();
    let replies = db.ledger_all(&operations).await.map_err(Query)?;
    if !lease_active() {
        return Err(LeaseLost);
    }
    match replies.as_slice() {
        [ApplicationReply::Affected(_), reply] if clears => completed(reply),
        [reply] if !clears => completed(reply),
        _ => Err(InvalidReply),
    }
}

async fn with_application_transaction<T, D, R, F>(
    db: &mut D,
    mut lease_active: F,
    work: impl AsyncFnOnce(&mut D, &mut F) -> Result<R, ApplySubscriptionEventCause<D::Error>>,
) -> Result<R, ApplySubscriptionEventError<D::Error>>
where
    D: SubscriptionApplicationTransaction<T>,
    F: FnMut() -> bool,
{
    use ApplySubscriptionEventCause::{Begin, CommitUnconfirmed, LeaseLost};
    if !lease_active() {
        return Err(ApplySubscriptionEventError {
            cause: LeaseLost,
            rollback_failure: None,
        });
    }
    let result = async {
        db.begin().await.map_err(Begin)?;
        let outcome = work(db, &mut lease_active).await?;
        if !lease_active() {
            return Err(LeaseLost);
        }
        db.commit().await.map_err(CommitUnconfirmed)?;
        Ok(outcome)
    }
    .await;

    match result {
        Ok(outcome) => Ok(outcome),
        Err(cause) => Err(ApplySubscriptionEventError {
            cause,
            rollback_failure: db.rollback().await.err(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        QuarantineSubscriptionEventError, QuarantinedSubscriptionEvent, SubscriptionPoison,
        SubscriptionPoisonTarget, quarantine_failed_subscription_event,
    };
    use std::cell::Cell;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    struct Event;
    impl SubscriptionEvent for Event {
        fn application_identity(&self) -> ApplicationEvent<'_> {
            ApplicationEvent {
                id: "event",
                stream_id: "stream",
                stream_version: 1,
                global_position: 42,
                event_type: "Changed",
            }
        }
    }

    #[derive(Default)]
    struct Recorder<'a> {
        steps: Vec<&'static str>,
        open: bool,
        applied: bool,
        incomplete: bool,
        stale_completion: bool,
        failure: Option<&'static str>,
        /// How many rollbacks report that they cleared a refusal.
        clears: usize,
        /// Whether clearing ends the refusal.
        clearing_helps: bool,
        lose_lease_in_handler: Option<&'a Cell<bool>>,
        lose_lease_after_poison: Option<&'a Cell<bool>>,
        expected_failure: Option<ApplicationFailureKind>,
    }

    impl SubscriptionApplicationTransaction<Event> for Recorder<'_> {
        type Error = &'static str;

        async fn begin(&mut self) -> Result<(), Self::Error> {
            assert!(!self.open);
            self.steps.push("begin");
            self.open = true;
            Ok(())
        }

        async fn ledger(
            &mut self,
            op: ApplicationOperation<'_>,
        ) -> Result<ApplicationReply, Self::Error> {
            assert!(self.open);
            Ok(match op {
                ApplicationOperation::Insert { .. } => {
                    self.steps.push("insert");
                    ApplicationReply::Status((!self.applied).then(|| "started".into()))
                }
                ApplicationOperation::Lock { .. } => {
                    self.steps.push("lock");
                    ApplicationReply::Status(Some("applied".into()))
                }
                ApplicationOperation::ClearCascade { key, event_id } => {
                    assert_eq!((key, event_id), ("items:catalog:v3", "event"));
                    self.steps.push("clear");
                    ApplicationReply::Affected(0)
                }
                ApplicationOperation::Complete {
                    token, completion, ..
                } => {
                    assert_eq!(token, 12);
                    if let Some(kind) = self.expected_failure {
                        assert_eq!(
                            completion,
                            ApplicationCompletion::Failed {
                                kind,
                                message: "handler refused"
                            }
                        );
                        assert_eq!(
                            completion.status(),
                            match kind {
                                ApplicationFailureKind::Transient => "transient",
                                ApplicationFailureKind::Poison => "poison",
                            }
                        );
                        assert_eq!(completion.error_message(), Some("handler refused"));
                        assert_eq!(completion.output_positions(), None);
                    } else {
                        assert_eq!(completion.status(), "applied");
                        assert_eq!(
                            completion.output_positions(),
                            Some([9_007_199_254_740_995].as_slice())
                        );
                    }
                    self.steps.push("complete");
                    ApplicationReply::Affected(u64::from(!self.stale_completion))
                }
                ApplicationOperation::Reclaim { .. } => panic!("unexpected reclaim"),
            })
        }

        async fn apply(&mut self, _: &Event) -> Result<SubscriptionHandlerProgress, Self::Error> {
            assert!(self.open);
            self.steps.push("apply");
            if let Some(active) = self.lose_lease_in_handler {
                active.set(false);
            }
            if self.failure == Some("apply") {
                return Err("apply");
            }
            Ok(if self.incomplete {
                SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 27 }
            } else {
                SubscriptionHandlerProgress::Complete {
                    output_global_positions: Some(vec![9_007_199_254_740_995]),
                }
            })
        }

        async fn commit(&mut self) -> Result<(), Self::Error> {
            assert!(self.open);
            self.steps.push("commit");
            if self.failure == Some("commit") {
                return Err("commit");
            }
            self.open = false;
            Ok(())
        }

        async fn rollback(&mut self) -> Result<(), Self::Error> {
            self.steps.push("rollback");
            self.open = false;
            if self.failure == Some("commit") {
                Err("rollback")
            } else {
                Ok(())
            }
        }

        fn cleared(&mut self) -> bool {
            let cleared = self.clears > 0;
            self.clears = self.clears.saturating_sub(1);
            if cleared && self.clearing_helps {
                self.failure = None;
            }
            cleared
        }
    }

    impl SubscriptionPoisonTarget<Event> for Recorder<'_> {
        async fn upsert_poison_event(
            &mut self,
            statement: &'static str,
            poison: SubscriptionPoison<'_>,
            event: ApplicationEvent<'_>,
        ) -> Result<(), Self::Error> {
            assert!(!self.open);
            assert!(statement.starts_with("INSERT INTO event_projection_poison_events"));
            assert_eq!(poison.projection_key, "items:catalog:v3");
            assert_eq!(poison.projection_name, "items");
            assert_eq!(poison.target_context_name, "discovery");
            assert_eq!(poison.source_context_name, "catalog");
            assert_eq!(poison.subscription_version, 3);
            assert_eq!(poison.message, "handler refused");
            assert_eq!(poison.stack, Some("synthetic stack"));
            assert_eq!((event.id, event.event_type), ("event", "Changed"));
            assert_eq!(
                (event.stream_id, event.stream_version, event.global_position),
                ("stream", 1, 42)
            );
            self.steps.push("poison");
            if let Some(active) = self.lose_lease_after_poison {
                active.set(false);
            }
            if self.failure == Some("poison") {
                Err("poison")
            } else {
                Ok(())
            }
        }

        async fn upsert_poison_blocked_stream(
            &mut self,
            statement: &'static str,
            key: &str,
            stream_id: &str,
            position: i64,
            version: i64,
        ) -> Result<(), Self::Error> {
            assert!(!self.open);
            assert!(statement.starts_with("INSERT INTO event_projection_blocked_streams"));
            assert_eq!(
                (key, stream_id, position, version),
                ("items:catalog:v3", "stream", 42, 1)
            );
            self.steps.push("block");
            if self.failure == Some("block") {
                Err("block")
            } else {
                Ok(())
            }
        }
    }

    fn quarantine(
        db: &mut Recorder<'_>,
    ) -> Result<QuarantinedSubscriptionEvent, QuarantineSubscriptionEventError<&'static str>> {
        let active = db.lose_lease_after_poison;
        let future = quarantine_failed_subscription_event(
            db,
            SubscriptionPoison {
                projection_key: "items:catalog:v3",
                projection_name: "items",
                target_context_name: "discovery",
                source_context_name: "catalog",
                subscription_version: 3,
                message: "handler refused",
                stack: Some("synthetic stack"),
            },
            &Event,
            ApplicationLease {
                owner_id: "worker",
                fencing_token: 12,
            },
            || active.is_none_or(Cell::get),
        );
        let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("in-memory quarantine unexpectedly yielded");
        };
        assert!(!db.open);
        result
    }

    #[test]
    fn quarantine_waits_for_the_receipt_and_both_writes_but_skips_applied_events() {
        use QuarantineSubscriptionEventError::{
            LeaseLost, RecordFailure, UpsertBlockedStream, UpsertPoison,
        };
        let kind = Some(ApplicationFailureKind::Poison);
        let mut db = Recorder {
            expected_failure: kind,
            ..Default::default()
        };
        assert_eq!(
            quarantine(&mut db),
            Ok(QuarantinedSubscriptionEvent::Quarantined)
        );
        assert_eq!(
            db.steps,
            ["begin", "insert", "complete", "commit", "poison", "block"]
        );

        let mut db = Recorder {
            applied: true,
            ..Default::default()
        };
        assert_eq!(
            quarantine(&mut db),
            Ok(QuarantinedSubscriptionEvent::AlreadyApplied)
        );
        assert_eq!(db.steps, ["begin", "insert", "lock", "commit"]);

        let mut db = Recorder {
            expected_failure: kind,
            failure: Some("commit"),
            ..Default::default()
        };
        assert!(matches!(
            quarantine(&mut db),
            Err(RecordFailure(ApplySubscriptionEventError {
                cause: ApplySubscriptionEventCause::CommitUnconfirmed("commit"),
                ..
            }))
        ));
        assert_eq!(
            db.steps,
            ["begin", "insert", "complete", "commit", "rollback"]
        );

        let mut db = Recorder {
            expected_failure: kind,
            failure: Some("poison"),
            ..Default::default()
        };
        assert_eq!(quarantine(&mut db), Err(UpsertPoison("poison")));
        assert_eq!(
            db.steps,
            ["begin", "insert", "complete", "commit", "poison"]
        );

        let active = Cell::new(true);
        let mut db = Recorder {
            expected_failure: kind,
            lose_lease_after_poison: Some(&active),
            ..Default::default()
        };
        assert_eq!(quarantine(&mut db), Err(LeaseLost));
        assert_eq!(
            db.steps,
            ["begin", "insert", "complete", "commit", "poison"]
        );

        let mut db = Recorder {
            expected_failure: kind,
            failure: Some("block"),
            ..Default::default()
        };
        assert_eq!(quarantine(&mut db), Err(UpsertBlockedStream("block")));
        assert_eq!(
            db.steps,
            ["begin", "insert", "complete", "commit", "poison", "block"]
        );
    }

    fn run(
        db: &mut Recorder<'_>,
    ) -> Result<AppliedSubscriptionEvent, ApplySubscriptionEventError<&'static str>> {
        let active = db.lose_lease_in_handler;
        let future = apply_subscription_event(
            db,
            "items:catalog:v3",
            &Event,
            ApplicationLease {
                owner_id: "worker",
                fencing_token: 12,
            },
            || active.is_none_or(Cell::get),
        );
        let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("in-memory transaction unexpectedly yielded");
        };
        assert!(!db.open);
        result
    }

    #[test]
    fn an_event_whose_refusal_the_rollback_cleared_is_applied_once_more() {
        let refused = ["begin", "insert", "apply", "rollback"];
        let mut db = Recorder {
            failure: Some("apply"),
            clears: 1,
            clearing_helps: true,
            ..Default::default()
        };
        assert_eq!(run(&mut db), Ok(AppliedSubscriptionEvent::Applied));
        assert_eq!(db.steps[..4], refused);
        assert_eq!(
            db.steps[4..],
            ["begin", "insert", "apply", "clear", "complete", "commit"]
        );

        // Never a third time, and not at all when nothing was cleared.
        for (clears, attempts) in [(5, 2), (0, 1)] {
            let mut db = Recorder {
                failure: Some("apply"),
                clears,
                ..Default::default()
            };
            assert!(matches!(
                run(&mut db),
                Err(ApplySubscriptionEventError {
                    cause: ApplySubscriptionEventCause::Handler("apply"),
                    rollback_failure: None,
                })
            ));
            assert_eq!(db.steps, refused.repeat(attempts));
        }

        // Only a refused handler: a lost lease ends the attempt.
        let active = Cell::new(true);
        let mut db = Recorder {
            lose_lease_in_handler: Some(&active),
            clears: 1,
            ..Default::default()
        };
        assert!(matches!(
            run(&mut db),
            Err(ApplySubscriptionEventError {
                cause: ApplySubscriptionEventCause::LeaseLost,
                ..
            })
        ));
        assert_eq!(db.steps, refused);
    }

    fn record(
        db: &mut Recorder<'_>,
        kind: ApplicationFailureKind,
    ) -> Result<RecordedApplicationFailure, ApplySubscriptionEventError<&'static str>> {
        let future = record_subscription_application_failure(
            db,
            "items:catalog:v3",
            &Event,
            ApplicationLease {
                owner_id: "worker",
                fencing_token: 12,
            },
            kind,
            "handler refused",
            || true,
        );
        let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("in-memory transaction unexpectedly yielded");
        };
        assert!(!db.open);
        result
    }

    #[test]
    fn failure_record_uses_the_fenced_ledger_without_running_handlers_or_overwriting_applied() {
        for kind in [
            ApplicationFailureKind::Transient,
            ApplicationFailureKind::Poison,
        ] {
            let mut db = Recorder {
                expected_failure: Some(kind),
                ..Default::default()
            };
            assert_eq!(
                record(&mut db, kind),
                Ok(RecordedApplicationFailure::Recorded)
            );
            assert_eq!(db.steps, ["begin", "insert", "complete", "commit"]);
        }
        let mut db = Recorder {
            applied: true,
            ..Default::default()
        };
        assert_eq!(
            record(&mut db, ApplicationFailureKind::Poison),
            Ok(RecordedApplicationFailure::AlreadyApplied)
        );
        assert_eq!(db.steps, ["begin", "insert", "lock", "commit"]);

        let kind = ApplicationFailureKind::Transient;
        let mut db = Recorder {
            expected_failure: Some(kind),
            stale_completion: true,
            ..Default::default()
        };
        assert_eq!(
            record(&mut db, kind),
            Err(ApplySubscriptionEventError {
                cause: ApplySubscriptionEventCause::Ledger(ApplicationError::StaleFence),
                rollback_failure: None,
            })
        );
        assert_eq!(db.steps, ["begin", "insert", "complete", "rollback"]);
    }

    #[test]
    fn only_the_finished_event_clears_its_cascade_and_marks_the_ledger() {
        let mut db = Recorder::default();
        assert_eq!(run(&mut db), Ok(AppliedSubscriptionEvent::Applied));
        assert_eq!(
            db.steps,
            ["begin", "insert", "apply", "clear", "complete", "commit"]
        );

        let mut db = Recorder {
            incomplete: true,
            ..Default::default()
        };
        assert_eq!(
            run(&mut db),
            Ok(AppliedSubscriptionEvent::CascadeIncomplete { refreshed: 27 })
        );
        assert_eq!(db.steps, ["begin", "insert", "apply", "commit"]);

        let mut db = Recorder {
            applied: true,
            ..Default::default()
        };
        assert_eq!(run(&mut db), Ok(AppliedSubscriptionEvent::AlreadyApplied));
        assert_eq!(db.steps, ["begin", "insert", "lock", "commit"]);
    }

    #[test]
    fn rolls_back_errors_and_does_not_report_an_ambiguous_commit_as_applied() {
        let mut db = Recorder {
            stale_completion: true,
            ..Default::default()
        };
        assert_eq!(
            run(&mut db),
            Err(ApplySubscriptionEventError {
                cause: ApplySubscriptionEventCause::Ledger(ApplicationError::StaleFence),
                rollback_failure: None,
            })
        );
        assert_eq!(
            db.steps,
            ["begin", "insert", "apply", "clear", "complete", "rollback"]
        );

        let mut db = Recorder {
            failure: Some("apply"),
            ..Default::default()
        };
        assert_eq!(
            run(&mut db),
            Err(ApplySubscriptionEventError {
                cause: ApplySubscriptionEventCause::Handler("apply"),
                rollback_failure: None,
            })
        );
        assert_eq!(db.steps, ["begin", "insert", "apply", "rollback"]);

        let active = Cell::new(true);
        let mut db = Recorder {
            lose_lease_in_handler: Some(&active),
            ..Default::default()
        };
        assert_eq!(
            run(&mut db),
            Err(ApplySubscriptionEventError {
                cause: ApplySubscriptionEventCause::LeaseLost,
                rollback_failure: None,
            })
        );
        assert_eq!(db.steps, ["begin", "insert", "apply", "rollback"]);

        let mut db = Recorder {
            failure: Some("commit"),
            ..Default::default()
        };
        assert_eq!(
            run(&mut db),
            Err(ApplySubscriptionEventError {
                cause: ApplySubscriptionEventCause::CommitUnconfirmed("commit"),
                rollback_failure: Some("rollback"),
            })
        );
        assert_eq!(
            db.steps,
            [
                "begin", "insert", "apply", "clear", "complete", "commit", "rollback"
            ]
        );
    }
}
