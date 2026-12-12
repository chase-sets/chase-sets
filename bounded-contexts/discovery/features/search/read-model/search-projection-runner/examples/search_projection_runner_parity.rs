//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_discovery_search_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "search_runner_parity";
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
        || !matches!(parsed.port(),Some(p) if p>0 && p!=5432)
        || parsed.path() != "/search_runner_parity"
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
async fn probe(data: Value) -> Option<&'static str> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("search-runner-parity:{marker}");
    let ep = Endpoints {
        catalog: endpoint(
            &data,
            "catalog",
            "search_events",
            "search_source_reader",
            &comment,
        )?,
        discovery: endpoint(
            &data,
            "discovery",
            "search_native",
            "search_target_writer",
            &comment,
        )?,
        control: endpoint(
            &data,
            "control",
            "search_control",
            "search_lease_writer",
            &comment,
        )?,
    };
    Some(
        match run_once(ep, "search-native", data.get("aliases")?.as_bool()?).await {
            Ok(Receipt::Contended) => "contended",
            Ok(Receipt::Applied {
                checkpoint,
                processed,
            }) if Some(checkpoint) == data["checkpoint"].as_i64()
                && Some(processed) == data["processed"].as_u64() =>
            {
                "matched"
            }
            Ok(_) => "mismatch",
            Err(Error::Generation) => "generation refused",
            Err(Error::Lease) => "lease lost",
            Err(Error::Identity) => "identity refused",
            Err(Error::Database) => "page refused",
            Err(Error::Cursor) => "cursor refused",
            Err(Error::Drain) => "drain unconfirmed",
            Err(_) => "pass refused",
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
        probe(v).await.unwrap_or("fixture refused")
    } else {
        "fixture refused"
    };
    serde_json::to_writer(io::stdout().lock(), receipt)?;
    io::stdout().lock().write_all(b"\n")
}
