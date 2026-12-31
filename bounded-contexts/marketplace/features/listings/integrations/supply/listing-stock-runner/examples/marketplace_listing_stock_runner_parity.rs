//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_marketplace_listing_stock_runner::postgres::*;
use chase_sets_projection_runner::postgres::contexts::keep;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "marketplace_listing_stock_runner_parity";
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
        || parsed.path() != "/marketplace_listing_stock_runner_parity"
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
    let comment = format!("marketplace-listing-stock-runner-parity:{marker}");
    // Each member reads its source through a role of its own. Marketplace's is the
    // store the target writes to, as it is where the group runs.
    let inventory = endpoint(
        &data,
        "inventory",
        "listing_stock_inventory_events",
        "listing_stock_inventory_reader",
        &comment,
    )?;
    let marketplace = endpoint(
        &data,
        "marketplace",
        "listing_stock_native",
        "listing_stock_marketplace_reader",
        &comment,
    )?;
    let target = endpoint(
        &data,
        "target",
        "listing_stock_native",
        "listing_stock_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "listing_stock_control",
        "listing_stock_lease_writer",
        &comment,
    )?;
    let owner = "listing-stock-native";
    // The host names this once, before its first pass.
    let terms = endpoint(
        &data,
        "terms",
        "listing_stock_terms",
        "listing_stock_terms_reader",
        &comment,
    )?;
    if !keep([("commercial-terms", terms)]) {
        return None;
    }
    let members = |members: Vec<MemberPass>| {
        members
            .iter()
            .map(|m| format!(" {}:{}:{}", m.checkpoint, m.processed, m.blocked))
            .collect::<String>()
    };
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let checkpoint = data.get("checkpoint")?.as_str()?;
        let receipt = match retry_group_fenced(
            inventory,
            marketplace,
            target,
            control,
            owner,
            checkpoint,
            stream,
        )
        .await
        {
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
            match recover_group_fenced(inventory, marketplace, target, control, owner, request)
                .await
            {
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
        match run_group_fenced(inventory, marketplace, target, control, owner).await {
            Ok(None) => "contended".into(),
            Ok(Some(GroupApplied {
                members: m, waits, ..
            })) => {
                let ended = if waits { "waiting" } else { "applied" };
                format!("{ended}{}", members(m))
            }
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
