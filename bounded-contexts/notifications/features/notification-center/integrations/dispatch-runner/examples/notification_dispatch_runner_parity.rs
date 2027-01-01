//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_customer_feedback_case_reaction_runner::{Delivery, postgres::deliverable};
use chase_sets_notification_dispatch_runner::{FollowUp, postgres::*};
use chase_sets_projection_runner::postgres::{Handler, contexts};
use chase_sets_ses_email::{Ses, Settings};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "notification_dispatch_runner_parity";
const OWNER: &str = "dispatch-worker";

/// One context's login, with the role and schema named after it.
struct Bound {
    url: String,
    role: String,
    schema: String,
}

impl Bound {
    fn new(data: &Value, context: &str) -> Option<Self> {
        let name = context.replace('-', "_");
        let url = data.get("urls")?.get(context)?.as_str()?.to_owned();
        let role = format!("notification_dispatch_{name}");
        let parsed = Url::parse(&url).ok()?;
        let fixture = parsed.host_str() == Some("localhost")
            && matches!(parsed.port(), Some(port) if port > 0 && port != 5432)
            && parsed.path() == format!("/{DB}")
            && parsed.username() == role;
        fixture.then(|| Self {
            url,
            role,
            schema: format!("native_{name}"),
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

/// The account the fixture's other side sends with. The stand-in is on this machine.
fn ses(base: &str) -> Option<Ses> {
    let settings = Settings {
        region: "us-east-1",
        access_key_id: "AKIAFIXTURE",
        secret_access_key: "fixture-secret",
        from_email: "updates@example.test",
        configuration_set: "fixture-events",
        source_arn: "arn:aws:ses:us-east-1:000000000000:identity/example.test",
    };
    base.starts_with("http://127.0.0.1:")
        .then(|| Ses::new(settings, Some(base)))?
}

async fn leave(handler: &Handler<'_>, follow_up: &FollowUp<'_>) -> Result<bool, Error> {
    let delivery = Delivery {
        recipient: follow_up.recipient,
        channel: follow_up.channel,
        template: follow_up.template,
        consent_version: follow_up.consent_version,
    };
    deliverable(handler, follow_up.case, delivery).await
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("notification-dispatch-runner-parity:{marker}");
    // A context is not named again beside the job's own.
    let (name, context, others): (_, _, &[&str]) = match data.get("context")?.as_str()? {
        "ordering" => (
            "ordering.notification-dispatcher",
            "ordering",
            &["notifications", "customer-feedback"],
        ),
        "notifications" => (
            "notifications.notification-dispatcher",
            "notifications",
            &["customer-feedback"],
        ),
        "public-presence" => (
            "public-presence.notification-dispatcher",
            "public-presence",
            &["notifications", "customer-feedback"],
        ),
        _ => return None,
    };
    let target = Bound::new(&data, context)?;
    let control = Bound::new(&data, "control")?;
    let further: Vec<_> = others
        .iter()
        .map(|context| Some((*context, Bound::new(&data, context)?)))
        .collect::<Option<_>>()?;
    if !contexts::keep(
        further
            .iter()
            .map(|(context, bound)| (*context, bound.endpoint(&comment))),
    ) {
        return None;
    }
    let ses = match data.get("ses") {
        None => None,
        Some(base) => Some(ses(base.as_str()?)?),
    };
    let done = run_dispatcher(
        &dispatcher(name, context),
        i32::try_from(data.get("interval")?.as_i64()?).ok()?,
        target.endpoint(&comment),
        control.endpoint(&comment),
        OWNER,
        ses.as_ref().map_or(Mailer::Noop, Mailer::Ses),
        leave,
    )
    .await;
    Some(match done {
        Ok(Done { pass, failed, .. }) => {
            let pass = match pass {
                JobPass::Contended => "contended".into(),
                JobPass::NotDue => "not due".into(),
                JobPass::Ran { due, ran, acted } => format!("ran {due} {ran} {acted}"),
            };
            // Deliveries due at one time are claimed in no particular order.
            let mut failed: Vec<_> = failed
                .into_iter()
                .map(|failed| format!("{}:{}", failed.item, failed.code.unwrap_or_default()))
                .collect();
            failed.sort_unstable();
            [vec![pass], failed].concat().join(" ")
        }
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler | Error::State) => "item refused".into(),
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
