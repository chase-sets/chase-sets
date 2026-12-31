//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
//!
//! A lane on tables of its own, whose jobs and units say in their payloads what
//! becomes of them, for what all lanes share.
use chase_sets_projection_runner::postgres::{
    Endpoint, Error, Handler,
    append::Decided,
    contexts,
    job::{JobPass, Schedule},
    lane::{
        Claim, DurableJobStatus, Ended, Halt, Held, Jobs, Lane, Parent, Reconciled, Record,
        UnitEnd, UnitState, Units, run_lane_fenced, worker_stopping,
    },
    sweeps::Done,
};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Read, Write},
    num::NonZeroU32,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};
use url::Url;

const DB: &str = "durable_job_lane_runner_parity";
/// The lane's own context, whose items' stock it writes.
const TARGET: &str = "inventory";
/// Whose requests reserve that stock, and its own listings.
const MARKETPLACE: &str = "marketplace";
/// How long a step of a job's work takes.
const STEP: Duration = Duration::from_millis(100);

static STOPPED: AtomicBool = AtomicBool::new(false);
/// Set once the test tells work that waits to go on to its end.
static WENT: AtomicBool = AtomicBool::new(false);
/// Asks for a column that is not there, as a statement does that a migration left behind.
const REFUSED: &str = "SELECT missing FROM fixture_jobs";
/// Takes a parameter of its column's type, which a migration may change.
const MOVED: &str = "SELECT count(*) FROM fixture_moved WHERE COALESCE(kept, $1) IS NOT NULL";
/// The units of a job that have not ended.
const OPEN: &str = "SELECT count(*)::integer FROM fixture_work_units
    WHERE job_id = $1 AND state IN ('queued', 'running')";

/// `WHOLE_FIRST` looks for whole jobs before units, and so cuts none.
struct Fixture<const WHOLE_FIRST: bool>;

/// Appends an event to a stream that a request may have reserved.
async fn write(
    handler: &mut Handler<'_>,
    job: &Record,
    stream: &str,
    event: Decided,
) -> Result<(), Error> {
    let loaded = handler.target_stream(stream).await?.len();
    let loaded = i64::try_from(loaded).map_err(|_| Error::State)?;
    let context = job.context().ok_or(Error::State)?;
    handler.append(&context, stream, loaded, &[event]).await
}

/// Runs into what the database refuses each time, if a payload says so.
async fn refuse(handler: &Handler<'_>, payload: &Value) -> Result<(), Error> {
    if payload["refused"] == true {
        handler.prepare(REFUSED).await?;
    }
    Ok(())
}

/// Runs into the same without a word of it, if a payload says so.
async fn swallow(handler: &Handler<'_>, payload: &Value) {
    if payload["swallowed"] == true {
        let _ = handler.prepare(REFUSED).await;
    }
}

/// Changes the stock of the item a payload names, if it names one.
async fn adjust(handler: &mut Handler<'_>, job: &Record, payload: &Value) -> Result<(), Error> {
    let Some(item) = payload["item"].as_str() else {
        return Ok(());
    };
    let context = job.context().ok_or(Error::State)?;
    let adjusted = Decided {
        kind: "inventory.item.adjusted",
        payload: json!({"accountId": context.audit.for_account_id, "itemId": item}),
    };
    let stream = format!("inventory.item-{item}");
    write(handler, job, &stream, adjusted).await
}

/// Changes the price of one of Marketplace's listings.
async fn reprice(handler: &mut Handler<'_>, job: &Record, listing: &str) -> Result<(), Error> {
    let repriced = Decided {
        kind: "marketplace.listing.price-updated",
        payload: json!({"listingId": listing}),
    };
    let stream = format!("marketplace.listing-{listing}");
    write(handler, job, &stream, repriced).await
}

/// The steps of a job or unit that has done `from` of them, each saved by a job.
async fn steps(claim: &mut Claim<'_, '_>, payload: &Value, from: u64) -> Result<(), Halt> {
    for step in from..payload["steps"].as_u64().unwrap_or(0) {
        let unit = claim.unit().is_some();
        let save = async |held: &mut Held<'_, '_>| match unit {
            true => Ok(()),
            false => held.save(&json!({"step": step + 1}), None).await,
        };
        claim.on(save).await?;
        tokio::time::sleep(STEP).await;
        // Whether the slice is spent does not matter to one that waits to be told.
        if payload["waits"] != true || STOPPED.load(Ordering::SeqCst) {
            claim.check()?;
        } else if WENT.load(Ordering::SeqCst) {
            break;
        }
    }
    Ok(())
}

