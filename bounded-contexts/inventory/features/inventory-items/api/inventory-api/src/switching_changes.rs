//! A seller's own record of their stock, taken in a part at a time, and the moment they begin to sell
//! from the stock here: the changes of `import-batches/api/ledger-route.ts`, with `stageLedger` of
//! `read-model/ledger.ts` and `activateCutoverBaseline` of `read-model/cutover.ts`.
//!
//! Neither changes any stock. What is refused stores nothing.

use crate::{
    Row, column, digest, hex, is_uuid,
    ledger::{self, Chunk, Refusal, written},
    mutations::{LOCK, NAMED, text as bind},
    switching::{Long, all, records, told},
    text, uncached,
};
use chase_sets_api_mounts::{Answer, Body, Call, Failed, coerce, instant, rows};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type, now};
use chase_sets_projection_runner::time;
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

/// How many bytes a file may have.
const LARGEST: usize = 8 * 1024 * 1024;
/// How many records of an account are kept, and how many rows a refusal names.
const MOST_RUNS: usize = 8;
const NAMES: usize = 5;
/// How many rows a part may have.
const MOST_ROWS: i64 = 1000;
/// How old a record may be that selling begins with.
const DAY: i64 = 86_400_000;

/// The run a part belongs to. A file that does not say when it was made keeps the time of its first
/// arrival.
pub const ADMIT: &str = "INSERT INTO inventory_switch_runs AS r (account_id, run_id, source, as_of, parts, expected) \
    VALUES ($1, gen_random_uuid(), $2, coalesce($3::text::timestamptz, \
        (SELECT as_of FROM inventory_switch_runs WHERE account_id = $1 AND source = $2 LIMIT 1), \
        clock_timestamp()), $4, $5) \
    ON CONFLICT (account_id, source, as_of) DO UPDATE SET touched_at = clock_timestamp() \
        WHERE r.parts = $4 AND r.expected = $5 \
    RETURNING r.run_id::text AS run_id, r.parts, r.expected, r.received, r.staged";
pub const RUNS: &str = "SELECT run.run_id::text AS run_id, run.received = run.parts AS is_finished \
    FROM inventory_switch_runs AS run WHERE run.account_id = $1 \
    ORDER BY run.touched_at DESC, run.run_id DESC FOR UPDATE";
const FORGET: &str =
    "DELETE FROM inventory_switch_runs WHERE account_id = $1 AND run_id = $2::text::uuid";
pub const CHANGED: &str = "SELECT r.record_id FROM jsonb_to_recordset($3::text::jsonb) AS t(facts jsonb, digest text) \
    JOIN inventory_switch_revisions AS r ON r.account_id = $1 AND r.source = $2 \
        AND r.kind = t.facts->>'kind' AND r.record_id = t.facts->>'id' \
        AND r.revision = (t.facts->>'revision')::integer \
    WHERE r.digest <> t.digest ORDER BY r.record_id LIMIT 5";
const ATTEMPT: &str = "INSERT INTO inventory_switch_attempts AS a (account_id, attempt, digest, run_id) \
    VALUES ($1, $2::text::uuid, $3, $4::text::uuid) \
    ON CONFLICT (account_id, attempt) DO UPDATE SET digest = a.digest WHERE a.digest = $3 RETURNING 1 AS one";
const HAS_PART: &str = "SELECT 1 AS one FROM inventory_switch_parts \
    WHERE account_id = $1 AND run_id = $2::text::uuid AND part = $3 AND digest = $4";
const PART: &str = "INSERT INTO inventory_switch_parts (account_id, run_id, part, digest) \
    VALUES ($1, $2::text::uuid, $3, $4)";
