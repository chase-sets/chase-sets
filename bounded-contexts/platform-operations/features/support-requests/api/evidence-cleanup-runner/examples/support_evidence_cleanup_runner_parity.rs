//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_object_storage::{Bucket, Settings};
use chase_sets_support_evidence_cleanup_runner::{Binding, Denied, Scope, postgres::*};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "support_evidence_cleanup_runner_parity";

/// The login that works the cases, or the control plane's, with the role and schema named
/// after it.
struct Bound {
    url: String,
    role: String,
    schema: String,
}

impl Bound {
    fn new(data: &Value, of: &str) -> Option<Self> {
        let url = data.get("urls")?.get(of)?.as_str()?.to_owned();
        let role = format!("evidence_cleanup_{of}");
        let parsed = Url::parse(&url).ok()?;
        let fixture = parsed.host_str() == Some("localhost")
            && matches!(parsed.port(), Some(port) if port > 0 && port != 5432)
            && parsed.path() == format!("/{DB}")
            && parsed.username() == role;
        fixture.then(|| Self {
            url,
            role,
            schema: format!("native_{of}"),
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

/// What a deployment makes of a declaration.
fn binding(of: &Value) -> Result<Binding, Denied> {
    let text = |key| of.get(key).and_then(Value::as_str);
    let scope = Scope {
        environment: text("environment").unwrap_or_default(),
        instance: text("instance"),
        implementation: text("implementation"),
    };
    Binding::parse(text("raw"), scope)
}

/// A bucket on this machine and no other.
fn bucket(of: &Value) -> Option<Bucket> {
    let text = |key| of.get(key).and_then(Value::as_str);
    let endpoint = text("endpoint")?;
    if Url::parse(endpoint).ok()?.host_str() != Some("127.0.0.1") {
        return None;
    }
    Bucket::new(Settings {
        bucket: text("bucket")?,
        region: text("region")?,
        endpoint: Some(endpoint),
        access_key_id: text("keyId")?,
        secret_access_key: text("secret")?,
        path_style: true,
    })
}

async fn probe(data: Value) -> Option<String> {
    // Only what becomes of declarations.
    if let Some(declared) = data.get("declared").and_then(Value::as_array) {
        let told: Vec<String> = declared
            .iter()
            .map(|of| match binding(of) {
                Ok(binding) => binding.receipt()["configDigest"]
                    .as_str()
                    .map(str::to_owned),
                Err(denied) => Some(denied.code().to_owned()),
            })
            .collect::<Option<_>>()?;
        return Some(told.join(" "));
    }
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("support-evidence-cleanup-runner-parity:{marker}");
    let owner = data.get("owner")?.as_str()?;
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let target = Bound::new(&data, "target")?;
    let control = Bound::new(&data, "control")?;
    // A host that keeps no binding has no such job. One that ran it all the same is refused.
    if let Ok(binding) = binding(data.get("binding")?)
        && !keep(binding, bucket(data.get("storage")?)?)
    {
        return None;
    }
    let (target, control) = (target.endpoint(&comment), control.endpoint(&comment));
    let done = run_support_evidence_cleanup(interval, target, control, owner).await;
    Some(match done {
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
        Err(Error::Handler | Error::State) => "pass rejected".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        // Only its kind, which says nothing of what was read.
        Err(refused) => format!("pass refused: {refused:?}"),
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    const MOST: u64 = 64 * 1024;
    let mut input = Vec::new();
    io::stdin().take(MOST + 1).read_to_end(&mut input)?;
    let receipt = if input.len() as u64 <= MOST
        && let Ok(v) = serde_json::from_slice(&input)
    {
        probe(v).await.unwrap_or_else(|| "fixture refused".into())
    } else {
        "fixture refused".into()
    };
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
