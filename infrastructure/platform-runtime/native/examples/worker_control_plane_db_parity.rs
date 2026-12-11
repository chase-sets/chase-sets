use std::cell::Cell;
use std::future::Future;
use std::future::poll_fn;
use std::io::{self, Write};
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_platform_runtime::{
    DEFAULT_RUNNER_STATUS_HEARTBEAT_MS, EventConsumerAdmission, EventConsumerRequirement,
    LeasedRunnerStatus, RunnerStatusBindings, RunnerStatusPublication, SubscriptionEventTypes,
    WorkerHeartbeat, WorkerLease, WorkerLeaseAcquireError, WorkerLeaseRelease, WorkerLeaseRequest,
    WorkerLeaseRow, WorkerLeaseSession, WorkerLeaseStop, WorkerLeaseStore, WorkerLeaseWork,
    WorkerQuiesceRow, WorkerRunnerStatus, check_event_consumer_admission, run_worker_lease_session,
};
use serde_json::{Value, json};

type FixtureError = Box<dyn std::error::Error>;

fn line() -> Result<String, io::Error> {
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    Ok(line)
}

fn send(message: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{message}")?;
    out.flush()
}

// The test host has the disposable DB session. This executable knows no DSN,
// and neither its input nor its output grants it an arbitrary SQL executor.
fn exchange(statement: &str, params: &[&str]) -> Result<Value, FixtureError> {
    exchange_with_params(statement, json!(params))
}

fn exchange_with_params(statement: &str, params: Value) -> Result<Value, FixtureError> {
    send(json!({ "kind": "query", "statement": statement, "params": params }))?;
    Ok(serde_json::from_str(&line()?)?)
}

fn complete<F: Future>(future: F) -> Result<F::Output, FixtureError> {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => Ok(result),
        Poll::Pending => Err("fixture unexpectedly yielded".into()),
    }
}

fn decode_lease(row: &Value) -> Result<Option<WorkerLeaseRow>, FixtureError> {
    if row["kind"] != "lease" {
        return Err("expected acquisition receipt".into());
    }
    let row = &row["value"];
    if row.is_null() {
        return Ok(None);
    }
    Ok(Some(WorkerLeaseRow {
        lease_name: serde_json::from_value(row["leaseName"].clone())?,
        owner_id: serde_json::from_value(row["ownerId"].clone())?,
        fencing_token: row["fencingToken"]
            .as_str()
            .ok_or("invalid token")?
            .parse()?,
        expires_at_ms: row["expiresAtMs"].as_i64().ok_or("invalid expiry")?,
    }))
}

struct FixtureLeaseStore;

impl WorkerLeaseStore for FixtureLeaseStore {
    type Error = FixtureError;

    async fn acquire(
        &self,
        sql: &'static str,
        [name, owner, ttl]: [&str; 3],
        metadata: &Value,
    ) -> Result<Option<WorkerLeaseRow>, Self::Error> {
        let metadata = serde_json::to_string(metadata)?;
        decode_lease(&exchange(sql, &[name, owner, ttl, &metadata])?)
    }

    async fn renew(
        &self,
        sql: &'static str,
        [name, owner]: [&str; 2],
        token: i64,
        ttl: &str,
    ) -> Result<u64, Self::Error> {
        let result = exchange(sql, &[name, owner, &token.to_string(), ttl])?;
        if result["kind"] != "renewed" {
            return Err("expected renewal receipt".into());
        }
        Ok(result["rows"].as_u64().ok_or("invalid row count")?)
    }

    async fn release(
        &self,
        sql: &'static str,
        [name, owner]: [&str; 2],
        token: i64,
    ) -> Result<(), Self::Error> {
        if exchange(sql, &[name, owner, &token.to_string()])? != json!({ "kind": "written" }) {
            return Err("expected release receipt".into());
        }
        Ok(())
    }
}

fn lease_request() -> WorkerLeaseRequest<'static> {
    WorkerLeaseRequest {
        lease_name: "parity-lease",
        owner_id: "rust-worker",
        ttl_ms: 30_000,
        metadata: None,
    }
}

