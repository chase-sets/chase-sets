use super::*;
use crate::{candidate, observation, wait::Stored};
use std::{
    future::pending,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::Duration,
};

#[derive(Debug, Default)]
struct Asked {
    reads: AtomicU32,
    is_silent: AtomicBool,
}

#[derive(Debug)]
struct Far(Arc<Asked>);

impl Readers for Far {
    fn lags(&self) -> Answer<'_, Vec<Lag>> {
        Box::pin(async {
            let reads = self.0.reads.fetch_add(1, Ordering::SeqCst);
            if self.0.is_silent.load(Ordering::SeqCst) {
                pending::<()>().await;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(vec![Lag {
                context: "discovery",
                projection: "search",
                stored: Some(Stored {
                    behind: 2_000,
                    checkpoint: reads.into(),
                    is_rebuilt: false,
                }),
            }])
        })
    }

    fn is_promotion_left(&self) -> Answer<'_, bool> {
        Box::pin(async { Ok(true) })
    }
}

fn brake() -> (Brake, Arc<Asked>) {
    let asked = Arc::new(Asked::default());
    (Brake::new(Box::new(Far(asked.clone()))), asked)
}

#[tokio::test(start_paused = true)]
async fn two_lanes_share_one_read_and_one_answer() {
    let (brake, asked) = brake();
    assert!(brake.held_back().await.is_empty());
    for kind in ["defer", observation::PROMOTE, candidate::KIND] {
        brake.claimed(kind);
    }
    assert!(brake.held_back().await.is_empty());
    assert_eq!(asked.reads.load(Ordering::SeqCst), 0);
    brake.claimed(candidate::PROMOTION);
    let (one, other) = tokio::join!(brake.held_back(), brake.held_back());
    assert_eq!((one, other), (WAITING, WAITING));
    assert_eq!(asked.reads.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn a_read_that_does_not_answer_keeps_no_lane() {
    let (brake, asked) = brake();
    asked.is_silent.store(true, Ordering::SeqCst);
    brake.claimed(candidate::PROMOTION);
    let began = Instant::now();
    assert!(brake.held_back().await.is_empty());
    assert_eq!(began.elapsed(), READ_LIMIT);
    assert!(brake.held_back().await.is_empty());
    assert_eq!(asked.reads.load(Ordering::SeqCst), 1);
}

#[test]
fn a_promotion_is_left_while_a_job_of_a_kind_that_waits_is_open() {
    let kinds: Vec<_> = WAITING.iter().map(|kind| format!("'{kind}'")).collect();
    let of_them = format!("AND job_kind IN ({})", kinds.join(", "));
    assert!(crate::postgres::PROMOTION_LEFT.contains(&of_them));
}
