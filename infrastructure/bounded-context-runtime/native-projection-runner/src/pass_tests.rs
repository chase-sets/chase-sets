use super::*;
use crate::tests::fixture;
use std::collections::HashSet;

#[derive(Default)]
struct Memory {
    checkpoint: Option<i64>,
    writes: Vec<i64>,
    committed: Vec<i64>,
    pending: Vec<i64>,
    rollbacks: usize,
    stale: bool,
    lose_checkpoint: bool,
    transactions: Option<Transactions>,
    interrupted: Option<Error>,
    independent: bool,
    /// The position of an event that waits for another projection.
    waits_at: Option<i64>,
    /// How many events fill a page.
    fills: Option<i64>,
    asked: usize,
}

impl Memory {
    async fn run(&mut self, size: i64) -> Result<Receipt, Error> {
        self.pass(size).await.map(|(receipt, _)| receipt)
    }

    async fn pass(&mut self, size: i64) -> Result<(Receipt, Left), Error> {
        let config = fixture();
        // The source holds events 1..=size; a page reads only those after the checkpoint.
        let after = self.checkpoint.unwrap_or(0);
        let fills = self.fills;
        let lease = SubscriptionCheckpointLease {
            projection: config.projection,
            source_context: config.source,
            subscription_version: config.version,
            owner: "worker",
            fencing_token: 7,
        };
        replay(
            (
                config,
                &[],
                &[],
                self.transactions.unwrap_or(Transactions::Page),
                self.independent,
            ),
            self,
            lease,
            &|| true,
            async |db, _, key| {
                assert_eq!(key, config.checkpoint);
                if db.lose_checkpoint && db.committed.iter().any(|position| *position > 0) {
                    return Ok(None);
                }
                Ok(db.checkpoint.map(|position| CheckpointRecoveryRow {
                    last_global_position: position,
                    recovery_global_position: Some(position),
                }))
            },
            async |_, _, _| Ok(Some(size.to_string())),
            async |_| {
                let through = size.min(after + fills.unwrap_or(size));
                let facts = (after + 1..=through)
                    .map(|position| Fact {
                        id: format!("evt-{position}"),
                        stream: "stream".into(),
                        version: position,
                        position,
                        kind: "sample".into(),
                        payload: serde_json::Value::Null,
                        recorded_at: "2026-01-01T00:00:00Z".into(),
                        occurred_at: "2026-01-01T00:00:00Z".into(),
                        trace_id: None,
                    })
                    .collect();
                Ok(Page {
                    facts,
                    cut: through < size,
                })
            },
        )
        .await
    }
}

impl SubscriptionApplicationTransaction<Fact> for Memory {
    type Error = Error;
    async fn begin(&mut self) -> Result<(), Error> {
        assert!(self.pending.is_empty());
        Ok(())
    }
    async fn commit(&mut self) -> Result<(), Error> {
        self.committed.append(&mut self.pending);
        Ok(())
    }
    async fn rollback(&mut self) -> Result<(), Error> {
        self.pending.clear();
        self.rollbacks += 1;
        Ok(())
    }
    async fn apply(&mut self, row: &Fact) -> Result<SubscriptionHandlerProgress, Error> {
        self.asked += 1;
        if let Some(error) = self.interrupted {
            return Err(error);
        }
        if self.waits_at == Some(row.position) {
            return Err(Error::Waiting);
        }
        self.pending.push(row.position);
        Ok(if self.committed.is_empty() {
            SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 4 }
        } else {
            SubscriptionHandlerProgress::Complete {
                output_global_positions: None,
            }
        })
    }
    async fn ledger(&mut self, op: ApplicationOperation<'_>) -> Result<ApplicationReply, Error> {
        use ApplicationOperation::*;
        Ok(match op {
            Insert { event, lease, .. } => {
                assert_eq!((lease.owner_id, lease.fencing_token), ("worker", 7));
                ApplicationReply::Status(
                    (!self.committed.contains(&event.global_position)).then(|| "started".into()),
                )
            }
            Lock { .. } => ApplicationReply::Status(Some("started".into())),
            Reclaim { .. } => ApplicationReply::Affected(u64::from(!self.stale)),
            Complete { .. } | ClearCascade { .. } => ApplicationReply::Affected(1),
        })
    }
}

