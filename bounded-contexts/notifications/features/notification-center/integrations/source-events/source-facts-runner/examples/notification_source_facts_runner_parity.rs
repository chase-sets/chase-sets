//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_notification_source_facts_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "notification_source_facts_runner_parity";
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
        || parsed.path() != "/notification_source_facts_runner_parity"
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
/// The payment dispute group, whose one source is Payments.
async fn disputes(data: &Value, endpoints: Endpoints<'_>, owner: &str) -> &'static str {
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        return match retry_fenced(endpoints, owner, stream).await {
            Ok(None) => "contended",
            Ok(Some(Retried { retry, .. })) => match retry.state {
                BlockedStreamRetryState::Resolved => "resolved",
                BlockedStreamRetryState::AlreadyResolved => "already resolved",
                BlockedStreamRetryState::StillBlocked(_) => "still blocked",
            },
            Err(_) => "retry refused",
        };
    }
    let request = match data.get("step").and_then(Value::as_str) {
        Some("recover") => Request::Recover,
        Some("rebuild") => Request::Rebuild,
        _ => {
            return match run_once(endpoints, owner).await {
                Ok(Receipt::Contended) => "contended",
                Ok(Receipt::Applied { .. }) => "applied",
                Err(Error::Database) => "page refused",
                Err(_) => "pass refused",
            };
        }
    };
    match recover_fenced(endpoints, owner, request).await {
        Ok(None) => "contended",
        Ok(Some(Recovered { step, .. })) => match step {
            Recovery::Current => "current",
            Recovery::Reset => "reset",
            Recovery::Replayed { .. } => "replayed",
            Recovery::Completed { .. } => "completed",
        },
        Err(_) => "recovery refused",
    }
}
async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("notification-source-facts-runner-parity:{marker}");
    // Each member reads its own source schema through its own role.
    let source = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    let owner = "facts-native";
    let target = source("target", "facts_native", "facts_target_writer")?;
    let control = source("control", "facts_control", "facts_lease_writer")?;
    if data.get("group").and_then(Value::as_str) == Some("disputes") {
        let endpoints = Endpoints {
            source: source("payments", "facts_payments_events", "facts_payments_reader")?,
            target,
            control,
        };
        return Some(disputes(&data, endpoints, owner).await.into());
    }
    let sources = Sources {
        ordering: source("ordering", "facts_ordering_events", "facts_ordering_reader")?,
        fulfillment: source(
            "fulfillment",
            "facts_fulfillment_events",
            "facts_fulfillment_reader",
        )?,
        inventory: source(
            "inventory",
            "facts_inventory_events",
            "facts_inventory_reader",
        )?,
        settlement: source(
            "settlement",
            "facts_settlement_events",
            "facts_settlement_reader",
        )?,
        marketplace: source(
            "marketplace",
            "facts_marketplace_events",
            "facts_marketplace_reader",
        )?,
        customer_feedback: source(
            "customer_feedback",
            "facts_customer_feedback_events",
            "facts_customer_feedback_reader",
        )?,
        platform_operations: source(
            "platform_operations",
            "facts_platform_operations_events",
            "facts_platform_operations_reader",
        )?,
        pricing: source("pricing", "facts_pricing_events", "facts_pricing_reader")?,
    };
    let members = |members: Vec<MemberPass>| {
        members
            .iter()
            .map(|m| format!(" {}:{}:{}", m.checkpoint, m.processed, m.blocked))
            .collect::<String>()
    };
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let checkpoint = data.get("checkpoint")?.as_str()?;
        let receipt =
            match retry_group_fenced(sources, target, control, owner, checkpoint, stream).await {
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
        return Some(
            match recover_group_fenced(sources, target, control, owner, request).await {
                Ok(None) => "contended".into(),
                Ok(Some(GroupRecovered { step, .. })) => match step {
                    GroupRecovery::Current => "current".into(),
                    GroupRecovery::Reset => "reset".into(),
                    GroupRecovery::Replayed { members: m } => format!("replayed{}", members(m)),
                    GroupRecovery::Completed { members: m } => format!("completed{}", members(m)),
                },
                Err(Error::State) => "recovery stalled".into(),
                Err(Error::Database) => "recovery database error".into(),
                Err(Error::Generation) => "recovery generation refused".into(),
                Err(_) => "recovery refused".into(),
            },
        );
    }
    Some(
        match run_group_fenced(sources, target, control, owner).await {
            Ok(None) => "contended".into(),
            Ok(Some(GroupApplied { members: m, .. })) => format!("applied{}", members(m)),
            Err(Error::Generation) => "generation refused".into(),
            Err(Error::Lease) => "lease lost".into(),
            Err(Error::Identity) => "identity refused".into(),
            Err(Error::Source) => "source refused".into(),
            Err(Error::Database) => "page refused".into(),
            Err(Error::Cursor) => "cursor refused".into(),
            Err(Error::Drain) => "drain unconfirmed".into(),
            Err(_) => "pass refused".into(),
        },
    )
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