pub const KEEP: &str = "WITH saved AS ( \
        INSERT INTO inventory_switch_revisions AS r (account_id, source, kind, record_id, revision, digest, facts) \
        SELECT $1, $4, t.facts->>'kind', t.facts->>'id', (t.facts->>'revision')::integer, t.digest, t.facts \
        FROM jsonb_to_recordset($5::text::jsonb) AS t(facts jsonb, digest text) \
        ORDER BY t.facts->>'kind', t.facts->>'id' \
        ON CONFLICT (account_id, source, kind, record_id, revision) DO UPDATE SET digest = r.digest \
            WHERE r.digest = EXCLUDED.digest RETURNING r.kind, r.record_id, r.revision) \
    INSERT INTO inventory_switch_members (account_id, run_id, part, source, kind, record_id, revision) \
    SELECT $1, $2::text::uuid, $3, $4, saved.kind, saved.record_id, saved.revision FROM saved \
    ON CONFLICT DO NOTHING RETURNING kind, record_id";
/// Those of a part that another part of the same record has.
const TAKEN: &str = "SELECT member.kind, member.record_id FROM inventory_switch_members AS member \
    WHERE member.account_id = $1 AND member.run_id = $2::text::uuid AND member.part <> $3 \
        AND (member.kind, member.record_id) IN ( \
            SELECT t.facts->>'kind', t.facts->>'id' FROM jsonb_to_recordset($4::text::jsonb) AS t(facts jsonb))";
const ADVANCE: &str = "UPDATE inventory_switch_runs \
    SET received = $3, staged = staged + $4, touched_at = clock_timestamp() \
    WHERE account_id = $1 AND run_id = $2::text::uuid";

pub const BASELINE: &str = "SELECT baseline_id::text AS baseline_id, run_id::text AS run_id, source, digest, status, \
        old_writer_stopped_at, shadow_batch_id, shadow_verified_at, drift \
    FROM inventory_switch_cutover_baselines WHERE account_id = $1 FOR UPDATE";
const LATEST: &str = "SELECT run.run_id::text AS run_id, run.received = run.parts AS is_finished \
    FROM inventory_switch_runs AS run WHERE run.account_id = $1 \
    ORDER BY run.touched_at DESC, run.run_id DESC LIMIT 1";
/// Its columns are in the order the digest of a baseline is made of.
pub const FACTS: &str = concat!(
    "SELECT m.kind, m.record_id, m.revision, r.digest, r.facts ",
    records!(),
    " ORDER BY m.kind, m.record_id, m.revision"
);
pub const BEGIN: &str = "INSERT INTO inventory_switch_cutover_baselines \
        (account_id, baseline_id, run_id, source, digest, status, old_writer_stopped_at) \
    VALUES ($1, gen_random_uuid(), $2::text::uuid, $3, $4, 'awaiting-shadow', $5::text::timestamptz) \
    ON CONFLICT (account_id) DO UPDATE SET \
        baseline_id = EXCLUDED.baseline_id, run_id = EXCLUDED.run_id, source = EXCLUDED.source, \
        digest = EXCLUDED.digest, status = 'awaiting-shadow', \
        old_writer_stopped_at = EXCLUDED.old_writer_stopped_at, shadow_batch_id = NULL, \
        shadow_verified_at = NULL, drift = NULL, activated_at = clock_timestamp()";

