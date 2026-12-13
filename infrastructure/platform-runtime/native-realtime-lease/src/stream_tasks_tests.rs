use super::*;
use std::{future::pending, sync::Arc, time::Duration};
use tokio::{sync::Notify, time::timeout};

const DEADLINE: Duration = Duration::from_secs(2);

#[tokio::test(flavor = "current_thread")]
async fn closing_cancels_a_pending_replay_but_waits_for_the_keeper_to_reconcile() {
    struct Dropped(Arc<Notify>);
    impl Drop for Dropped {
        fn drop(&mut self) {
            self.0.notify_one();
        }
    }

    let tasks = StreamTasks::default();
    let reading = Arc::new(Notify::new());
    let dropped = Arc::new(Notify::new());
    tasks
        .spawn_replay({
            let reading = reading.clone();
            let dropped = dropped.clone();
            async move {
                let _reading = Dropped(dropped);
                reading.notify_one();
                pending::<()>().await;
            }
        })
        .unwrap();
    let commit = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let reconciled = Arc::new(Notify::new());
    let receipt = tasks
        .spawn_keeper({
            let commit = commit.clone();
            let release = release.clone();
            let reconciled = reconciled.clone();
            |shutdown| async move {
                commit.notify_one();
                // A transaction already sent cannot be dropped on shutdown.
                release.notified().await;
                shutdown.wait().await;
                reconciled.notify_one();
            }
        })
        .unwrap();
    timeout(DEADLINE, reading.notified()).await.unwrap();
    timeout(DEADLINE, commit.notified()).await.unwrap();
    drop(receipt);

    tasks.close();
    timeout(DEADLINE, dropped.notified()).await.unwrap();
    assert!(tasks.spawn_replay(pending()).is_err());
    assert!(tasks.spawn_keeper(|_| async {}).is_err());
    let drain = tasks.drain();
    tokio::pin!(drain);
    tokio::select! {
        biased;
        () = &mut drain => panic!("drain detached the pending keeper"),
        () = std::future::ready(()) => {}
    }
    release.notify_one();
    timeout(DEADLINE, drain).await.unwrap();
    timeout(DEADLINE, reconciled.notified()).await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn a_keeper_admitted_before_its_first_poll_still_receives_shutdown() {
    let tasks = StreamTasks::default();
    let receipt = tasks
        .spawn_keeper(|shutdown| async {
            shutdown.wait().await;
            "reconciled"
        })
        .unwrap();
    tasks.close();
    timeout(DEADLINE, tasks.drain()).await.unwrap();
    assert_eq!(receipt.wait().await.unwrap(), "reconciled");
}
