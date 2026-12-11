use std::future::Future;
use std::num::{NonZeroU64, NonZeroUsize};

use chase_sets_bounded_context_runtime::{
    ApplicationEvent, ApplicationLease, AppliedSubscriptionPage, ApplySubscriptionPageError,
    ApplySubscriptionPageSettings, CheckpointRecoveryRow, IdleCheckpointClock, IdleCheckpointError,
    IdleCheckpointResult, PrepareSubscriptionReplayError, ReadSubscriptionPageError,
    SubscriptionCheckpointLease, SubscriptionErrorPolicy, SubscriptionEvent,
    SubscriptionHandlerFailureEvidence, SubscriptionPageSelection, SubscriptionPageTarget,
    SubscriptionReplayPage, prepare_subscription_replay,
};
use chase_sets_event_core_postgres_read_model::EventPageStatement;

mod rows;
pub use rows::{FounderClaimPgRow, FounderClaimRowError};

const PROJECTION: &str = "identity-founders-cohort-projection";
const CONTEXT: &str = "identity";
const VERSION: i32 = 1;
pub const CHECKPOINT_KEY: &str = "identity-founders-cohort-projection:identity:v1";
const EVENT_TYPE: &str = "identity.founders-cohort.founder-number-claimed";
const STREAM_PREFIX: &str = "identity.";
const READ_PAGE_LIMIT: u16 = 100;
const CHECKPOINT_BATCH_SIZE: u16 = 100;
const TRANSACTION_BUDGET_ESCALATION_MS: u64 = 300_000;

const UPSERT_CLAIM: &str = r#"INSERT INTO identity_founder_claims (
           account_id,
           founder_number,
           qualifying_act_type,
           qualifying_act_id,
           claimed_at,
           last_stream_version
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id) DO UPDATE
         SET founder_number = EXCLUDED.founder_number,
             qualifying_act_type = EXCLUDED.qualifying_act_type,
             qualifying_act_id = EXCLUDED.qualifying_act_id,
             claimed_at = EXCLUDED.claimed_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE identity_founder_claims.last_stream_version < EXCLUDED.last_stream_version"#;

pub fn selection() -> SubscriptionPageSelection<'static> {
    SubscriptionPageSelection {
        event_types: &[EVENT_TYPE],
        stream_prefixes: &[STREAM_PREFIX],
        limit: READ_PAGE_LIMIT,
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FounderClaim<'a> {
    pub account_id: &'a str,
    pub founder_number: i32,
    pub qualifying_act_type: &'a str,
    pub qualifying_act_id: &'a str,
    pub claimed_at: &'a str,
}

#[derive(Clone, Copy, Debug)]
pub struct FounderCohortEvent<'a> {
    pub envelope: ApplicationEvent<'a>,
    pub claim: Option<FounderClaim<'a>>,
}

impl SubscriptionEvent for FounderCohortEvent<'_> {
    fn application_identity(&self) -> ApplicationEvent<'_> {
        self.envelope
    }
}

impl FounderCohortEvent<'_> {
    pub fn matches_projection(&self) -> bool {
        matches_projection(self.envelope)
    }
}

fn matches_projection(event: ApplicationEvent<'_>) -> bool {
    event.event_type == EVENT_TYPE && event.stream_id.starts_with(STREAM_PREFIX)
}

/// The source may move decoded database rows into a page. The view is valid
/// only while the stored event is alive, including during the target write.
pub trait FounderProjectionEvent: SubscriptionEvent {
    fn claim_view(&self) -> Option<FounderClaim<'_>>;
}

impl FounderProjectionEvent for FounderCohortEvent<'_> {
    fn claim_view(&self) -> Option<FounderClaim<'_>> {
        self.claim
    }
}

#[derive(Debug, Eq, PartialEq)]
pub struct OwnedFounderClaim {
    pub account_id: String,
    pub founder_number: i32,
    pub qualifying_act_type: String,
    pub qualifying_act_id: String,
    pub claimed_at: String,
}

#[derive(Debug, Eq, PartialEq)]
pub struct OwnedFounderCohortEvent {
    pub id: String,
    pub stream_id: String,
    pub stream_version: i64,
    pub global_position: i64,
    pub event_type: String,
    pub claim: Option<OwnedFounderClaim>,
}

impl SubscriptionEvent for OwnedFounderCohortEvent {
    fn application_identity(&self) -> ApplicationEvent<'_> {
        ApplicationEvent {
            id: &self.id,
            stream_id: &self.stream_id,
            stream_version: self.stream_version,
            global_position: self.global_position,
            event_type: &self.event_type,
        }
    }
}

