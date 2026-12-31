//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
//! Two groups whose passes have four seconds, over items that take as long as a table says.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay,
    postgres::{
        BlockedStreamRetryState, Endpoint, Endpoints, Error, GroupApplied, GroupRecovered,
        GroupRecovery, Handler, MemberPass, Projection, Receipt, Recovered, Recovery, Request,
        Retried, recover_fenced, recover_group_fenced, retry_fenced, run_group_fenced, run_once,
    },
    recovery::Reset,
};
use serde_json::{Value, json};
use std::{
    io::{self, Read, Write},
    num::{NonZeroU32, NonZeroUsize},
    time::{Duration, Instant},
};
use url::Url;

const DB: &str = "pass_deadline_runner_parity";
const OWNER: &str = "pass-deadline-native";
/// Half of the time the item takes, and whether it is refused.
const PACE: &str =
    "SELECT refused, pg_sleep(seconds / 2) IS NULL AS slept FROM timed_pace WHERE item = $1";
const WRITE: &str = "INSERT INTO timed_items (item, applied, last_position) VALUES ($1, 1, $2) ON CONFLICT (item) DO UPDATE SET applied = timed_items.applied + 1, last_position = EXCLUDED.last_position";

const fn replay(
    names: [&'static str; 5],
    source: &'static str,
    events: &'static [&'static str],
) -> Replay {
    let [subscription, projection, checkpoint, lease, target] = names;
    Replay {
        subscription,
        projection,
        source,
        target,
        version: 1,
        revision: 1,
        checkpoint,
        lease,
        event_types: events,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(3).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(30).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(4),
        rejected: "The item was refused.",
        interrupted: "The item was not written.",
    }
}

async fn write(handler: &mut Handler<'_>, event: &Fact) -> Result<(), Error> {
    let item = event.payload["item"].as_str().ok_or(Error::State)?;
    let write = handler.prepare(WRITE).await?;
    handler.execute(&write, &[&item, &event.position]).await?;
    let pace = handler.prepare(PACE).await?;
    for _ in 0..2 {
        match handler.query(&pace, &[&item]).await?.first() {
            Some(row) if row.get::<_, bool>(0) => return Err(Error::Handler),
            _ => {}
        }
    }
    Ok(())
}

struct Timed;
impl Projection for Timed {
    const REPLAY: Replay = replay(
        [
            "fixture.timed-projection",
            "timed-projection",
            "timed-projection:upstream:v1",
            "projection-group:fixture.timed-projection",
            "fixture",
        ],
        "upstream",
        &["upstream.item.timed"],
    );
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, event: &Fact) -> Result<(), Error> {
        write(handler, event).await
    }
}

