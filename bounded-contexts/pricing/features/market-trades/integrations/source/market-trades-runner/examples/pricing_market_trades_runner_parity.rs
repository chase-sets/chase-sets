//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_pricing_market_trades_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "pricing_market_trades_runner_parity";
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
        || parsed.path() != "/pricing_market_trades_runner_parity"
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
    let comment = format!("pricing-market-trades-runner-parity:{marker}");
    // Each member reads its own source schema through its own role.
    let sources = Sources {
        ordering: endpoint(
            &data,
            "ordering",
            "trades_ordering_events",
            "trades_ordering_reader",
            &comment,
        )?,
        fulfillment: endpoint(
            &data,
            "fulfillment",
            "trades_fulfillment_events",
            "trades_fulfillment_reader",
            &comment,
        )?,
        identity: endpoint(
            &data,
            "identity",
            "trades_identity_events",
            "trades_identity_reader",
            &comment,
        )?,
        payments: endpoint(
            &data,
            "payments",
            "trades_payments_events",
            "trades_payments_reader",
            &comment,
        )?,
        authenticity: endpoint(
            &data,
            "authenticity",
            "trades_authenticity_events",
            "trades_authenticity_reader",
            &comment,
        )?,
        settlement: endpoint(
            &data,
            "settlement",
            "trades_settlement_events",
            "trades_settlement_reader",
            &comment,
        )?,
    };
    let target = endpoint(
        &data,
        "target",
        "trades_native",
        "trades_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "trades_control",
        "trades_lease_writer",
        &comment,
    )?;
    let owner = "trades-native";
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
