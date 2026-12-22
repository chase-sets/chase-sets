//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_customer_feedback_csat_outcome_fact_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "customer_feedback_csat_outcome_fact_runner_parity";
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
        || parsed.path() != "/customer_feedback_csat_outcome_fact_runner_parity"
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
async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("customer-feedback-csat-outcome-fact-runner-parity:{marker}");
    // Each member reads its own source schema through its own role.
    let source = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    let sources = Sources {
        auth: source("auth", "outcome_auth_events", "outcome_auth_reader")?,
        identity: source(
            "identity",
            "outcome_identity_events",
            "outcome_identity_reader",
        )?,
        discovery: source(
            "discovery",
            "outcome_discovery_events",
            "outcome_discovery_reader",
        )?,
        fulfillment: source(
            "fulfillment",
            "outcome_fulfillment_events",
            "outcome_fulfillment_reader",
        )?,
        payments: source(
            "payments",
            "outcome_payments_events",
            "outcome_payments_reader",
        )?,
        settlement: source(
            "settlement",
            "outcome_settlement_events",
            "outcome_settlement_reader",
        )?,
        platform_operations: source(
            "platform_operations",
            "outcome_platform_operations_events",
            "outcome_platform_operations_reader",
        )?,
        marketplace: source(
            "marketplace",
            "outcome_marketplace_events",
            "outcome_marketplace_reader",
        )?,
        inventory: source(
            "inventory",
            "outcome_inventory_events",
            "outcome_inventory_reader",
        )?,
    };
    let target = source("target", "outcome_native", "outcome_target_writer")?;
    let control = source("control", "outcome_control", "outcome_lease_writer")?;
    let owner = "outcome-native";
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
