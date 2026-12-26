//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
//!
//! Asks `Health::system_paused` about one connection in a job's transaction, as a
//! claim of outbound work does.
use chase_sets_channels_connection_health_runner::postgres::*;
use chase_sets_projection_runner::postgres::{
    Handler,
    append::now,
    job::{Job, run_job_fenced},
};
use serde_json::Value;
use std::io::{self, Read, Write};
use std::num::NonZeroU32;
use std::time::Duration;
use url::Url;

const DB: &str = "channels_connection_health_paused_parity";
const OWNER: &str = "channels-connection-health-paused-native";

struct Probe {
    account: String,
    connection: String,
}

impl Job for Probe {
    const SCHEDULE: Schedule = Schedule {
        name: "channels.connection-health-paused-probe",
        target: "channels",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(30),
    };
    type Item = ();

    async fn due(&self, _: &mut Handler<'_>) -> Result<Vec<()>, Error> {
        Ok(vec![()])
    }

    async fn run(&self, handler: &mut Handler<'_>, _: &()) -> Result<bool, Error> {
        let now = now()?;
        Health::system_paused(handler, &self.account, &self.connection, &now).await
    }
}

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
        || parsed.path() != "/channels_connection_health_paused_parity"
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

fn id(v: &Value, key: &str) -> Option<String> {
    let text = v.get(key)?.as_str()?;
    let fits = !text.is_empty()
        && text.len() <= 64
        && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    fits.then(|| text.into())
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("channels-connection-health-paused-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "connection_health_native",
        "connection_health_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "connection_health_control",
        "connection_health_lease_writer",
        &comment,
    )?;
    let probe = Probe {
        account: id(&data, "account")?,
        connection: id(&data, "connection")?,
    };
    let pass = run_job_fenced(&probe, 1, target, control, OWNER).await;
    Some(match pass {
        Ok(JobPass::Ran { acted: 1, .. }) => "paused".into(),
        Ok(JobPass::Ran { acted: 0, .. }) => "clear".into(),
        Ok(_) => "not run".into(),
        Err(Error::Handler) => "refused".into(),
        Err(Error::Database) => "database refused".into(),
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