/// Why a change was not made.
enum Stop {
    /// It cannot be, and this is what the seller is told.
    Told(Answer),
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

/// An error with a code, and what else it says.
fn refusal(status: StatusCode, code: &str, more: Value) -> Answer {
    let mut error = json!({ "code": code });
    if let (Some(error), Value::Object(more)) = (error.as_object_mut(), more) {
        error.extend(more);
    }
    Answer::new(status, json!({ "error": error }))
}

/// `LedgerConflict`
fn conflict(more: Value) -> Stop {
    Stop::Told(refusal(StatusCode::CONFLICT, "ledger-conflict", more))
}

/// `CutoverRefused`
fn not_begun(reason: &str, drift: &Value) -> Stop {
    let more = json!({ "reason": reason, "drift": drift });
    Stop::Told(refusal(StatusCode::CONFLICT, "cutover-refused", more))
}

fn told_never(answer: Answer) -> Answer {
    uncached(answer, "no-store")
}

/// A change in one transaction. Whatever stops it takes back what it stored.
async fn made(
    db: &Pool,
    work: impl AsyncFnOnce(&mut Session) -> Result<Value, Stop>,
) -> Result<Answer, Failed> {
    let mut session = db.session().await?;
    session.begin().await?;
    match work(&mut session).await {
        Ok(told) => {
            session.commit().await?;
            Ok(told_never(Answer::ok(told)))
        }
        Err(Stop::Told(answer)) => {
            session.rollback().await?;
            Ok(told_never(answer))
        }
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// Work of many rows, beside the requests of others.
async fn apart<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, Failed> {
    let done = tokio::task::spawn_blocking(work).await;
    done.map_err(|_| Failed("a record could not be worked on".into()))
}

/// A part of a record, as its statements take it.
struct Part {
    chunk: Chunk,
    digest: String,
    /// Each row with its own digest.
    facts: String,
}

impl Part {
    fn read(file: &[u8]) -> Result<Self, Refusal> {
        let file = String::from_utf8_lossy(file);
        let chunk = ledger::read(file.strip_prefix('\u{feff}').unwrap_or(&file))?;
        let mut facts = String::from("[");
        for (at, record) in chunk.records.iter().enumerate() {
            let record = written(record);
            let comma = if at == 0 { "" } else { "," };
            facts += &format!(
                r#"{comma}{{"facts":{record},"digest":"{}"}}"#,
                digest(&record)
            );
        }
        facts.push(']');
        Ok(Self {
            digest: digest(&written(&chunk)),
            chunk,
            facts,
        })
    }
}

/// `POST /switching-tools`
pub async fn take(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let account = call.signed_in()?.account_id.clone();
    let (named, kind) = (call.header(NAMED), call.header("content-type"));
    let refused = |status, code, more| Ok(told_never(refusal(status, code, more)));
    let file = match call.body.read_up_to(LARGEST).await {
        Ok(file) => file,
        Err(unread) if unread.status == StatusCode::PAYLOAD_TOO_LARGE => {
            let more = json!({ "reason": "file-limit" });
            return refused(unread.status, "invalid-ledger", more);
        }
        Err(unread) => return Ok(told_never(unread)),
    };
    let Some(attempt) = named.filter(|name| is_uuid(name)) else {
        return refused(StatusCode::BAD_REQUEST, "invalid-attempt", json!({}));
    };
    let kind = kind.as_deref().and_then(|kind| kind.split(';').next());
    if kind != Some("text/csv") {
        let status = StatusCode::UNSUPPORTED_MEDIA_TYPE;
        return refused(status, "invalid-file", json!({}));
    }
    match apart(move || Part::read(&file)).await? {
        Err(Refusal { row, reason }) => {
            let more = json!({ "row": row, "reason": reason });
            refused(StatusCode::BAD_REQUEST, "invalid-ledger", more)
        }
        Ok(part) => made(db, async |db| stage(db, &account, &attempt, &part).await).await,
    }
}

const fn whole(number: &i64) -> Param<'_> {
    (number, Type::INT8)
}

/// `stageLedger`
async fn stage(db: &mut Session, account: &str, attempt: &str, part: &Part) -> Result<Value, Stop> {
    let Chunk { run, records } = &part.chunk;
    let count = records.len() as i64;
    // One part at a time of an account, until the transaction ends.
    let lock = format!("inventory-switch/{account}");
    db.query(LOCK, &[bind(&lock)]).await?;
    let binds = [
        bind(&account),
        bind(&run.source),
        bind(&run.as_of),
        whole(&run.parts),
        whole(&run.records),
    ];
    let admitted = db.query(ADMIT, &binds).await?;
    let Some(state) = admitted.first() else {
        return Err(conflict(json!({ "reason": "export-conflict" })));
    };
    let id: &str = column(state, "run_id")?;
    let number = |name| column::<i32>(state, name).map(i64::from);
    let (received, staged) = (number("received")?, number("staged")?);
    let (parts, expected) = (number("parts")?, number("expected")?);
    if received == 0 {
        make_room(db, account, parts).await?;
    }
    if run.part > received + 1 {
        let more = json!({ "reason": "out-of-order", "part": received + 1 });
        return Err(conflict(more));
    }
    let refused = |reason: &str| conflict(json!({ "reason": reason, "part": run.part }));
    let naming = |reason: &str, names: Vec<&str>| {
        conflict(json!({ "reason": reason, "part": run.part, "records": names }))
    };

    let binds = [bind(&account), bind(&run.source), bind(&part.facts)];
    let changed = db.query(CHANGED, &binds).await?;
    if !changed.is_empty() {
        let names = changed.iter().map(|row| column(row, "record_id"));
        return Err(naming("changed", names.collect::<Result<_, _>>()?));
    }
    let binds = [
        bind(&account),
        bind(&attempt),
        bind(&part.digest),
        bind(&id),
    ];
    if db.query(ATTEMPT, &binds).await?.is_empty() {
        return Err(refused("attempt"));
    }
    let receipt = json!({ "run": id, "part": run.part, "accepted": count });
    let of_part = [
        bind(&account),
        bind(&id),
        whole(&run.part),
        bind(&part.digest),
    ];
    if received >= run.part {
        let is_same = !db.query(HAS_PART, &of_part).await?.is_empty();
        return if is_same {
            Ok(receipt)
        } else {
            Err(refused("part-conflict"))
        };
    }
    // What is still to come fits in the parts that are left, and leaves none empty.
    let (rest, left) = (expected - staged - count, parts - run.part);
    if rest < left || rest > left * MOST_ROWS {
        return Err(refused("counts"));
    }
    db.execute(PART, &of_part).await?;
    let binds = [
        bind(&account),
        bind(&id),
        whole(&run.part),
        bind(&run.source),
        bind(&part.facts),
    ];
    // Only how many there are. A file can have 50,000 rows.
    let kept = db.execute(KEEP, &binds).await?;
    if kept != records.len() as u64 {
        let [owner, run, part, _, facts] = binds;
        let taken = db.query(TAKEN, &[owner, run, part, facts]).await?;
        let taken = taken
            .iter()
            .map(|row| Ok((column(row, "kind")?, column(row, "record_id")?)));
        let taken: HashSet<(&str, &str)> = taken.collect::<Result<_, Failed>>()?;
        let sent = records.iter().map(|record| (record.kind(), record.id()));
        let names = sent.filter(|one| taken.contains(one));
        let names = names.take(NAMES).map(|(_, id)| id);
        return Err(naming("duplicate", names.collect()));
    }
    let binds = [bind(&account), bind(&id), whole(&run.part), whole(&count)];
    db.execute(ADVANCE, &binds).await?;
    Ok(receipt)
}

/// A new record takes the place of the oldest one that was completed, but not of the only one,
/// unless this part completes the new one.
async fn make_room(db: &mut Session, account: &str, parts: i64) -> Result<(), Stop> {
    let runs = db.query(RUNS, &[bind(&account)]).await?;
    if runs.len() <= MOST_RUNS {
        return Ok(());
    }
    let finished = runs
        .iter()
        .map(|row| Ok((column(row, "run_id")?, column(row, "is_finished")?)));
    let finished = finished.collect::<Result<Vec<(&str, bool)>, Failed>>()?;
    let finished = finished.into_iter().filter(|(_, is_finished)| *is_finished);
    let finished: Vec<&str> = finished.map(|(id, _)| id).collect();
    let oldest = finished
        .last()
        .filter(|_| finished.len() > 1 || parts == 1)
        .ok_or_else(|| conflict(json!({ "reason": "run-limit" })))?;
    db.execute(FORGET, &[bind(&account), bind(oldest)]).await?;
    Ok(())
}

/// What a seller asks for who begins to sell from the stock here.
struct Asked {
    run: String,
    has_stopped: bool,
    stopped_at: Option<String>,
}

impl Asked {
    async fn read(body: Body) -> Result<Self, Answer> {
        let refused = || refusal(StatusCode::BAD_REQUEST, "invalid-cutover", json!({}));
        let body = body.read().await.map_err(|unread| {
            // One that is too large is told as such.
            if unread.status == StatusCode::PAYLOAD_TOO_LARGE {
                unread
            } else {
                refused()
            }
        })?;
        let body = coerce::parse(&body).ok_or_else(refused)?;
        let words = |name: &str| body.get(name).and_then(Value::as_str).map(str::to_owned);
        Ok(Self {
            run: words("runId").ok_or_else(refused)?,
            has_stopped: body["oldWriterStopped"].as_bool().ok_or_else(refused)?,
            stopped_at: words("stoppedAt"),
        })
    }
}

/// `POST /switching-tools/activate`
pub async fn activate(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let account = call.signed_in()?.account_id.clone();
    let asked = match Asked::read(call.body).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(told_never(refused)),
    };
    made(db, async |db| {
        let baseline = begin(db, &account, asked).await?;
        Ok(json!({ "baseline": baseline }))
    })
    .await
}

/// `mapBaseline`
fn baseline(account: &str, row: &Row) -> Value {
    let drift = Some(&row["drift"]).filter(|drift| drift.is_array());
    json!({
        "accountId": account,
        "baselineId": row["baseline_id"],
        "runId": row["run_id"],
        "source": row["source"],
        "digest": row["digest"],
        "status": row["status"],
        "oldWriterStoppedAt": row["old_writer_stopped_at"],
        "shadowBatchId": row["shadow_batch_id"],
        "shadowVerifiedAt": row["shadow_verified_at"],
        "drift": drift,
    })
}

fn ms(at: &str) -> Result<i64, Failed> {
    match time::parse(at) {
        time::Parsed::Ms(ms) => Ok(ms),
        _ => Err(rows::unread()),
    }
}

/// The digest of every row of a record, as the JSON of a list of them has it.
async fn digest_of(db: &mut Session, of: &[Param<'_>]) -> Result<String, Failed> {
    let facts = Long::open(db, "switching_facts", FACTS, of).await?;
    let mut digest = Digested::default();
    let take = |digest: &mut Digested, row: Row| {
        digest.row(&row);
        Ok(())
    };
    facts.each(db, &mut digest, take, |_| 0).await?;
    facts.close(db).await?;
    Ok(digest.end())
}

#[derive(Default)]
struct Digested {
    digest: Sha256,
    has_rows: bool,
}

impl Digested {
    fn row(&mut self, row: &Row) {
        self.digest.update(if self.has_rows { "," } else { "[" });
        self.digest.update(written(row));
        self.has_rows = true;
    }

    fn end(mut self) -> String {
        self.digest.update(if self.has_rows { "]" } else { "[]" });
        hex(&self.digest.finalize())
    }
}

/// `activateCutoverBaseline`
async fn begin(db: &mut Session, account: &str, asked: Asked) -> Result<Value, Stop> {
    let refused = |reason: &str| not_begun(reason, &json!([]));
    let run = asked.run.as_str();
    if run.is_empty() {
        return Err(refused("run-required"));
    }
    if !asked.has_stopped {
        return Err(refused("old-writer-not-stopped"));
    }
    let lock = format!("inventory-switch-cutover/{account}");
    db.query(LOCK, &[bind(&lock)]).await?;
    let owner: Param<'_> = bind(&account);
    if let Some(existing) = all(db, BASELINE, std::slice::from_ref(&owner))
        .await?
        .first()
    {
        if existing["run_id"] == run {
            return Ok(baseline(account, existing));
        }
        if existing["status"] == "active" {
            return Err(refused("baseline-exists"));
        }
    }
    // Any other name is none of a run.
    let summary = match is_uuid(run) {
        true => told(db, account, Some(run), 0, 0).await?,
        false => None,
    };
    let summary = summary.filter(|told| told["run"] == run && told["status"] != "partial");
    let summary = summary.ok_or_else(|| refused("run-incomplete"))?;
    let latest = all(db, LATEST, std::slice::from_ref(&owner)).await?;
    let is_latest = |row: &Row| row["run_id"] == run && row["is_finished"] == true;
    if !latest.first().is_some_and(is_latest) {
        return Err(refused("run-stale"));
    }
    match text(&summary, "status")? {
        "no-baseline" => return Err(refused("no-baseline")),
        "review" => {
            let differences = &summary["comparison"]["differences"];
            return Err(not_begun("stock-differences", differences));
        }
        _ => {}
    }
    let dated = summary["asOf"].as_str().or(summary["importedAt"].as_str());
    let dated = ms(dated.ok_or_else(rows::unread)?)?;
    if ms(&now())? - dated > DAY {
        return Err(refused("run-stale"));
    }
    let digest = digest_of(db, &[owner.clone(), bind(&run)]).await?;
    let stopped_at = asked.stopped_at.unwrap_or_else(now);
    if !instant::is_iso(&stopped_at) {
        return Err(refused("old-writer-not-stopped"));
    }
    let source = text(&summary, "source")?;
    let binds = [
        owner.clone(),
        bind(&run),
        bind(&source),
        bind(&digest),
        bind(&stopped_at),
    ];
    db.execute(BEGIN, &binds).await?;
    let begun = all(db, BASELINE, std::slice::from_ref(&owner)).await?;
    Ok(baseline(account, begun.first().ok_or_else(rows::unread)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_part_is_kept_with_the_digest_of_each_row() {
        let row = "ledger-v1,shop-1,2026-10-01T00:00:00Z,1,1,2,order,o-1,1,CARD-1,Main,Magic,Raw,English,USD,1,,,,2026-09-30T00:00:00Z";
        let file = format!(
            "\u{feff}{}\r\n{row}\r\n{}\r\n",
            ledger::COLUMNS,
            row.replace("o-1", "o-2")
        );
        let part = Part::read(file.as_bytes()).unwrap();
        let facts: Vec<Value> = serde_json::from_str(&part.facts).unwrap();
        assert_eq!(facts.len(), 2);
        for (fact, record) in facts.iter().zip(&part.chunk.records) {
            assert_eq!(fact["facts"]["id"], record.id());
            assert_eq!(fact["digest"], digest(&written(record)));
        }
        assert_eq!(part.digest, digest(&written(&part.chunk)));
        let broken = Part::read(b"a,\xff\n1,2\n").map(|_| ()).unwrap_err();
        assert_eq!((broken.row, broken.reason), (1, "header"));
    }

    #[test]
    fn a_record_has_the_digest_of_the_list_of_its_rows() {
        let rows = [
            json!({ "kind": "stock", "facts": { "id": "1" } }),
            json!({}),
        ];
        for count in 0..=rows.len() {
            let rows = &rows[..count];
            let mut digested = Digested::default();
            for row in rows {
                digested.row(row.as_object().unwrap());
            }
            assert_eq!(digested.end(), digest(&written(&rows)));
        }
    }

    #[test]
    fn a_refusal_says_no_more_than_it_knows() {
        let Stop::Told(answer) = conflict(json!({ "reason": "run-limit" })) else {
            panic!("it is told");
        };
        assert_eq!(answer.status, StatusCode::CONFLICT);
        assert_eq!(
            answer.body.to_string(),
            r#"{"error":{"code":"ledger-conflict","reason":"run-limit"}}"#
        );
    }
}