/// Sends one statement before and after its work waits, and saves how it went from then on.
async fn moved(claim: &mut Claim<'_, '_>, payload: &Value) -> Result<Ended, Halt> {
    let asks = async |held: &mut Held<'_, '_>| -> Result<(), Halt> {
        held.rows(MOVED, &[&json!(0)]).await?;
        Ok(())
    };
    // The first one learns what the parameter is, and the second one uses it.
    claim.on(&asks).await?;
    claim.on(&asks).await?;
    steps(claim, payload, 0).await?;
    let mut said = Vec::new();
    for _ in 0..3 {
        said.push(match claim.on(&asks).await {
            Ok(()) => "read",
            Err(Halt::Error(Error::Database)) => "refused",
            Err(halt) => return Err(halt),
        });
    }
    let complete = async |held: &mut Held<'_, '_>| {
        let progress = held.job().progress.clone();
        held.complete(&progress, &json!({"said": said})).await
    };
    claim.on(complete).await
}

/// Holds its claim until it can renew it no more, and saves that it did, as work does
/// that has called another service.
async fn lose(claim: &mut Claim<'_, '_>) -> Halt {
    loop {
        if let Err(halt) = claim.renew().await {
            let save =
                async |held: &mut Held<'_, '_>| held.save(&json!({"settled": true}), None).await;
            return claim.settle(save).await.err().unwrap_or(halt);
        }
        tokio::time::sleep(STEP).await;
    }
}