impl FounderProjectionEvent for OwnedFounderCohortEvent {
    fn claim_view(&self) -> Option<FounderClaim<'_>> {
        self.claim.as_ref().map(|claim| FounderClaim {
            account_id: &claim.account_id,
            founder_number: claim.founder_number,
            qualifying_act_type: &claim.qualifying_act_type,
            qualifying_act_id: &claim.qualifying_act_id,
            claimed_at: &claim.claimed_at,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FounderClaimBindings<'a> {
    pub claim: FounderClaim<'a>,
    pub last_stream_version: i64,
}

#[derive(Debug, Eq, PartialEq)]
pub enum FounderProjectionError<E> {
    UnmatchedEvent,
    InvalidPayload,
    Write(E),
}

/// The target must execute this statement inside the current Identity
/// application transaction, on the same connection as the application ledger.
pub async fn upsert_founder_claim<E>(
    event: &impl FounderProjectionEvent,
    execute: impl AsyncFnOnce(&'static str, FounderClaimBindings<'_>) -> Result<(), E>,
) -> Result<(), FounderProjectionError<E>> {
    let envelope = event.application_identity();
    if !matches_projection(envelope) {
        return Err(FounderProjectionError::UnmatchedEvent);
    }
    let claim = event
        .claim_view()
        .ok_or(FounderProjectionError::InvalidPayload)?;
    execute(
        UPSERT_CLAIM,
        FounderClaimBindings {
            claim,
            last_stream_version: envelope.stream_version,
        },
    )
    .await
    .map_err(FounderProjectionError::Write)
}

async fn apply_claim_page<D: FounderClaimTarget>(
    page: SubscriptionReplayPage<'_, OwnedFounderCohortEvent>,
    db: &mut D,
    lease: ApplicationLease<'_>,
    settle_idle_checkpoints: bool,
    clock: &mut IdleCheckpointClock,
    now_ms: impl FnMut() -> i64,
    lease_active: impl FnMut() -> bool,
    mut failure_evidence: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailureEvidence<'e>,
) -> Result<AppliedSubscriptionPage, ApplySubscriptionPageError<D::Error>> {
    page.apply_individually(
        db,
        ApplySubscriptionPageSettings {
            lease: checkpoint_lease(lease),
            policy: SubscriptionErrorPolicy::StrictPerStream,
            checkpoint_stride: NonZeroUsize::new(usize::from(CHECKPOINT_BATCH_SIZE)).unwrap(),
            settle_idle_checkpoints,
            target_context: CONTEXT,
            batch_bounded_cascades: false,
            budget_escalation_ms: NonZeroU64::new(TRANSACTION_BUDGET_ESCALATION_MS).unwrap(),
        },
        clock,
        now_ms,
        lease_active,
        |event| matches_projection(event.application_identity()),
        |error| failure_evidence(error).classify(),
    )
    .await
}

fn checkpoint_lease(lease: ApplicationLease<'_>) -> SubscriptionCheckpointLease<'_> {
    SubscriptionCheckpointLease {
        projection: PROJECTION,
        source_context: CONTEXT,
        subscription_version: VERSION,
        owner: lease.owner_id,
        fencing_token: lease.fencing_token,
    }
}

pub trait FounderClaimSource {
    type Error;

    fn read_head(
        &self,
        statement: &'static str,
        append_lock: i64,
        table: &'static str,
    ) -> impl Future<Output = Result<Option<String>, Self::Error>>;

    fn read_claim_rows(
        &self,
        page: EventPageStatement<'_>,
    ) -> impl Future<Output = Result<Vec<FounderClaimPgRow>, Self::Error>>;
}

pub trait FounderClaimTarget: SubscriptionPageTarget<OwnedFounderCohortEvent> {
    fn read_checkpoint_recovery(
        &mut self,
        statement: &'static str,
        key: &str,
    ) -> impl Future<Output = Result<Option<CheckpointRecoveryRow>, Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub enum FounderPassResult {
    Applied(AppliedSubscriptionPage),
    Idle(IdleCheckpointResult),
}

#[derive(Debug, Eq, PartialEq)]
pub enum FounderPrepareReadError<T, S> {
    Target(T),
    Source(S),
}

#[derive(Debug, Eq, PartialEq)]
pub enum FounderReadPageError<S> {
    Query(S),
    Row {
        index: usize,
        refusal: FounderClaimRowError,
    },
}

#[derive(Debug, Eq, PartialEq)]
pub enum FounderPassError<T, S> {
    InvalidLease,
    Prepare(PrepareSubscriptionReplayError<FounderPrepareReadError<T, S>>),
    Page(ReadSubscriptionPageError<FounderReadPageError<S>>),
    Apply(ApplySubscriptionPageError<T>),
    Idle(IdleCheckpointError<T>),
}

/// Run a single leased pass over the registered Identity projection. Its
/// source and application target are capabilities supplied by the host, not
/// connection settings derived from events.
pub async fn run_claim_pass<S: FounderClaimSource, D: FounderClaimTarget>(
    target: &mut D,
    source: &S,
    lease: ApplicationLease<'_>,
    settle_idle_checkpoints: bool,
    clock: &mut IdleCheckpointClock,
    now_ms: impl FnMut() -> i64,
    mut lease_active: impl FnMut() -> bool,
    failure_evidence: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailureEvidence<'e>,
) -> Result<FounderPassResult, FounderPassError<D::Error, S::Error>> {
    use FounderPassError::{Apply, Idle, InvalidLease, Page, Prepare};
    if lease.owner_id.is_empty() || lease.fencing_token <= 0 {
        return Err(InvalidLease);
    }
    let prepared = prepare_subscription_replay(
        CHECKPOINT_KEY,
        &mut lease_active,
        async |sql, key| {
            target
                .read_checkpoint_recovery(sql, key)
                .await
                .map_err(FounderPrepareReadError::Target)
        },
        async |sql, lock, table| {
            source
                .read_head(sql, lock, table)
                .await
                .map_err(FounderPrepareReadError::Source)
        },
    )
    .await
    .map_err(Prepare)?;
    let page = prepared
        .read_page(
            selection(),
            &mut lease_active,
            async |sql, lock, table| {
                source
                    .read_head(sql, lock, table)
                    .await
                    .map_err(FounderReadPageError::Query)
            },
            async |page| {
                source
                    .read_claim_rows(page)
                    .await
                    .map_err(FounderReadPageError::Query)?
                    .into_iter()
                    .enumerate()
                    .map(|(index, row)| {
                        row.try_into()
                            .map_err(|refusal| FounderReadPageError::Row { index, refusal })
                    })
                    .collect()
            },
        )
        .await
        .map_err(Page)?;
    match page.into_idle() {
        Ok(idle) => idle
            .settle(
                checkpoint_lease(lease),
                clock,
                now_ms,
                settle_idle_checkpoints,
                lease_active,
                async |op| target.write_checkpoint(op).await,
            )
            .await
            .map(FounderPassResult::Idle)
            .map_err(Idle),
        Err(page) => apply_claim_page(
            page,
            target,
            lease,
            settle_idle_checkpoints,
            clock,
            now_ms,
            lease_active,
            failure_evidence,
        )
        .await
        .map(FounderPassResult::Applied)
        .map_err(Apply),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    const CLAIM: FounderClaim<'static> = FounderClaim {
        account_id: "account-one",
        founder_number: 42,
        qualifying_act_type: "listing-created",
        qualifying_act_id: "act-one",
        claimed_at: "2026-02-01T12:00:00.000Z",
    };
    const EVENT: FounderCohortEvent<'static> = FounderCohortEvent {
        envelope: ApplicationEvent {
            id: "event-one",
            stream_id: "identity.founders-cohort-global",
            stream_version: 9_007_199_254_740_993,
            global_position: 9_007_199_254_740_995,
            event_type: EVENT_TYPE,
        },
        claim: Some(CLAIM),
    };

    fn complete<T>(future: impl Future<Output = T>) -> T {
        let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("in-memory test unexpectedly yielded");
        };
        result
    }

    #[test]
    fn matches_the_incumbent_statement_and_preserves_exact_bigint_and_payload() {
        complete(async {
            let incumbent = include_str!("../../projection.ts");
            let mut statements = incumbent.split('`').skip(1);
            assert_eq!(
                statements
                    .next()
                    .unwrap()
                    .split_whitespace()
                    .collect::<Vec<_>>(),
                UPSERT_CLAIM.split_whitespace().collect::<Vec<_>>(),
            );
            assert_eq!(
                upsert_founder_claim(&EVENT, async |_, bindings| {
                    assert_eq!(bindings.claim, CLAIM);
                    assert_eq!(bindings.last_stream_version, 9_007_199_254_740_993);
                    Err("fixture-unique-refusal")
                })
                .await,
                Err(FounderProjectionError::Write("fixture-unique-refusal")),
            );
        });
    }

    #[test]
    fn projection_selects_by_registered_type_and_prefix_not_exact_producer_stream() {
        let selected = selection();
        assert_eq!(selected.event_types, [EVENT_TYPE]);
        assert_eq!(selected.stream_prefixes, ["identity."]);
        assert_eq!(selected.limit, 100);
        assert!(EVENT.matches_projection());
        let mut event = EVENT;
        event.envelope.stream_id = "identity.other";
        assert!(event.matches_projection());
        event.envelope.event_type = "identity.other.event";
        assert_eq!(
            complete(upsert_founder_claim::<()>(&event, async |_, _| {
                panic!("wrong event cannot execute SQL")
            })),
            Err(FounderProjectionError::UnmatchedEvent)
        );
        event.envelope.event_type = EVENT_TYPE;
        event.envelope.stream_id = "other.founders-cohort-global";
        assert_eq!(
            complete(upsert_founder_claim::<()>(&event, async |_, _| {
                panic!("wrong stream cannot execute SQL")
            })),
            Err(FounderProjectionError::UnmatchedEvent)
        );
        event.envelope.stream_id = EVENT.envelope.stream_id;
        event.claim = None;
        assert!(event.matches_projection());
        assert_eq!(
            complete(upsert_founder_claim::<()>(&event, async |_, _| {
                panic!("invalid payload cannot execute SQL")
            })),
            Err(FounderProjectionError::InvalidPayload)
        );
    }
}
