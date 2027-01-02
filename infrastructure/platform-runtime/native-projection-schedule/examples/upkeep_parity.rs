//! Marked loopback fixture only. Looks after the projections' tables and the wake relay's cursors of a
//! database that the opt-in spec made: one line of JSON for each question and each answer. Asked to
//! listen, it tells of each time it hears of commits, until its connection is lost. Asked to hold a
//! lease, it says whether it has it, and keeps it until the next line.
use chase_sets_platform_runtime::{
    WorkerLeaseRequest, WorkerLeaseRow, WorkerLeaseSession, WorkerLeaseWork,
    run_worker_lease_session,
};
use chase_sets_projection_schedule::postgres::{Address, Control, upkeep::Upkeep, wakes};
use serde_json::{Value, json};
use std::{
    future::pending,
    io::Write,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    time::sleep,
};

fn text<'a>(given: &'a Value, name: &str) -> &'a str {
    given[name].as_str().expect("a text")
}

fn tell(answer: &Value) {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{answer}").expect("stdout is open");
    out.flush().expect("stdout is open");
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let asked: Value = serde_json::from_str(&line).expect("JSON");
        let role = text(&asked, "role");
        let address = Address {
            url: text(&asked, "url"),
            database: "projection_upkeep_parity",
            role,
            schema: role,
        };
        if asked["listen"] == true {
            let failure = wakes::listen(address.url, |_| tell(&json!({ "heard": true }))).await;
            tell(&json!({ "ended": failure.cause.word() }));
            continue;
        }
        if let Some(name) = asked["hold"].as_str() {
            let request = WorkerLeaseRequest {
                lease_name: name,
                owner_id: "worker-native",
                ttl_ms: 30_000,
                metadata: None,
            };
            let began = Instant::now();
            let control = Control::new(address);
            let session = run_worker_lease_session(
                &control,
                request,
                10_000,
                || u64::try_from(began.elapsed().as_millis()).expect("a short time"),
                |ms| sleep(Duration::from_millis(ms)),
                pending(),
                async |_| {
                    tell(&json!({ "answer": true }));
                    lines.next_line().await.expect("a line");
                    WorkerLeaseWork::Drained(())
                },
            );
            let held = matches!(session.await, Ok(WorkerLeaseSession::Held { .. }));
            tell(&json!({ "answer": false, "held": held }));
            continue;
        }
        if let Some(source) = asked["source"].as_str() {
            let number = |name: &str| asked[name].as_i64().expect("a number");
            let lease = WorkerLeaseRow {
                lease_name: text(&asked, "lease").into(),
                owner_id: text(&asked, "owner").into(),
                fencing_token: number("token"),
                expires_at_ms: 0,
            };
            let control = Control::new(address);
            let kept = control.keep_cursor(&lease, source, number("position"));
            tell(&json!({ "answer": kept.await.ok() }));
            continue;
        }
        let upkeep = Upkeep::new(address);
        let upkeep = upkeep.expect("a schema");
        let done = match asked["checkpoints"].as_array() {
            Some(keys) => {
                let keys: Vec<&str> = keys
                    .iter()
                    .map(|key| key.as_str().expect("a key"))
                    .collect();
                upkeep.compact(&keys, &|| true).await
            }
            None => upkeep.forget().await,
        };
        tell(&json!({ "answer": done.is_ok() }));
    }
}
