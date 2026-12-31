//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_auth_session_closure_recovery_runner::postgres::*;
use chase_sets_projection_runner::postgres::contexts;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "auth_session_closure_recovery_runner_parity";

/// One context's login, with the role and schema named after it.
struct Bound {
    url: String,
    role: String,
    schema: String,
}

impl Bound {
    fn new(data: &Value, context: &str) -> Option<Self> {
        let url = data.get("urls")?.get(context)?.as_str()?.to_owned();
        let role = format!("session_closure_recovery_{context}");
        let parsed = Url::parse(&url).ok()?;
        let fixture = parsed.host_str() == Some("localhost")
            && matches!(parsed.port(), Some(port) if port > 0 && port != 5432)
            && parsed.path() == format!("/{DB}")
            && parsed.username() == role;
        fixture.then(|| Self {
            url,
            role,
            schema: format!("native_{context}"),
        })
    }

    fn endpoint<'a>(&'a self, comment: &'a str) -> Endpoint<'a> {
        Endpoint {
            url: &self.url,
            database: DB,
            role: &self.role,
            schema: &self.schema,
            database_comment: Some(comment),
        }
    }
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("session-closure-recovery-runner-parity:{marker}");
    let owner = data.get("owner")?.as_str()?;
    let target = Bound::new(&data, "auth")?;
    let control = Bound::new(&data, "control")?;
    // A context the fixture leaves out cannot be opened.
    let further: Vec<_> = FURTHER
        .iter()
        .filter_map(|context| Some((*context, Bound::new(&data, context)?)))
        .collect();
    let kept = contexts::keep(
        further
            .iter()
            .map(|(context, bound)| (*context, bound.endpoint(&comment))),
    );
    if !kept {
        return None;
    }
    // Passes of one process go on from each other.
    let passes = data
        .get("passes")?
        .as_u64()
        .filter(|n| (1..=4).contains(n))?;
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let mut receipts = Vec::new();
    for _ in 0..passes {
        let (target, control) = (target.endpoint(&comment), control.endpoint(&comment));
        let done = run_closure_recovery(interval, target, control, owner).await;
        receipts.push(receipt(done));
    }
    Some(receipts.join("; "))
}

fn receipt(done: Result<Done, Error>) -> String {
    match done {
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
        Err(Error::Handler | Error::State) => "item refused".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(_) => "pass refused".into(),
    }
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
