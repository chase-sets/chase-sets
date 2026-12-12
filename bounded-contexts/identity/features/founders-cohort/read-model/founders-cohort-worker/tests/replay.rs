use std::cell::Cell;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_bounded_context_runtime::{
    ApplicationCompletion, ApplicationEvent, ApplicationLease, ApplicationOperation,
    ApplicationReply, ApplySubscriptionPageError, BlockedStreamRow, CheckpointOperation,
    CheckpointRecoveryRow, IdleCheckpointClock, PrepareSubscriptionReplayError,
    ReadSubscriptionPageError, SubscriptionApplicationTransaction,
    SubscriptionHandlerFailureEvidence, SubscriptionHandlerProgress, SubscriptionPageTarget,
    SubscriptionPoison, SubscriptionPoisonTarget, SubscriptionStreamTarget,
};
use chase_sets_event_core_postgres_read_model::{EventPageParam, EventPageStatement};
use chase_sets_identity_founders_cohort_worker::{
    CHECKPOINT_KEY, FounderClaim, FounderClaimPgRow, FounderClaimRowError, FounderClaimSource,
    FounderClaimTarget, FounderCohortEvent, FounderPassError, FounderPassResult,
    FounderReadPageError, OwnedFounderCohortEvent, run_claim_pass, upsert_founder_claim,
};
use serde_json::json;

const SOURCE_HEAD: &str = "9007199254740995";
const POSITION: i64 = 9_007_199_254_740_995;
const LEASE: ApplicationLease<'static> = ApplicationLease {
    owner_id: "fixture-owner",
    fencing_token: 17,
};
const EVENT: FounderCohortEvent<'static> = FounderCohortEvent {
    envelope: ApplicationEvent {
        id: "evt_first_founder",
        stream_id: "identity.founders-cohort-global",
        stream_version: 1,
        global_position: POSITION,
        event_type: "identity.founders-cohort.founder-number-claimed",
    },
    claim: Some(FounderClaim {
        account_id: "acct_founder",
        founder_number: 1,
        qualifying_act_type: "offer-submitted",
        qualifying_act_id: "offer_fixture",
        claimed_at: "2026-01-01T12:00:00.000Z",
    }),
};

#[derive(Default)]
struct Target {
    application_open: bool,
    pending_claim: bool,
    pending_receipt: bool,
    committed_claims: u32,
    applied: bool,
    checkpoint_open: bool,
    checkpoint: Option<i64>,
    pending_checkpoint: Option<i64>,
    refuse_receipt: bool,
    refuse_checkpoint: bool,
    recovery_reads: u8,
    recovered_checkpoint: Option<CheckpointRecoveryRow>,
    steps: Vec<&'static str>,
}

impl FounderClaimTarget for Target {
    async fn read_checkpoint_recovery(
        &mut self,
        sql: &'static str,
        key: &str,
    ) -> Result<Option<CheckpointRecoveryRow>, Self::Error> {
        assert!(!self.application_open && !self.checkpoint_open);
        assert!(sql.contains("LEFT JOIN event_projection_recovery_markers"));
        assert_eq!(key, CHECKPOINT_KEY);
        self.recovery_reads += 1;
        Ok(self.recovered_checkpoint)
    }
}

#[derive(Default)]
struct Source {
    reads: Cell<u8>,
    invalid_tail: bool,
}

impl FounderClaimSource for Source {
    type Error = &'static str;

    async fn read_head(
        &self,
        sql: &'static str,
        lock: i64,
        table: &'static str,
    ) -> Result<Option<String>, Self::Error> {
        assert!(sql.contains("pg_advisory_xact_lock"));
        assert_eq!(lock, -8_041_932_795_057_830_931);
        assert_eq!(table, "event_store_events");
        let call = self.reads.get();
        assert!(call < 2);
        self.reads.set(call + 1);
        Ok(Some(SOURCE_HEAD.into()))
    }

