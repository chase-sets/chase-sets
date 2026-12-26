//! Marked loopback fixture only. Never return operation fields, payloads or answers.
//!
//! One claim of inline outbound work, then each claimed attempt settled with the
//! answer the fixture gives for its listing, as a lane pass does once the
//! channel has answered.
use chase_sets_channels_outbound_operations_runner::budget::Policy;
use chase_sets_channels_outbound_operations_runner::claim::Claimed;
use chase_sets_channels_outbound_operations_runner::postgres::Operation;
use chase_sets_channels_outbound_operations_runner::postgres::claims::claim_batch;
use chase_sets_channels_outbound_operations_runner::postgres::held::Cutover;
use chase_sets_channels_outbound_operations_runner::postgres::settles::{
    Said, Spent, settle_attempt,
};
use chase_sets_channels_outbound_operations_runner::postgres::writers::{
    ConnectionHealth, LinkOutcomes,
};
use chase_sets_channels_outbound_operations_runner::settle::Answer;
use chase_sets_projection_runner::postgres::{
    Endpoint, Error, Handler,
    append::now,
    job::{Job, JobPass, Schedule, run_job_fenced},
};
use serde_json::{Map, Value};
use std::cell::Cell;
use std::io::{self, Read, Write};
use std::num::NonZeroU32;
use std::time::Duration;
use url::Url;

const DB: &str = "channels_outbound_operations_runner_parity";

struct Lane {
    owner: String,
    answers: Map<String, Value>,
    blocked: Cell<usize>,
}

impl Job for Lane {
    const SCHEDULE: Schedule = Schedule {
        name: "channels.outbound-operations-parity-probe",
        target: "channels",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(30),
    };
    type Item = (Operation, Claimed);

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Self::Item>, Error> {
        let at = now()?;
        let policy = Policy::default();
        let (batch, operations) = claim_batch(
            handler,
            &mut ConnectionHealth,
            Cutover::Unbound,
            &policy,
            Some("sandbox"),
            &self.owner,
            &at,
        )
        .await?;
        self.blocked.set(batch.blocked);
        let mut items = Vec::with_capacity(batch.claimed.len());
        for claimed in batch.claimed {
            let found = operations
                .iter()
                .find(|o| o.operation_id == claimed.operation);
            let operation = found.ok_or(Error::State)?;
            items.push((operation.clone(), claimed));
        }
        Ok(items)
    }

    async fn run(&self, handler: &mut Handler<'_>, item: &Self::Item) -> Result<bool, Error> {
        let (operation, claimed) = item;
        let said = said(self.answers.get(&operation.channel_listing_id));
        let spent = Spent {
            provider: &claimed.provider,
            environment: &claimed.environment,
            budget: &claimed.budget,
        };
        let at = now()?;
        settle_attempt(handler, &mut LinkOutcomes, operation, &spent, &said, &at).await?;
        Ok(true)
    }
}

/// What the stand-in channel said for a listing: its result, or nothing known.
fn said(given: Option<&Value>) -> Said {
    let Some(result) = given else {
        return Said::unknown();
    };
    let kind = result.get("kind").and_then(Value::as_str);
    let code = result.get("code").and_then(Value::as_str);
    let answer = match (kind, code) {
        (Some("succeeded"), _) => Answer::Succeeded,
        (Some("rejected"), Some(code)) => Answer::Rejected(code.into()),
        _ => return Said::unknown(),
    };
    Said {
        answer,
        result: result.clone(),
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
        || parsed.path() != "/channels_outbound_operations_runner_parity"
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

fn id(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 96
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b':' | b'.'))
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("channels-outbound-operations-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "outbound_native",
        "outbound_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "outbound_control",
        "outbound_lease_writer",
        &comment,
    )?;
    let owner = data.get("owner")?.as_str()?;
    let answers = data.get("answers")?.as_object()?;
    if !id(owner) || !answers.keys().all(|key| id(key)) {
        return None;
    }
    let lane = Lane {
        owner: owner.into(),
        answers: answers.clone(),
        blocked: Cell::new(0),
    };
    let pass = run_job_fenced(
        &lane,
        1,
        target,
        control,
        "channels-outbound-operations-native",
    )
    .await;
    let blocked = lane.blocked.get();
    Some(match pass {
        Ok(JobPass::Ran { due, ran, acted }) => {
            format!("ran {due} {ran} {acted} blocked {blocked}")
        }
        Ok(_) => "not run".into(),
        Err(Error::Handler) => "refused".into(),
        Err(Error::State) => "state refused".into(),
        Err(Error::Database) => "database refused".into(),
        Err(_) => "pass refused".into(),
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(65537).read_to_end(&mut input)?;
    let receipt = if input.len() <= 65536
        && let Ok(v) = serde_json::from_slice(&input)
    {
        probe(v).await.unwrap_or_else(|| "fixture refused".into())
    } else {
        "fixture refused".into()
    };
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
