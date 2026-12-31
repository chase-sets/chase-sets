//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_payments_refund_effect_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "payments_refund_effect_runner_parity";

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
        || parsed.path() != "/payments_refund_effect_runner_parity"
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

fn counts(members: &[MemberPass]) -> String {
    members
        .iter()
        .map(|m| format!(" {}:{}:{}", m.checkpoint, m.processed, m.blocked))
        .collect()
}

async fn job(
    interval: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Option<String> {
    Some(
        match run_refund_decisions(interval, target, control, owner).await {
            Ok(done) => match done.pass {
                JobPass::Contended => "contended".into(),
                JobPass::NotDue => "not due".into(),
                JobPass::Ran { due, ran, acted } => {
                    let receipt = format!("ran {due} {ran} {acted}");
                    done.failed.iter().fold(receipt, |receipt, failed| {
                        let code = failed.code.as_deref().unwrap_or("-");
                        format!("{receipt} {}={code}", failed.item)
                    })
                }
            },
            Err(Error::Lease) => "lease lost".into(),
            Err(Error::Database) => "database refused".into(),
            Err(Error::Drain) => "drain unconfirmed".into(),
            Err(_) => "pass refused".into(),
        },
    )
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("payments-refund-effect-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "refund_effect_native",
        "refund_effect_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "refund_effect_control",
        "refund_effect_lease_writer",
        &comment,
    )?;
    let owner = data.get("owner")?.as_str()?;
    if let Some(interval) = data.get("job") {
        let interval = i32::try_from(interval.as_i64()?).ok()?;
        return job(interval, target, control, owner).await;
    }
    let source = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    let (group, sources) = match data.get("group")?.as_str()? {
        // Payments' own captures are read in the target's schema, as the host reads them.
        "cancellation" => (
            Group::Cancellation,
            [
                source(
                    "ordering",
                    "refund_effect_ordering",
                    "refund_effect_ordering_reader",
                )?,
                source(
                    "payments",
                    "refund_effect_native",
                    "refund_effect_payments_reader",
                )?,
            ],
        ),
        "support" => (
            Group::Support,
            [
                source(
                    "support",
                    "refund_effect_support",
                    "refund_effect_support_reader",
                )?,
                source(
                    "fulfillment",
                    "refund_effect_labels",
                    "refund_effect_labels_reader",
                )?,
            ],
        ),
        _ => return None,
    };
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let checkpoint = data.get("checkpoint")?.as_str()?;
        let retried =
            retry_group_fenced(group, sources, target, control, owner, checkpoint, stream).await;
        let receipt = match retried {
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
    let request = match data.get("step").and_then(Value::as_str) {
        Some("recover") => Some(Request::Recover),
        Some("rebuild") => Some(Request::Rebuild),
        _ => None,
    };
    if let Some(request) = request {
        let step = recover_group_fenced(group, sources, target, control, owner, request).await;
        return Some(match step {
            Ok(None) => "contended".into(),
            Ok(Some(GroupRecovered { step, .. })) => match step {
                GroupRecovery::Current => "current".into(),
                GroupRecovery::Reset => "reset".into(),
                GroupRecovery::Replayed { members } => format!("replayed{}", counts(&members)),
                GroupRecovery::Completed { members } => format!("completed{}", counts(&members)),
            },
            Err(Error::State) => "recovery stalled".into(),
            Err(_) => "recovery refused".into(),
        });
    }
    Some(
        match run_group_fenced(group, sources, target, control, owner).await {
            Ok(None) => "contended".into(),
            Ok(Some(GroupApplied { members, waits, .. })) => {
                let ended = if waits { "waiting" } else { "applied" };
                format!("{ended}{}", counts(&members))
            }
            Err(Error::Generation) => "generation refused".into(),
            Err(Error::Lease) => "lease lost".into(),
            Err(Error::Identity) => "identity refused".into(),
            Err(Error::Source) => "source refused".into(),
            Err(Error::Database) => "page refused".into(),
            Err(Error::State) => "stalled".into(),
            Err(Error::Drain) => "drain unconfirmed".into(),
            Err(_) => "pass refused".into(),
        },
    )
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(65537).read_to_end(&mut input)?;
    let receipt = if input.len() <= 65536
        && let Ok(v) = serde_json::from_slice(&input)
    {
        probe(v).await.unwrap_or_else(|| "fixture refused".into())
    } else {
        "fixture refused".into()
    };
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