    async fn read_claim_rows(
        &self,
        page: EventPageStatement<'_>,
    ) -> Result<Vec<FounderClaimPgRow>, Self::Error> {
        assert_eq!(self.reads.replace(3), 2);
        assert_eq!(
            page.params(),
            [
                EventPageParam::Position(0),
                EventPageParam::Position(POSITION),
                EventPageParam::TextArray(vec![EVENT.envelope.event_type]),
                EventPageParam::Text("identity"),
                EventPageParam::LikePrefix("identity.".into()),
                EventPageParam::Limit(100),
            ]
        );
        assert!(!page.sql().contains("events.tenant_id ="));
        let claim = EVENT.claim.unwrap();
        let mut row = FounderClaimPgRow {
            event_id: EVENT.envelope.id.to_owned(),
            stream_id: EVENT.envelope.stream_id.to_owned(),
            stream_version: EVENT.envelope.stream_version,
            global_position: EVENT.envelope.global_position,
            event_type: EVENT.envelope.event_type.to_owned(),
            payload: json!({
                "accountId": claim.account_id,
                "founderNumber": claim.founder_number,
                "qualifyingActType": claim.qualifying_act_type,
                "qualifyingActId": claim.qualifying_act_id,
                "claimedAt": claim.claimed_at,
            }),
        };
        if self.invalid_tail {
            let tail = FounderClaimPgRow {
                event_id: "evt_bad_payload".into(),
                stream_id: row.stream_id.clone(),
                stream_version: row.stream_version + 1,
                global_position: row.global_position,
                event_type: row.event_type.clone(),
                payload: json!([]),
            };
            row.global_position -= 1;
            Ok(vec![row, tail])
        } else {
            Ok(vec![row])
        }
    }
}

impl SubscriptionApplicationTransaction<OwnedFounderCohortEvent> for Target {
    type Error = &'static str;

    async fn begin(&mut self) -> Result<(), Self::Error> {
        assert!(!self.application_open && !self.checkpoint_open);
        self.application_open = true;
        self.steps.push("begin-application");
        Ok(())
    }

    async fn ledger(
        &mut self,
        op: ApplicationOperation<'_>,
    ) -> Result<ApplicationReply, Self::Error> {
        assert!(self.application_open);
        match op {
            ApplicationOperation::Insert { key, event, lease } => {
                assert_eq!((key, event.id), (CHECKPOINT_KEY, EVENT.envelope.id));
                assert_eq!(
                    (lease.owner_id, lease.fencing_token),
                    (LEASE.owner_id, LEASE.fencing_token)
                );
                self.steps.push("claim-event");
                Ok(ApplicationReply::Status(
                    (!self.applied).then(|| "started".into()),
                ))
            }
            ApplicationOperation::Lock { key, event_id } => {
                assert_eq!((key, event_id), (CHECKPOINT_KEY, EVENT.envelope.id));
                assert!(self.applied);
                self.steps.push("read-applied");
                Ok(ApplicationReply::Status(Some("applied".into())))
            }
            ApplicationOperation::ClearCascade { .. } => Ok(ApplicationReply::Affected(0)),
            ApplicationOperation::Complete {
                token,
                completion:
                    ApplicationCompletion::Applied {
                        output_positions: None,
                    },
                ..
            } => {
                assert!(self.pending_claim);
                assert_eq!(token, LEASE.fencing_token);
                self.steps.push("write-receipt");
                self.pending_receipt = !self.refuse_receipt;
                Ok(ApplicationReply::Affected(u64::from(self.pending_receipt)))
            }
            _ => panic!("unexpected ledger operation"),
        }
    }

    async fn apply(
        &mut self,
        event: &OwnedFounderCohortEvent,
    ) -> Result<SubscriptionHandlerProgress, Self::Error> {
        upsert_founder_claim(event, async |sql, bindings| {
            assert!(self.application_open && !self.pending_claim);
            assert!(sql.starts_with("INSERT INTO identity_founder_claims"));
            assert_eq!(Some(bindings.claim), EVENT.claim);
            assert_eq!(bindings.last_stream_version, EVENT.envelope.stream_version);
            self.steps.push("write-founder");
            self.pending_claim = true;
            Ok::<_, &'static str>(())
        })
        .await
        .expect("valid fixture claim");
        Ok(SubscriptionHandlerProgress::Complete {
            output_global_positions: None,
        })
    }

