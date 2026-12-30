//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_auth_agent_order_webhook_runner::postgres::*;
use chase_sets_projection_runner::postgres::contexts::keep;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "auth_agent_order_webhook_runner_parity";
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
        || parsed.path() != "/auth_agent_order_webhook_runner_parity"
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
    let comment = format!("auth-agent-order-webhook-runner-parity:{marker}");
    let login = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    // Each member reads its own source schema through its own role.
    let sources = Sources {
        ordering: login(
            "ordering",
            "webhook_ordering_events",
            "webhook_ordering_reader",
        )?,
        fulfillment: login(
            "fulfillment",
            "webhook_fulfillment_events",
            "webhook_fulfillment_reader",
        )?,
        payments: login(
            "payments",
            "webhook_payments_events",
            "webhook_payments_reader",
        )?,
    };
    let target = login("target", "webhook_native", "webhook_target_writer")?;
    let control = login("control", "webhook_control", "webhook_lease_writer")?;
    // The host names these once, before its first pass. One the fixture leaves
    // out cannot be read.
    let mut contexts = Vec::new();
    for (context, key, schema, role) in [
        (
            "ordering",
            "orders",
            "webhook_orders",
            "webhook_orders_reader",
        ),
        (
            "fulfillment",
            "shipments",
            "webhook_shipments",
            "webhook_shipments_reader",
        ),
        (
            "identity",
            "grants",
            "webhook_grants",
            "webhook_grants_reader",
        ),
    ] {
        if data.get(key).is_some() {
            contexts.push((context, login(key, schema, role)?));
        }
    }
    if !contexts.is_empty() && !keep(contexts) {
        return None;
    }
    let owner = if data.get("second").and_then(Value::as_bool) == Some(true) {
        "webhook-native-second"
    } else {
        "webhook-native"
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
