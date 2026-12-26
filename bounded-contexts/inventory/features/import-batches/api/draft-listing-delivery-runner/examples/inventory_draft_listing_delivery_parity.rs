//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_inventory_draft_listing_delivery_runner::{
    Delivered, Refusal,
    postgres::{Claimed, Error, JobPass, TARGET, deliver_next, done},
};
use chase_sets_marketplace_inventory_draft_consumer_runner::{
    Authority,
    postgres::{READS, TARGET as MARKETPLACE, accept},
};
use chase_sets_projection_runner::postgres::{
    Endpoint, Handler,
    append::commit_wakes,
    contexts,
    job::Schedule,
    steps::{Steps, run_steps_fenced},
};
use serde_json::{Value, json};
use std::{
    io::{self, Read, Write},
    num::NonZeroU32,
    time::Duration,
};
use url::Url;

const DB: &str = "inventory_draft_listing_delivery_parity";
const OWNER: &str = "draft-delivery-native";
const OVERTAKE: &str = "UPDATE inventory_import_draft_listing_outbox SET claim_token = 'another' WHERE message_id = $1";

/// A lane of the incumbent's import batch jobs.
const fn lane(name: &'static str) -> Schedule {
    Schedule {
        name,
        target: TARGET,
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(20).unwrap(),
        pass_timeout: Duration::from_secs(50),
    }
}

/// What happens between Marketplace's answer and its record.
#[derive(Clone, Copy)]
enum Meanwhile {
    Nothing,
    /// The worker ends.
    Ends,
    /// Another delivery claims the message.
    Overtaken,
}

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
        let role = format!("draft_delivery_{name}");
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

/// Hands a message to Marketplace, as the host does.
async fn hand(
    steps: &mut Steps<'_>,
    claimed: &Claimed,
    meanwhile: Meanwhile,
) -> Result<Result<Value, Refusal>, Error> {
    let authority = Authority {
        tenant_id: claimed.tenant_id.clone(),
        account_id: claimed.account_id.clone(),
        performed_by_user_id: claimed.performed_by_user_id.clone(),
    };
    let recorded = claimed.recorded.as_ref();
    let accepted = accept(steps, &claimed.message, &authority, recorded).await?;
    match meanwhile {
        Meanwhile::Nothing => {}
        Meanwhile::Ends => return Err(Error::Drain),
        Meanwhile::Overtaken => {
            let overtake = async |handler: &mut Handler<'_>| {
                let overtake = handler.prepare(OVERTAKE).await?;
                handler.execute(&overtake, &[&claimed.message_id]).await
            };
            steps.on(TARGET, overtake).await?;
        }
    }
    Ok(accepted.map_err(|refused| Refusal {
        code: refused.code(),
        permanent: refused.permanent(),
    }))
}

/// The line the worker logs of a delivery, as the incumbent's logger is given it.
fn logged(delivered: &Delivered) -> Option<Value> {
    let line = delivered.logged()?;
    let level = if line.error { "error" } else { "warn" };
    let fields = json!({
        "type": line.kind,
        "messageId": delivered.message,
        "attempts": delivered.attempts,
        "code": line.code,
    });
    Some(json!([level, line.text, fields]))
}

async fn probe(data: Value) -> Option<Value> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("inventory-draft-listing-delivery-parity:{marker}");
    let schedule = match data.get("lane")?.as_u64()? {
        1 => lane("job:inventory.import-batch-jobs.lane-1"),
        2 => lane("job:inventory.import-batch-jobs.lane-2"),
        _ => return None,
    };
    let meanwhile = match data.get("meanwhile").map(Value::as_str) {
        None => Meanwhile::Nothing,
        Some(Some("ends")) => Meanwhile::Ends,
        Some(Some("overtaken")) => Meanwhile::Overtaken,
        Some(_) => return None,
    };
    let target = Bound::new(&data, TARGET)?;
    let control = Bound::new(&data, "control")?;
    let further = [MARKETPLACE].into_iter().chain(READS);
    let further: Vec<_> = further
        .map(|context| Some((context, Bound::new(&data, context)?)))
        .collect::<Option<_>>()?;
    let kept = further
        .iter()
        .map(|(context, bound)| (*context, bound.endpoint(&comment)));
    if !contexts::keep(kept) {
        return None;
    }
    let wakes = data.get("wakes").and_then(Value::as_bool) == Some(true);
    if wakes && !commit_wakes(vec![MARKETPLACE.into()]) {
        return None;
    }

    let mut line = None;
    let deliver = async |steps: &mut Steps<'_>| {
        let hand =
            async |steps: &mut Steps<'_>, claimed: &Claimed| hand(steps, claimed, meanwhile).await;
        let delivered = deliver_next(steps, hand).await?;
        line = delivered.as_ref().and_then(logged);
        Ok(done(delivered.as_ref()))
    };
    let pass = run_steps_fenced(
        &schedule,
        i32::try_from(data.get("interval")?.as_i64()?).ok()?,
        target.endpoint(&comment),
        control.endpoint(&comment),
        OWNER,
        deliver,
    )
    .await;
    let pass = match pass {
        Ok(done) => {
            let pass = match done.pass {
                JobPass::Contended => "contended".into(),
                JobPass::NotDue => "not due".into(),
                JobPass::Ran { due, ran, acted } => format!("ran {due} {ran} {acted}"),
            };
            let failed = done.failed.into_iter();
            let failed = failed.map(|one| format!("{}={}", one.item, one.code.unwrap_or_default()));
            [pass]
                .into_iter()
                .chain(failed)
                .collect::<Vec<_>>()
                .join(" ")
        }
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler | Error::State) => "item refused".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(_) => "pass refused".into(),
    };
    Some(json!({ "pass": pass, "logged": line }))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(16385).read_to_end(&mut input)?;
    let receipt = if input.len() <= 16384
        && let Ok(v) = serde_json::from_slice(&input)
    {
        probe(v).await
    } else {
        None
    };
    let receipt = receipt.unwrap_or_else(|| json!({ "pass": "fixture refused" }));
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