    async fn commit(&mut self) -> Result<(), Self::Error> {
        assert!(self.application_open);
        assert_eq!(self.pending_claim, self.pending_receipt);
        self.application_open = false;
        self.committed_claims += u32::from(std::mem::take(&mut self.pending_claim));
        self.applied |= std::mem::take(&mut self.pending_receipt);
        self.steps.push("commit-application");
        Ok(())
    }

    async fn rollback(&mut self) -> Result<(), Self::Error> {
        self.application_open = false;
        self.pending_claim = false;
        self.pending_receipt = false;
        self.steps.push("rollback-application");
        Ok(())
    }
}

impl SubscriptionStreamTarget<OwnedFounderCohortEvent> for Target {
    async fn read_blocked_stream(
        &mut self,
        _: &'static str,
        key: &str,
        stream: &str,
    ) -> Result<Option<BlockedStreamRow>, Self::Error> {
        assert_eq!((key, stream), (CHECKPOINT_KEY, EVENT.envelope.stream_id));
        self.steps.push("read-blocked-stream");
        Ok(None)
    }

    async fn record_deferred(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Self::Error> {
        panic!("stream is not blocked")
    }
}

impl SubscriptionPoisonTarget<OwnedFounderCohortEvent> for Target {
    async fn upsert_poison_event(
        &mut self,
        _: &'static str,
        _: SubscriptionPoison<'_>,
        _: ApplicationEvent<'_>,
    ) -> Result<(), Self::Error> {
        panic!("transaction and checkpoint failures are not handler failures")
    }

    async fn upsert_poison_blocked_stream(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Self::Error> {
        panic!("stream must not be blocked")
    }
}

impl SubscriptionPageTarget<OwnedFounderCohortEvent> for Target {
    async fn write_checkpoint(&mut self, op: CheckpointOperation<'_>) -> Result<u64, Self::Error> {
        assert!(!self.application_open && self.applied);
        match op {
            CheckpointOperation::Begin => {
                assert!(!self.checkpoint_open);
                self.checkpoint_open = true;
                self.steps.push("begin-checkpoint");
            }
            CheckpointOperation::Lock(key) => {
                assert!(self.checkpoint_open);
                assert_eq!(key, CHECKPOINT_KEY);
            }
            CheckpointOperation::Save(bindings) => {
                assert!(self.checkpoint_open);
                assert_eq!(bindings.key, CHECKPOINT_KEY);
                assert_eq!(
                    (bindings.projection, bindings.source_context),
                    ("identity-founders-cohort-projection", "identity")
                );
                assert_eq!(bindings.subscription_version, 1);
                assert_eq!(
                    (bindings.owner, bindings.fencing_token),
                    (LEASE.owner_id, LEASE.fencing_token)
                );
                assert_eq!(bindings.global_position, POSITION);
                self.steps.push("save-checkpoint");
                if self.refuse_checkpoint {
                    return Err("checkpoint unavailable");
                }
                self.pending_checkpoint = Some(bindings.global_position);
            }
            CheckpointOperation::Commit => {
                assert!(self.checkpoint_open);
                self.checkpoint_open = false;
                self.checkpoint = self.pending_checkpoint.take();
                self.steps.push("commit-checkpoint");
            }
            CheckpointOperation::Rollback => {
                self.checkpoint_open = false;
                self.pending_checkpoint = None;
                self.steps.push("rollback-checkpoint");
            }
        }
        Ok(1)
    }

    async fn read_application_age_ms(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
    ) -> Result<Option<f64>, Self::Error> {
        panic!("no transaction-budget overrun")
    }
}

async fn run_from_empty_checkpoint(
    target: &mut Target,
) -> Result<i64, FounderPassError<&'static str, &'static str>> {
    assert_eq!(target.checkpoint, None);
    let source = Source::default();
    let result = run_claim_pass(
        target,
        &source,
        LEASE,
        false,
        &mut IdleCheckpointClock::default(),
        || 1_000,
        || true,
        |_: &&str| -> SubscriptionHandlerFailureEvidence<'_> {
            panic!("ledger and checkpoint refusals cannot be classified as handler failures")
        },
    )
    .await;
    assert_eq!(source.reads.get(), 3);
    result.map(|result| match result {
        FounderPassResult::Applied(page) => page.last_checkpointed_global_position,
        FounderPassResult::Idle(_) => panic!("fixture has a pending claim"),
    })
}

fn complete<T>(future: impl Future<Output = T>) -> T {
    let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
        panic!("recorder unexpectedly yielded");
    };
    result
}