async fn record_runner_status(
    sql: &'static str,
    row: RunnerStatusBindings<'_>,
) -> Result<u64, FixtureError> {
    let result = exchange_with_params(
        sql,
        json!([
            row.runner_name,
            row.runner_kind,
            row.owner_id,
            row.fencing_token.to_string(),
            row.state,
            row.last_processed,
            row.last_error,
        ]),
    )?;
    if result["kind"] != "runner-status" {
        return Err("expected runner-status receipt".into());
    }
    Ok(result["rows"]
        .as_u64()
        .ok_or("invalid runner-status row count")?)
}

fn session_renewal_loss() -> Result<Value, FixtureError> {
    let now = Cell::new(1);
    let allow_stale_status = Cell::new(false);
    let mut run = pin!(run_worker_lease_session(
        &FixtureLeaseStore,
        lease_request(),
        10_000,
        || now.get(),
        |delay| {
            let due = now.get() + delay;
            let now = &now;
            poll_fn(move |_| {
                if now.get() >= due {
                    Poll::Ready(())
                } else {
                    Poll::Pending
                }
            })
        },
        std::future::pending(),
        async |held| {
            let work = async {
                let mut status = WorkerRunnerStatus::new(
                    "parity-runner",
                    "projection-group",
                    "parity-lease",
                    DEFAULT_RUNNER_STATUS_HEARTBEAT_MS,
                );
                let first = status
                    .publish(
                        held,
                        || now.get(),
                        LeasedRunnerStatus::Starting,
                        record_runner_status,
                    )
                    .await
                    .map_err(|_| "initial runner status failed")?;
                if first != RunnerStatusPublication::Recorded {
                    return Err("active runner must publish its initial status".into());
                }
                let progress = status
                    .publish(
                        held,
                        || now.get(),
                        LeasedRunnerStatus::Completed { processed: 7 },
                        record_runner_status,
                    )
                    .await
                    .map_err(|_| "active runner status update failed")?;
                if progress != RunnerStatusPublication::Recorded {
                    return Err("active runner must update its existing status".into());
                }
                send(json!({
                    "kind": "work-pending",
                    "value": held.receipt().fencing_token.to_string(),
                }))?;
                poll_fn(|_| {
                    if allow_stale_status.get() {
                        Poll::Ready(())
                    } else {
                        Poll::Pending
                    }
                })
                .await;
                // The database's lease has expired but the simulated local clock
                // has not advanced to renewal. The status row's fence must win.
                let stale = status
                    .publish(
                        held,
                        || now.get(),
                        LeasedRunnerStatus::Completed { processed: 11 },
                        record_runner_status,
                    )
                    .await
                    .map_err(|_| "stale runner status failed")?;
                if stale != RunnerStatusPublication::Superseded {
                    return Err("the old status write was not fenced".into());
                }
                send(json!({ "kind": "status-fenced" }))?;
                let mut drain_started = false;
                poll_fn(|_| {
                    if held.is_active(now.get()) {
                        return Poll::Pending;
                    }
                    if !drain_started {
                        drain_started = true;
                        send(json!({ "kind": "drain-pending" })).expect("write fixture progress");
                        return Poll::Pending;
                    }
                    Poll::Ready(())
                })
                .await;
                Ok::<_, FixtureError>(())
            }
            .await;
            WorkerLeaseWork::Drained(work)
        },
    ));
    let mut cx = Context::from_waker(Waker::noop());
    if run.as_mut().poll(&mut cx).is_ready() {
        return Err("expected pending work after acquisition".into());
    }
    now.set(2);
    allow_stale_status.set(true);
    if run.as_mut().poll(&mut cx).is_ready() {
        return Err("expected a fenced status write without releasing".into());
    }
    now.set(10_001);
    if run.as_mut().poll(&mut cx).is_ready() {
        return Err("released before work drained".into());
    }
    if !matches!(
        run.as_mut().poll(&mut cx),
        Poll::Ready(Ok(WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::RenewalLost,
            work: Some(Ok(())),
            release: WorkerLeaseRelease::Attempted(Ok(())),
        }))
    ) {
        return Err("expected a drained session after renewal loss".into());
    }
    Ok(json!("renewal-lost"))
}