impl SubscriptionBatchTarget<Fact> for Memory {
    async fn blocked_streams(
        &mut self,
        _: &'static str,
        _: &str,
        _: &[&str],
    ) -> Result<HashSet<String>, Error> {
        Ok(HashSet::new())
    }
    async fn unclaim(
        &mut self,
        _: &'static str,
        _: &str,
        _: &[&str],
        _: i64,
    ) -> Result<u64, Error> {
        unreachable!()
    }
    async fn defer(
        &mut self,
        _: &'static str,
        _: &str,
        _: ApplicationEvent<'_>,
    ) -> Result<(), Error> {
        unreachable!()
    }
    async fn apply_in_page(
        &mut self,
        row: &Fact,
        bounded: bool,
        _: bool,
    ) -> Result<(SubscriptionHandlerProgress, bool), Error> {
        assert!(bounded);
        Ok((self.apply(row).await?, true))
    }
}

impl SubscriptionStreamTarget<Fact> for Memory {
    async fn read_blocked_stream(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
    ) -> Result<Option<BlockedStreamRow>, Error> {
        Ok(None)
    }
    async fn record_deferred(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Error> {
        unreachable!()
    }
}

impl SubscriptionPoisonTarget<Fact> for Memory {
    async fn upsert_poison_event(
        &mut self,
        _: &'static str,
        _: SubscriptionPoison<'_>,
        _: ApplicationEvent<'_>,
    ) -> Result<(), Error> {
        unreachable!()
    }
    async fn upsert_poison_blocked_stream(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Error> {
        unreachable!()
    }
}

impl SubscriptionPageTarget<Fact> for Memory {
    async fn write_checkpoint(&mut self, op: CheckpointOperation<'_>) -> Result<u64, Error> {
        if let CheckpointOperation::Save(b) = op {
            assert_eq!((b.owner, b.fencing_token), ("worker", 7));
            self.writes.push(b.global_position);
            self.checkpoint = Some(b.global_position);
        }
        Ok(1)
    }
    async fn read_application_age_ms(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
    ) -> Result<Option<f64>, Error> {
        unreachable!()
    }
}

async fn partial_then_resume(checkpoint: Option<i64>, size: i64) {
    let mut db = Memory {
        checkpoint,
        ..Memory::default()
    };
    let first = db.run(size).await;
    assert_eq!(db.committed, [1]);
    assert_eq!(db.rollbacks, usize::from(size == 2));
    assert_eq!(db.checkpoint, checkpoint);
    assert!(db.writes.is_empty());
    assert_eq!(
        first,
        Ok(Receipt::Applied {
            checkpoint: 0,
            processed: 4,
        })
    );
    assert_eq!(
        db.run(size).await,
        Ok(Receipt::Applied {
            checkpoint: size,
            processed: size as u64,
        })
    );
    assert_eq!(db.writes, [size]);
    assert_eq!(db.committed[1..], (1..=size).collect::<Vec<_>>());
}

#[tokio::test]
async fn only_a_caught_up_pass_reports_idle() {
    let mut db = Memory::default();
    db.run(1).await.unwrap();
    let (applied, left) = db.pass(1).await.unwrap();
    assert_eq!(left, Left::Moved);
    assert_eq!(
        applied,
        Receipt::Applied {
            checkpoint: 1,
            processed: 1
        }
    );
    assert_eq!(
        db.pass(1).await,
        Ok((
            Receipt::Applied {
                checkpoint: 1,
                processed: 0
            },
            Left::Idle
        ))
    );
}

/// Its checkpoint stops at its last event, not at the source's head.
#[tokio::test]
async fn a_page_that_its_payloads_fill_is_not_the_end_of_the_source() {
    for transactions in [
        Transactions::Page,
        Transactions::Event,
        Transactions::Output,
    ] {
        let mut db = Memory {
            checkpoint: Some(1),
            transactions: Some(transactions),
            // No event is the first, whose cascade would take a pass of its own.
            committed: vec![0],
            fills: Some(2),
            ..Memory::default()
        };
        for (checkpoint, processed, left) in [
            (3, 2, Left::Moved),
            (5, 2, Left::Moved),
            (6, 1, Left::Moved),
            (6, 0, Left::Idle),
        ] {
            let applied = Receipt::Applied {
                checkpoint,
                processed,
            };
            assert_eq!(db.pass(6).await, Ok((applied, left)));
        }
        assert_eq!(db.committed, [0, 2, 3, 4, 5, 6]);
    }
}

#[tokio::test]
async fn an_event_that_waits_ends_the_pass_and_what_came_before_it_stands() {
    let applied = |checkpoint, processed| Receipt::Applied {
        checkpoint,
        processed,
    };
    for (transactions, checkpoint) in [
        (Transactions::Page, None),
        (Transactions::Page, Some(0)),
        (Transactions::Event, None),
        (Transactions::Output, None),
    ] {
        let mut db = Memory {
            checkpoint,
            transactions: Some(transactions),
            independent: true,
            // No event is the first, whose cascade would take a pass of its own.
            committed: vec![0],
            waits_at: Some(3),
            ..Memory::default()
        };
        assert_eq!(db.pass(5).await, Ok((applied(2, 2), Left::Waits)));
        assert_eq!(
            (db.checkpoint, &db.committed[..]),
            (Some(2), &[0, 1, 2][..])
        );
        // It is asked again, and nothing after it is applied until it goes through.
        assert_eq!(db.pass(5).await, Ok((applied(2, 0), Left::Waits)));
        assert_eq!(
            (db.checkpoint, &db.committed[..]),
            (Some(2), &[0, 1, 2][..])
        );
        // Of a source that is not independent it fails the pass, which says that it waits.
        db.independent = false;
        assert_eq!(db.pass(5).await, Err(Error::Waiting));
        assert_eq!(db.checkpoint, Some(2));
        db.waits_at = None;
        assert_eq!(db.pass(5).await, Ok((applied(5, 3), Left::Moved)));
        assert_eq!(db.pass(5).await, Ok((applied(5, 0), Left::Idle)));
    }
}

#[tokio::test]
async fn a_first_event_that_waits_leaves_no_checkpoint() {
    let mut db = Memory {
        committed: vec![0],
        independent: true,
        waits_at: Some(1),
        ..Memory::default()
    };
    let nothing = Receipt::Applied {
        checkpoint: 0,
        processed: 0,
    };
    assert_eq!(db.pass(2).await, Ok((nothing, Left::Waits)));
    assert_eq!((db.checkpoint, db.writes.len()), (None, 0));
    // A checkpoint that is gone after the pass is no wait.
    db.checkpoint = Some(0);
    db.lose_checkpoint = true;
    db.waits_at = Some(2);
    assert_eq!(db.pass(2).await, Err(Error::Cursor));
}

#[tokio::test]
async fn an_interrupted_event_is_tried_again_in_its_pass_unless_it_asks_or_waits() {
    use Transactions::{Event, Output, Page};
    for (transactions, error, size, asked) in [
        (Event, Error::Database, 1, 1),
        (Event, Error::Database, 2, 1),
        (Page, Error::Waiting, 1, 2),
        (Page, Error::Database, 1, 2),
        (Output, Error::Waiting, 1, 1),
        (Output, Error::Waiting, 2, 1),
        (Output, Error::Database, 1, 2),
    ] {
        let mut db = Memory {
            transactions: Some(transactions),
            interrupted: Some(error),
            ..Memory::default()
        };
        assert_eq!(db.run(size).await, Err(error));
        assert_eq!((db.asked, db.checkpoint), (asked, None));
        assert!(db.committed.is_empty());
    }
}

#[tokio::test]
async fn absent_single() {
    partial_then_resume(None, 1).await;
}

#[tokio::test]
async fn absent_batch() {
    partial_then_resume(None, 2).await;
}

#[tokio::test]
async fn zero_single() {
    partial_then_resume(Some(0), 1).await;
}

#[tokio::test]
async fn zero_batch() {
    partial_then_resume(Some(0), 2).await;
}

#[tokio::test]
async fn losing_an_existing_zero_or_a_completed_checkpoint_is_not_progress() {
    let mut db = Memory {
        checkpoint: Some(0),
        lose_checkpoint: true,
        ..Memory::default()
    };
    assert_eq!(db.run(1).await, Err(Error::Cursor));
    db.checkpoint = None;
    assert_eq!(db.run(1).await, Err(Error::Cursor));
    assert_eq!(db.writes, [1]);
}

#[tokio::test]
async fn stale_reclaim_cannot_resume_the_first_chunk() {
    let mut db = Memory::default();
    db.run(1).await.unwrap();
    db.stale = true;
    assert_eq!(db.run(1).await, Err(Error::Database));
    assert_eq!(db.committed, [1]);
    assert!(db.writes.is_empty());
}

#[test]
fn an_event_the_pass_had_no_time_for_has_not_failed() {
    use SubscriptionHandlerFailureKind::{
        OutOfTime, TransactionBudgetExceeded, Transient, Waiting,
    };
    // The other two are recorded, and the budget's ends in quarantine.
    for (error, kind) in [
        (Error::Overrun, OutOfTime),
        (Error::TransactionBudget, TransactionBudgetExceeded),
        (Error::Database, Transient),
        (Error::Source, Transient),
        (Error::Waiting, Waiting),
    ] {
        assert_eq!(classify(&fixture(), &error).kind, kind);
    }
}