/// The pair's two subscriptions: another context's facts, then the group's own.
struct Upstream;
impl Projection for Upstream {
    const REPLAY: Replay = replay(
        [
            "fixture.timed-pair-projection-upstream",
            "timed-pair-projection",
            "timed-pair-projection:upstream:v1",
            "projection-group:fixture.timed-pair-projection",
            "fixture",
        ],
        "upstream",
        &["upstream.pair.timed"],
    );
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const ORDER: u32 = 0;
    async fn apply(&self, handler: &mut Handler<'_>, event: &Fact) -> Result<(), Error> {
        write(handler, event).await
    }
}
struct Own;
impl Projection for Own {
    const REPLAY: Replay = replay(
        [
            "fixture.timed-pair-projection-own",
            "timed-pair-projection",
            "timed-pair-projection:fixture:v1",
            "projection-group:fixture.timed-pair-projection",
            "fixture",
        ],
        "fixture",
        &["fixture.pair.timed"],
    );
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const ORDER: u32 = 1;
    async fn apply(&self, handler: &mut Handler<'_>, event: &Fact) -> Result<(), Error> {
        write(handler, event).await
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
        || parsed.path() != "/pass_deadline_runner_parity"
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

fn members(members: &[MemberPass]) -> String {
    let each = members
        .iter()
        .map(|m| format!(" {} {}", m.checkpoint, m.processed));
    each.collect()
}

/// One leased call of the host's, by name.
async fn step(name: &str, at: [Endpoint<'_>; 3]) -> Result<String, Error> {
    if name == "rest" {
        tokio::time::sleep(Duration::from_secs(2)).await;
        return Ok(name.into());
    }
    let mut at = at;
    let name = match name.strip_prefix("unverified ") {
        // A pass one of whose three databases is not the one it should be.
        Some(which) => {
            let i = ["source", "target", "control"]
                .iter()
                .position(|n| *n == which);
            at[i.ok_or(Error::State)?].database_comment = Some("another database");
            "run"
        }
        None => name,
    };
    let [source, target, control] = at;
    let endpoints = Endpoints {
        source,
        target,
        control,
    };
    let contended = || "contended".to_owned();
    if let Some(stream) = name.strip_prefix("retry ") {
        let retried = retry_fenced(Timed, endpoints, OWNER, stream).await?;
        return Ok(retried.map_or_else(contended, |Retried { retry, .. }| {
            let state = match retry.state {
                BlockedStreamRetryState::StillBlocked(why) => format!("{why:?}"),
                state => format!("{state:?}"),
            };
            format!("{} {}", state.to_lowercase(), retry.applied)
        }));
    }
    Ok(match name {
        "run" => match run_once(Timed, endpoints, OWNER).await? {
            Receipt::Contended => contended(),
            Receipt::Applied {
                checkpoint,
                processed,
            } => format!("applied {checkpoint} {processed}"),
        },
        "recover" => recover_fenced(Timed, endpoints, OWNER, Request::Recover)
            .await?
            .map_or_else(contended, |Recovered { step, .. }| match step {
                Recovery::Current => "current".into(),
                Recovery::Reset => "reset".into(),
                Recovery::Replayed {
                    checkpoint,
                    processed,
                } => format!("replayed {checkpoint} {processed}"),
                Recovery::Completed { checkpoint } => format!("completed {checkpoint}"),
            }),
        "pair" => run_group_fenced((Upstream, Own), &[source, target], target, control, OWNER)
            .await?
            .map_or_else(contended, |GroupApplied { members: ran, .. }| {
                format!("applied{}", members(&ran))
            }),
        "pair-recover" => {
            let request = Request::Recover;
            let sources = [source, target];
            recover_group_fenced((Upstream, Own), &sources, target, control, OWNER, request)
                .await?
                .map_or_else(contended, |GroupRecovered { step, .. }| match step {
                    GroupRecovery::Current => "current".into(),
                    GroupRecovery::Reset => "reset".into(),
                    GroupRecovery::Replayed { members: ran } => {
                        format!("replayed{}", members(&ran))
                    }
                    GroupRecovery::Completed { members: ran } => {
                        format!("completed{}", members(&ran))
                    }
                })
        }
        _ => return Err(Error::State),
    })
}

/// Each step's receipt and how long it took, all in this one process.
async fn probe(data: Value) -> Option<Value> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("pass-deadline-runner-parity:{marker}");
    let at = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    let source = at("source", "timed_upstream", "timed_source_reader")?;
    let target = at("target", "timed_native", "timed_target_writer")?;
    let control = at("control", "timed_control", "timed_lease_writer")?;
    let mut receipts = Vec::new();
    for name in data.get("steps")?.as_array()? {
        let began = Instant::now();
        let receipt = match step(name.as_str()?, [source, target, control]).await {
            Ok(receipt) => receipt,
            Err(error) => format!("{error:?}").to_lowercase(),
        };
        receipts.push(json!([receipt, began.elapsed().as_millis() as u64]));
    }
    Some(receipts.into())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(16385).read_to_end(&mut input)?;
    let receipts = match serde_json::from_slice(&input) {
        Ok(data) if input.len() <= 16384 => probe(data).await,
        _ => None,
    };
    serde_json::to_writer(io::stdout().lock(), &receipts)?;
    io::stdout().lock().write_all(b"\n")
}
