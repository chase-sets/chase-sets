//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_discovery_google_shopping_sync_runner::{Mode, Settings, postgres::*};
use chase_sets_google_merchant::{self as google, Merchant};
use chase_sets_projection_runner::postgres::{lane::worker_stopping, sweeps::Done};
use lanes::*;
use serde_json::Value;
use std::{
    io::{self, Read, Write},
    time::Duration,
};
use url::Url;

const DB: &str = "discovery_google_shopping_sync_runner_parity";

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
        || parsed.path() != "/discovery_google_shopping_sync_runner_parity"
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

/// Names the settings of the scheduled jobs once, as the host does before its first pass.
fn schedules(data: &Value) -> Option<()> {
    let mode = Mode::named(data.get("mode")?.as_str()?)?;
    let number = |name: &str| data.get(name)?.as_f64();
    keep(Settings::new(
        mode,
        number("maintenanceBatchSize")?,
        number("refreshWindowDays")?,
        number("diagnosticsBatchSize")?,
    ))
    .then_some(())
}

/// Names Google as the lanes reach it, likewise. The stand-in is on this machine.
fn merchant(data: &Value) -> Option<()> {
    let given = data.get("merchant")?;
    let text = |name: &str| given.get(name)?.as_str();
    let settings = || {
        Some(google::Settings {
            account: text("account")?,
            data_source: text("dataSource")?,
            country: text("country")?,
            language: text("language")?,
            feed_label: text("feedLabel")?,
            secret_name: text("secretName")?,
        })
    };
    let merchant = match text("reach")? {
        "off" => Merchant::off(),
        "dry-run" => Merchant::dry_run(settings()?)?,
        "live" => {
            let (credential, base) = (text("credential")?, text("base")?);
            let signs_in: Value = serde_json::from_str(credential).ok()?;
            let here = |address: &str| address.starts_with("http://127.0.0.1:");
            if !here(base) || !here(signs_in.get("token_uri")?.as_str()?) {
                return None;
            }
            let approval = google::Approval::recorded(text("approval")?)?;
            Merchant::live(settings()?, approval, credential, Some(base))?
        }
        _ => return None,
    };
    google::keep(merchant).then_some(())
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("google-shopping-sync-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "public",
        "google_shopping_sync_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "google_shopping_sync_control",
        "google_shopping_sync_lease_writer",
        &comment,
    )?;
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    // One for each process, as the host has: a lease can be taken again by its owner.
    let owner = format!("google-shopping-sync-native-{}", std::process::id());
    let job = data.get("job")?.as_str()?;
    match job {
        "maintenance" | "diagnostics" => schedules(&data)?,
        _ => merchant(&data)?,
    }
    if let Some(after) = data.get("stopAfter").and_then(Value::as_u64) {
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(after)).await;
            worker_stopping();
        });
    }
    let pass = match job {
        "maintenance" => run_maintenance(interval, target, control, &owner)
            .await
            .map(Done::from),
        "diagnostics" => run_diagnostics(interval, target, control, &owner)
            .await
            .map(Done::from),
        "full" => run_full_sync(interval, target, control, &owner).await,
        "incremental" => run_incremental_sync(interval, target, control, &owner).await,
        "refresh" => run_diagnostics_refresh(interval, target, control, &owner).await,
        _ => return None,
    };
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
        Err(Error::Handler) => "job refused".into(),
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
