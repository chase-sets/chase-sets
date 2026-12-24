//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_platform_worker::durable_jobs::{DurableJobs, FURTHER, run_durable_jobs};
use chase_sets_projection_runner::postgres::{
    Endpoint, Error, contexts, job::JobPass, sweeps::Done,
};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

/// One context's database and role, both named after it.
struct Bound {
    url: String,
    database: String,
    role: String,
}

impl Bound {
    fn new(data: &Value, context: &str) -> Option<Self> {
        let name = context.replace('-', "_");
        let url = data.get("urls")?.get(context)?.as_str()?.to_owned();
        let database = format!("durable_jobs_native_{name}");
        let role = format!("durable_jobs_{name}");
        let parsed = Url::parse(&url).ok()?;
        let fixture = parsed.host_str() == Some("localhost")
            && matches!(parsed.port(), Some(port) if port > 0 && port != 5432)
            && parsed.path() == format!("/{database}")
            && parsed.username() == role;
        fixture.then_some(Self {
            url,
            database,
            role,
        })
    }

    fn endpoint<'a>(&'a self, comment: &'a str) -> Endpoint<'a> {
        Endpoint {
            url: &self.url,
            database: &self.database,
            role: &self.role,
            schema: "public",
            database_comment: Some(comment),
        }
    }
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("durable-job-retention-runner-parity:{marker}");
    let target = Bound::new(&data, DurableJobs::SCHEDULE.target)?;
    let control = Bound::new(&data, "control")?;
    let further: Vec<_> = FURTHER
        .iter()
        .map(|context| Some((*context, Bound::new(&data, context)?)))
        .collect::<Option<_>>()?;
    let named = further
        .iter()
        .map(|(context, bound)| (*context, bound.endpoint(&comment)));
    if !contexts::keep(named) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let (target, control) = (target.endpoint(&comment), control.endpoint(&comment));
    let done = run_durable_jobs(interval, target, control, "durable-jobs-native").await;
    Some(match done {
        Ok(Done { pass, failed, .. }) => {
            // The tasks take turns at being first, so the hour decides their order.
            let mut failed: Vec<_> = failed.into_iter().map(|f| f.item).collect();
            failed.sort_unstable();
            let pass = match pass {
                JobPass::Contended => "contended".into(),
                JobPass::NotDue => "not due".into(),
                JobPass::Ran { due, ran, acted } => format!("ran {due} {ran} {acted}"),
            };
            [vec![pass], failed].concat().join(" ")
        }
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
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
