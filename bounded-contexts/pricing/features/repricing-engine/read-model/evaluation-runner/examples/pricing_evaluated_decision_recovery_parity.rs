//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_pricing_repricing_evaluation_runner::postgres::*;
use chase_sets_projection_runner::postgres::contexts::keep;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const OWNER: &str = "evaluated-decision-recovery-native";

/// One database of the fixture: its URL, its name and its role, which are its own.
struct Login {
    url: String,
    database: String,
    role: String,
}

impl Login {
    fn read(data: &Value, key: &str) -> Option<Self> {
        let url = data.get(key)?.as_str()?.to_owned();
        let parsed = Url::parse(&url).ok()?;
        let database = parsed.path().strip_prefix('/')?.to_owned();
        let role = format!("{database}_recovery");
        let named = database.starts_with(&format!("synthetic_evaluated_decision_{key}_"))
            && database
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
        (named
            && parsed.host_str() == Some("localhost")
            && matches!(parsed.port(), Some(p) if p > 0 && p != 5432)
            && parsed.username() == role)
            .then_some(Self {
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
    let comment = format!("evaluated-decision-recovery-parity:{marker}");
    let (target, control) = (
        Login::read(&data, "pricing")?,
        Login::read(&data, "control")?,
    );
    let further = FURTHER
        .iter()
        .map(|context| Some((*context, Login::read(&data, context)?)))
        .collect::<Option<Vec<_>>>()?;
    // The host names these once, before its first pass.
    if !keep(
        further
            .iter()
            .map(|(context, login)| (*context, login.endpoint(&comment))),
    ) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let pass = run_decision_recovery(
        interval,
        target.endpoint(&comment),
        control.endpoint(&comment),
        OWNER,
    )
    .await;
    Some(match pass {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => {
                let mut said = format!("ran {due} {ran} {acted}");
                for failed in &done.failed {
                    said.push(' ');
                    said.push_str(&failed.item);
                }
                said
            }
        },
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
