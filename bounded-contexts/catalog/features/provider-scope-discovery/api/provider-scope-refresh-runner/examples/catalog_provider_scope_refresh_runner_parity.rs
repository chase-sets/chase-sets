//! Marked loopback fixture only. Never return connection fields, answers or diagnostics.
use chase_sets_catalog_provider_scope_refresh_runner::postgres::*;
use chase_sets_projection_runner::{postgres::append::commit_wakes, signals};
use serde_json::{Value, json};
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "catalog_provider_scope_refresh_runner_parity";
const OWNER: &str = "scope-refresh-native";
/// A second worker with the job.
const OTHER: &str = "scope-refresh-other";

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
        || parsed.path() != "/catalog_provider_scope_refresh_runner_parity"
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
    let comment = format!("catalog-provider-scope-refresh-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "scope_refresh_native",
        "scope_refresh_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "scope_refresh_control",
        "scope_refresh_lease_writer",
        &comment,
    )?;
    // The host names the settings once, before its first pass. The stand-in answers for
    // every provider and is on this machine.
    let base = data.get("base")?.as_str()?;
    if !base.starts_with("http://127.0.0.1:") {
        return None;
    }
    let set = data.get("settings")?.as_object()?;
    let settings = |name: &str| set.get(name)?.as_str().map(str::to_owned);
    match Settings::read(settings, Some(base)) {
        Ok(settings) => keep(settings).then_some(())?,
        Err("stand-in") => return None,
        Err(_) => return Some("setting refused".into()),
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["catalog".into()])
    {
        return None;
    }
    let other = data.get("other").and_then(Value::as_bool) == Some(true);
    let owner = if other { OTHER } else { OWNER };
    let pass = run_scope_refresh(interval, target, control, owner).await;
    Some(match pass {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => {
                done.failed
                    .iter()
                    .fold(format!("ran {due} {ran} {acted}"), |receipt, failed| {
                        let code = failed.code.as_deref().unwrap_or("-");
                        format!("{receipt} {}:{code}", failed.item)
                    })
            }
        },
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler) => "item refused".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(Error::Session) => "session refused".into(),
        Err(_) => "pass refused".into(),
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    // What the host would count, one to a line.
    signals::watch(
        |name, labels| eprintln!("{}", json!([name, labels])),
        |_, _, _| {},
    );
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