impl<const WHOLE_FIRST: bool> Lane for Fixture<WHOLE_FIRST> {
    const SCHEDULE: Schedule = Schedule {
        name: "job:fixture.jobs.lane-1",
        target: TARGET,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(5).unwrap(),
        pass_timeout: Duration::from_secs(30),
    };
    const JOBS: Jobs = Jobs {
        units: Some(Units {
            table: "fixture_work_units",
            kinds: &["parts", "cut"],
            workflow_limit: 2,
            job_limit: 2,
        }),
        reconciled: &["parts", "cut"],
        whole_first: WHOLE_FIRST,
        ..Jobs::new(
            "fixture_jobs",
            "fixture_job_events",
            if WHOLE_FIRST {
                &["whole"]
            } else {
                &["whole", "cut"]
            },
        )
    };
    const SLICE: Duration = Duration::from_millis(1500);
    const FAILED: &'static str = "The fixture's job failed.";
    const TERMINALS: Option<&'static str> = Some(MARKETPLACE);

    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let payload = claim.job().payload.clone();
        if payload["spoils"] == true && claim.job().attempt == 1 {
            // A stored text is read as JSON again, which this one is not.
            let save = async |held: &mut Held<'_, '_>| held.save(&json!("spoiled"), None).await;
            claim.on(save).await?;
        }
        if payload["loses"] == true {
            return Err(lose(claim).await);
        }
        if payload["moves"] == true {
            return moved(claim, &payload).await;
        }
        let from = claim.job().progress["step"].as_u64().unwrap_or(0);
        steps(claim, &payload, from).await?;
        if let Some(listing) = payload["listing"].as_str() {
            let job = claim.job().clone();
            let work = async |handler: &mut Handler<'_>| reprice(handler, &job, listing).await;
            claim.elsewhere(MARKETPLACE, work).await?;
        }
        let complete = async |held: &mut Held<'_, '_>| {
            let job = held.job().clone();
            refuse(held, &payload).await?;
            adjust(held, &job, &payload).await?;
            let result = json!({"attempt": job.attempt});
            held.complete(&job.progress, &result).await
        };
        claim.on(complete).await
    }

    async fn unit(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let unit = claim.unit().cloned().ok_or(Error::State)?;
        steps(claim, &unit.payload, 0).await?;
        let finish = async |held: &mut Held<'_, '_>| {
            let job = held.job().clone();
            refuse(held, &unit.payload).await?;
            adjust(held, &job, &unit.payload).await?;
            let end = UnitEnd {
                state: UnitState::Completed,
                result: Some(&json!({"attempt": unit.attempt})),
                message: None,
            };
            let ended = held.finish(self, end).await;
            swallow(held, &unit.payload).await;
            ended
        };
        claim.on(finish).await
    }

    async fn parent(&self, held: &mut Held<'_, '_>, ended: UnitState) -> Result<Parent, Halt> {
        let open = held.prepare(OPEN).await?;
        let open = held.query(&open, &[&held.job().id]).await?;
        let open: i32 = open[0].try_get(0).map_err(|_| Error::Database)?;
        Ok(Parent {
            progress: json!({"unit": ended.as_str()}),
            result: None,
            status: match open {
                0 => DurableJobStatus::Completed,
                _ => DurableJobStatus::Running,
            },
        })
    }

    async fn reconcile(
        &self,
        handler: &mut Handler<'_>,
        job: &Record,
    ) -> Result<Reconciled, Error> {
        let payload = &job.payload;
        adjust(handler, job, payload).await?;
        let progress = payload["progress"].clone();
        match payload["ends"].as_str() {
            Some("completed") => Ok(Reconciled::Completed {
                progress,
                result: payload.get("result").cloned(),
            }),
            Some("failed") => Ok(Reconciled::Failed {
                progress,
                message: "Nothing is left of it.".into(),
            }),
            Some("refused") => Err(Error::Handler),
            _ => Ok(Reconciled::Left),
        }
    }

    async fn exhausted(&self, handler: &mut Handler<'_>, job: &Record) -> Result<(), Error> {
        adjust(handler, job, &job.payload).await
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
        || parsed.path() != "/durable_job_lane_runner_parity"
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

/// What a pass counted, and the jobs it named as failed.
fn receipt(done: Done) -> String {
    match done.pass {
        JobPass::Contended => "contended".into(),
        JobPass::NotDue => "not due".into(),
        JobPass::Ran { due, ran, acted } => {
            let failed = done.failed.into_iter().map(|failed| failed.item);
            let counts = format!("ran {due} {ran} {acted}");
            std::iter::once(counts)
                .chain(failed)
                .collect::<Vec<_>>()
                .join(" ")
        }
    }
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("durable-job-lane-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "durable_job_lane_native",
        "durable_job_lane_target_writer",
        &comment,
    )?;
    let marketplace = endpoint(
        &data,
        "marketplace",
        "durable_job_lane_marketplace",
        "durable_job_lane_terminal_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "durable_job_lane_control",
        "durable_job_lane_lease_writer",
        &comment,
    )?;
    if !contexts::keep([(MARKETPLACE, marketplace)]) {
        return None;
    }
    if data.get("stopping").and_then(Value::as_bool) == Some(true) {
        stop();
    }
    let owner = "lane-native";
    let whole_first = data.get("wholeFirst").and_then(Value::as_bool);
    let pass = if whole_first == Some(true) {
        run_lane_fenced(&Fixture::<true>, 1, target, control, owner).await
    } else {
        run_lane_fenced(&Fixture::<false>, 1, target, control, owner).await
    };
    Some(match pass {
        Ok(done) => receipt(done),
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler | Error::State) => "item refused".into(),
        Err(Error::Unsettled) => "still reserved".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(_) => "pass refused".into(),
    })
}

/// As the host does once the worker asks it to stop.
fn stop() {
    worker_stopping();
    STOPPED.store(true, Ordering::SeqCst);
}

/// The next line of the input, or nothing where it ends or is too long.
fn line() -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    io::stdin()
        .lock()
        .take(16385)
        .read_until(b'\n', &mut line)?;
    Ok(if line.len() > 16384 { Vec::new() } else { line })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let input = serde_json::from_slice(&line()?);
    thread::spawn(|| {
        while let Ok(told) = line() {
            match told.as_slice() {
                b"stop\n" => stop(),
                b"go\n" => WENT.store(true, Ordering::SeqCst),
                _ => break,
            }
        }
    });
    let receipt = match input {
        Ok(v) => probe(v).await,
        Err(_) => None,
    };
    let receipt = receipt.unwrap_or_else(|| "fixture refused".into());
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