fn acquire_lease(held: &mut Option<WorkerLease>) -> Result<Value, FixtureError> {
    let acquired = complete(WorkerLease::acquire(
        lease_request(),
        async |sql, [name, owner, ttl], metadata| -> Result<_, FixtureError> {
            let metadata = serde_json::to_string(metadata)?;
            decode_lease(&exchange(sql, &[name, owner, ttl, &metadata])?)
        },
    ))?
    .map_err(|error| match error {
        WorkerLeaseAcquireError::Transport(error) => error,
        WorkerLeaseAcquireError::InvalidReceipt => "invalid acquisition receipt".into(),
    })?;
    let result = acquired
        .as_ref()
        .map(|lease| lease.receipt().fencing_token.to_string());
    *held = acquired;
    Ok(json!(result))
}

fn run(command: &str, held: &mut Option<WorkerLease>) -> Result<Value, FixtureError> {
    let value = match command {
        "heartbeat" => {
            let heartbeat = WorkerHeartbeat::new(
                "candidate",
                "platform-worker",
                serde_json::from_value(json!({ "fixture": true }))?,
            )
            .report_subscriptions(&[SubscriptionEventTypes {
                event_types: Some(&["new.event", "legacy.event", "new.event"]),
                handler_keys: &["shadowed.event"],
            }]);
            complete(
                heartbeat.record(async |sql, params| -> Result<(), FixtureError> {
                    if exchange(sql, &params)? != json!({ "kind": "written" }) {
                        return Err("expected write receipt".into());
                    }
                    Ok(())
                }),
            )??;
            Value::Null
        }
        "admission" | "closed" => {
            let requirement = EventConsumerRequirement {
                anchor: "legacy.event",
                required: &["new.event"],
            };
            let result = complete(check_event_consumer_admission(
                command == "admission",
                &requirement,
                Some(
                    async |sql: &'static str,
                           params: [&'static str; 1]|
                           -> Result<_, FixtureError> {
                        let row = exchange(sql, &params)?;
                        if row["kind"] != "snapshot" {
                            return Err("expected snapshot row".into());
                        }
                        Ok(Some(WorkerQuiesceRow {
                            snapshot_at_ms: serde_json::from_value(row["snapshotAtMs"].clone())?,
                            quiesced_at_ms: serde_json::from_value(row["quiescedAtMs"].clone())?,
                            workers: row["workers"].clone(),
                            lease_owner_ids: row["leaseOwnerIds"].clone(),
                        }))
                    },
                ),
            ))?
            .map_err(|error| error.to_string())?;
            match result {
                EventConsumerAdmission::Admitted => json!({ "admitted": true }),
                EventConsumerAdmission::Refused(refusal) => {
                    let mut value = json!({ "admitted": false, "reason": refusal.reason() });
                    if let Some(ids) = refusal.worker_ids() {
                        value["workerIds"] = json!(ids);
                    }
                    value
                }
            }
        }
        "lease-acquire" => acquire_lease(held)?,
        "lease-renew" => {
            let lease = held.as_ref().ok_or("no fixture lease")?;
            let renewed = complete(lease.renew(
                30_000,
                async |sql, [name, owner], token: i64, ttl| -> Result<u64, FixtureError> {
                    let result = exchange(sql, &[name, owner, &token.to_string(), ttl])?;
                    if result["kind"] != "renewed" {
                        return Err("expected renewal receipt".into());
                    }
                    Ok(result["rows"].as_u64().ok_or("invalid row count")?)
                },
            ))??;
            json!(renewed)
        }
        "lease-release" => {
            let lease = held.take().ok_or("no fixture lease")?;
            complete(lease.release(
                async |sql, [name, owner], token: i64| -> Result<(), FixtureError> {
                    let result = exchange(sql, &[name, owner, &token.to_string()])?;
                    if result != json!({ "kind": "written" }) {
                        return Err("expected release receipt".into());
                    }
                    Ok(())
                },
            ))??;
            Value::Null
        }
        "lease-session-renewal-loss" => session_renewal_loss()?,
        _ => return Err("unknown fixture command".into()),
    };
    Ok(value)
}

fn main() -> Result<(), FixtureError> {
    let mut held = None;
    loop {
        let command = line()?;
        if command.is_empty() {
            return Ok(());
        }
        let value = run(command.trim_end(), &mut held)?;
        send(json!({ "kind": "result", "value": value }))?;
    }
}
