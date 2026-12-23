//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_marketplace_review_opportunity_publication_runner::postgres::*;
use chase_sets_projection_runner::postgres::append::commit_wakes;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "marketplace_review_opportunity_runner_parity";
const OWNER: &str = "marketplace-review-opportunity-native";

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
        || parsed.path() != "/marketplace_review_opportunity_runner_parity"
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
    let comment = format!("marketplace-review-opportunity-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "review_opportunity_native",
        "review_opportunity_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "review_opportunity_control",
        "review_opportunity_lease_writer",
        &comment,
    )?;
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["marketplace".into()])
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let pass = match data.get("job")?.as_str()? {
        "publication" => run_publication(interval, target, control, OWNER).await,
        "backfill" => run_backfill(interval, target, control, OWNER).await,
        _ => return None,
    };
    Some(match pass {
        Ok(JobPass::Contended) => "contended".into(),
        Ok(JobPass::NotDue) => "not due".into(),
        Ok(JobPass::Ran { due, ran, acted }) => format!("ran {due} {ran} {acted}"),
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler) => "item refused".into(),
        Err(Error::Database) => "database refused".into(),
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
