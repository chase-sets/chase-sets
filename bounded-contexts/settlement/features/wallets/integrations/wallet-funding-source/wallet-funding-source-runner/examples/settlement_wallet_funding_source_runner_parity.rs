//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_projection_runner::postgres::{
    append::commit_wakes,
    contexts,
    job::{JobPass, Schedule},
    steps::{Steps, run_steps_fenced},
};
use chase_sets_settlement_wallet_funding_source_runner::postgres::*;
use serde_json::Value;
use std::{
    io::{self, Read, Write},
    num::NonZeroU32,
    time::Duration,
};
use url::Url;

const DB: &str = "settlement_wallet_funding_source_runner_parity";
/// Stands in for the job of Settlement's that applies kept facts.
const SCHEDULED: Schedule = Schedule {
    name: "settlement.kept-funding-parity",
    target: "settlement",
    statement_seconds: NonZeroU32::new(10).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    pass_timeout: Duration::from_secs(50),
};
fn endpoint<'a>(
    v: &'a Value,
    key: &str,
    schema: &'a str,
    role: &'a str,
    comment: &'a str,
) -> Option<Endpoint<'a>> {
    let login = v.get(key)?.as_str()?;
    let parsed = Url::parse(login).ok()?;
    if parsed.host_str() != Some("localhost")
        || !matches!(parsed.port(), Some(p) if p > 0 && p != 5432)
        || parsed.path() != "/settlement_wallet_funding_source_runner_parity"
        || parsed.username() != role
    {
        return None;
    }
    Some(Endpoint {
        url: login,
        database: DB,
        role,
        schema,
        database_comment: Some(comment),
    })
}
/// A pass of a scheduled job that does nothing else, and how many accounts came to what.
async fn scheduled(endpoints: Endpoints<'_>, owner: &str) -> Option<String> {
    if !contexts::keep([("payments", endpoints.source)]) {
        return None;
    }
    let mut settled = Vec::new();
    let work = async |steps: &mut Steps<'_>| {
        settled = catch_up_kept(steps, "100", Duration::from_secs(40)).await?;
        let (due, ran, acted) = (0, 0, 0);
        Ok(JobPass::Ran { due, ran, acted }.into())
    };
    let pass = run_steps_fenced(
        &SCHEDULED,
        1,
        endpoints.target,
        endpoints.control,
        owner,
        work,
    );
    if !matches!(pass.await.ok()?.pass, JobPass::Ran { .. }) {
        return Some("kept refused".into());
    }
    let of = |came| settled.iter().filter(|(_, c)| *c == came).count();
    let mut receipt = "kept".to_owned();
    for (count, word) in [
        (of(CaughtUp::Applied(true)), "applied"),
        (of(CaughtUp::Applied(false)), "idle"),
        (of(CaughtUp::Held), "held"),
        (of(CaughtUp::Waits), "waiting"),
        (of(CaughtUp::Unavailable), "unavailable"),
    ] {
        if count > 0 {
            receipt += &format!(" {count} {word}");
        }
    }
    Some(receipt)
}
async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("settlement-wallet-funding-source-runner-parity:{marker}");
    let endpoints = || {
        Some(Endpoints {
            source: endpoint(
                &data,
                "source",
                "settlement_wallet_funding_source_events",
                "settlement_wallet_funding_source_source_reader",
                &comment,
            )?,
            target: endpoint(
                &data,
                "target",
                "settlement_wallet_funding_source_native",
                "settlement_wallet_funding_source_target_writer",
                &comment,
            )?,
            control: endpoint(
                &data,
                "control",
                "settlement_wallet_funding_source_control",
                "settlement_wallet_funding_source_lease_writer",
                &comment,
            )?,
        })
    };
    let owner = "settlement-wallet-funding-source-native";
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["settlement".into()])
    {
        return None;
    }
    // The worker says it before the first pass. A host that was not told refuses to pass.
    if data
        .get("prepaid")
        .and_then(Value::as_bool)
        .is_some_and(|on| !prepaid_balance(on))
    {
        return None;
    }
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let receipt = match retry_fenced(endpoints()?, owner, stream).await {
            Ok(None) => "contended",
            Ok(Some(Retried { retry, .. })) => match retry.state {
                BlockedStreamRetryState::Resolved => "resolved",
                BlockedStreamRetryState::AlreadyResolved => "already resolved",
                BlockedStreamRetryState::StillBlocked(_) => "still blocked",
            },
            Err(_) => "retry refused",
        };
        return Some(receipt.into());
    }
    if data.get("step").and_then(Value::as_str) == Some("scheduled") {
        return scheduled(endpoints()?, owner).await;
    }
    let request = match data.get("step").and_then(Value::as_str) {
        Some("recover") => Some(Request::Recover),
        Some("rebuild") => Some(Request::Rebuild),
        _ => None,
    };
    if let Some(request) = request {
        let receipt = match recover_fenced(endpoints()?, owner, request).await {
            Ok(None) => "contended",
            Ok(Some(Recovered { step, .. })) => match step {
                Recovery::Current => "current",
                Recovery::Reset => "reset",
                Recovery::Replayed { .. } => "replayed",
                Recovery::Completed { .. } => "completed",
            },
            Err(Error::State) => "recovery stalled",
            Err(Error::Database) => "recovery database error",
            Err(_) => "recovery refused",
        };
        return Some(receipt.into());
    }
    Some(match run_once(endpoints()?, owner).await {
        Ok(Receipt::Contended) => "contended".into(),
        Ok(Receipt::Applied {
            checkpoint,
            processed,
        }) => format!("applied {checkpoint} {processed}"),
        Err(Error::Generation) => "generation refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Source) => "source refused".into(),
        Err(Error::Database) => "page refused".into(),
        Err(Error::Cursor) => "cursor refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(_) => "pass refused".into(),
    })
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(16385).read_to_end(&mut input)?;
    let receipt = if input.len() <= 16384
        && let Ok(v) = serde_json::from_slice(&input)
    {
        probe(v).await.unwrap_or_else(|| "fixture refused".into())
    } else {
        "fixture refused".into()
    };
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