#[test]
fn refuses_an_unrecovered_target_before_the_first_source_read() {
    complete(async {
        let mut target = Target {
            recovered_checkpoint: Some(CheckpointRecoveryRow {
                last_global_position: POSITION,
                recovery_global_position: Some(POSITION - 1),
            }),
            ..Default::default()
        };
        let source = Source::default();
        let result = run_claim_pass(
            &mut target,
            &source,
            LEASE,
            false,
            &mut IdleCheckpointClock::default(),
            || 1_000,
            || true,
            |_: &&str| panic!("no handler could run"),
        )
        .await;
        assert_eq!(
            result,
            Err(FounderPassError::Prepare(
                PrepareSubscriptionReplayError::RecoveryRequired,
            ))
        );
        assert_eq!(target.recovery_reads, 1);
        assert_eq!(source.reads.get(), 0);
        assert!(target.steps.is_empty());
    });
}

#[test]
fn a_bad_source_row_refuses_the_whole_page_before_any_application() {
    complete(async {
        let mut target = Target::default();
        let source = Source {
            invalid_tail: true,
            ..Default::default()
        };
        let result = run_claim_pass(
            &mut target,
            &source,
            LEASE,
            false,
            &mut IdleCheckpointClock::default(),
            || 1_000,
            || true,
            |_: &&str| panic!("no handler could run"),
        )
        .await;
        assert_eq!(
            result,
            Err(FounderPassError::Page(ReadSubscriptionPageError::Events(
                FounderReadPageError::Row {
                    index: 1,
                    refusal: FounderClaimRowError::PayloadIsNotAnObject,
                },
            )))
        );
        assert_eq!(source.reads.get(), 3);
        assert_eq!(target.recovery_reads, 1);
        assert!(target.steps.is_empty());
        assert_eq!((target.committed_claims, target.checkpoint), (0, None));
    });
}

#[test]
fn receipt_refusal_rolls_back_the_founder_upsert_before_checkpointing() {
    complete(async {
        let mut target = Target {
            refuse_receipt: true,
            ..Default::default()
        };
        assert!(matches!(
            run_from_empty_checkpoint(&mut target).await,
            Err(FounderPassError::Apply(ApplySubscriptionPageError::Event(
                _
            )))
        ));
        assert_eq!(
            target.steps,
            [
                "read-blocked-stream",
                "begin-application",
                "claim-event",
                "write-founder",
                "write-receipt",
                "rollback-application"
            ]
        );
        assert!(!target.applied && !target.application_open);
        assert_eq!((target.committed_claims, target.checkpoint), (0, None));
    });
}

#[test]
fn after_checkpoint_refusal_the_committed_receipt_prevents_a_second_founder_upsert() {
    complete(async {
        let mut target = Target {
            refuse_checkpoint: true,
            ..Default::default()
        };
        assert!(matches!(
            run_from_empty_checkpoint(&mut target).await,
            Err(FounderPassError::Apply(
                ApplySubscriptionPageError::Checkpoint(_)
            ))
        ));
        assert_eq!(
            target.steps,
            [
                "read-blocked-stream",
                "begin-application",
                "claim-event",
                "write-founder",
                "write-receipt",
                "commit-application",
                "begin-checkpoint",
                "save-checkpoint",
                "rollback-checkpoint"
            ]
        );
        assert!(target.applied && !target.application_open && !target.checkpoint_open);
        assert_eq!((target.committed_claims, target.checkpoint), (1, None));

        target.refuse_checkpoint = false;
        target.steps.clear();
        assert_eq!(run_from_empty_checkpoint(&mut target).await, Ok(POSITION));
        assert_eq!(
            target.steps,
            [
                "read-blocked-stream",
                "begin-application",
                "claim-event",
                "read-applied",
                "commit-application",
                "begin-checkpoint",
                "save-checkpoint",
                "commit-checkpoint"
            ]
        );
        assert_eq!(
            (target.committed_claims, target.checkpoint),
            (1, Some(POSITION))
        );
    });
}
