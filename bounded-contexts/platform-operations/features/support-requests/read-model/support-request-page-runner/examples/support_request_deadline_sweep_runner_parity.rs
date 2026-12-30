//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_projection_runner::postgres::append::commit_wakes;
use chase_sets_support_request_page_runner::postgres::{
    Endpoint, Error,
    deadlines::{Done, JobPass, run_deadlines},
};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "support_request_deadline_sweep_runner_parity";
const OWNER: &str = "support-request-deadline-sweep-native";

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
        || parsed.path() != "/support_request_deadline_sweep_runner_parity"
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
    let comment = format!("support-request-deadline-sweep-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "support_deadlines_native",
        "support_deadlines_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "support_deadlines_control",
        "support_deadlines_lease_writer",
        &comment,
    )?;
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["platform-operations".into()])
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let pass = run_deadlines(interval, target, control, OWNER).await;
    Some(match pass {
        Ok(Done { pass, failed, .. }) => {
            let pass = match pass {
                JobPass::Contended => "contended".into(),
                JobPass::NotDue => "not due".into(),
                JobPass::Ran { due, ran, acted } => format!("ran {due} {ran} {acted}"),
            };
            failed.into_iter().fold(pass, |receipt, failed| {
                let code = failed.code.unwrap_or_default();
                format!("{receipt} {}:{code}", failed.item)
            })
        }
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
