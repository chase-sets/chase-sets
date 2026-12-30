//! Does the steps its input names, a line each, for `native-owner-writes-parity.test.ts`, which has the
//! TypeScript do the same ones and compares what either answers and leaves behind.

use chase_sets_event_store::{Limits, Pool, Session, Type, column};
use chase_sets_owner_writes::{
    Closure, Consumer, Created, Creation, Epochs, Failure, Finished, OwnerWrite, Route, Status,
    Write, close, drive, identity, lock, open, predicate, transaction,
};
use serde_json::{Value, json};
use std::{collections::HashMap, error::Error, io, time::Duration};

const CONNECTIONS: usize = 4;

type Outcome = Result<Value, Failure>;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let mut pools = Pools(HashMap::new());
    for line in io::stdin().lines() {
        let step: Value = serde_json::from_str(&line?)?;
        let answer = match done(&step, &mut pools).await {
            Ok(answer) => answer,
            Err(failure) => json!({ "error": told(&failure) }),
        };
        println!("{answer}");
    }
    Ok(())
}

async fn done(step: &Value, pools: &mut Pools) -> Outcome {
    let owner = pools.at(&step["owner"]);
    let consumer = step["consumer"]
        .is_string()
        .then(|| pools.at(&step["consumer"]));
    let keys = texts(&step["keys"]);
    match text(&step["do"]) {
        "closures" => closures(step, &owner, pools).await,
        "drive" => {
            let epochs = epochs(&step["source"], &owner, pools)?;
            Ok(closed(&epochs.drive_closure(text(&step["key"])).await?))
        }
        "identify" => Ok(json!(identity(&owner, text(&step["store"])).await?)),
        "write" => write(step, &owner, consumer.as_ref(), &keys).await,
        "stock" => stock(step, &owner, consumer.as_ref(), &keys).await,
        "name" => {
            let parts: Vec<_> = keys.iter().map(String::as_str).collect();
            Ok(json!(predicate(text(&step["kind"]), &parts)))
        }
        "wait" => {
            let mut held = Vec::new();
            for _ in 0..CONNECTIONS {
                held.push(owner.session().await?);
            }
            transaction::finish(transaction::begin(&owner).await?, Ok(Value::Null)).await
        }
        other => panic!("no step {other}"),
    }
}

/// Closings in one transaction, which ends as asked.
async fn closures(step: &Value, owner: &Pool, pools: &mut Pools) -> Outcome {
    let mut parts = Vec::new();
    for part in step["parts"].as_array().unwrap() {
        parts.push((part, epochs(&part["source"], owner, pools)?));
    }
    let mut session = transaction::begin(owner).await?;
    let mut answers = Vec::new();
    let mut failure = None;
    for (part, epochs) in &parts {
        let key = text(&part["key"]);
        let answer = match text(&part["do"]) {
            "lock" => {
                lock(&mut session, key).await?;
                continue;
            }
            "begin" => epochs.begin_closure(&mut session, key).await,
            _ => epochs.install_closure(&mut session, key).await,
        };
        match answer {
            Ok(closure) => answers.push(closed(&closure)),
            Err(error) => {
                failure = Some(error);
                break;
            }
        }
    }
    if failure.is_none() && step["undo"] == true {
        failure = Some(UNDONE);
    }
    transaction::finish(session, failure.map_or(Ok(json!(answers)), Err)).await
}

const UNDONE: Failure = Failure::Conflict("undone");

async fn write(step: &Value, owner: &Pool, consumer: Option<&Pool>, keys: &[String]) -> Outcome {
    let mut writes = OwnerWrite::new(owner, consumer);
    let mut tries = 0;
    loop {
        tries += 1;
        let mut write = writes.begin().await?;
        let done = work(&mut write, step, keys).await;
        if let Finished::Done(()) = writes.finish(write, done).await? {
            return Ok(json!({ "tries": tries }));
        }
    }
}

async fn work(write: &mut Write, step: &Value, keys: &[String]) -> Result<(), Failure> {
    // Written first, to see that it is undone with a try that is not the last.
    note(&mut write.session, step).await?;
    write.enroll(keys).await?;
    if step["undo"] == true {
        return Err(UNDONE);
    }
    Ok(())
}

async fn note(session: &mut Session, step: &Value) -> Result<(), Failure> {
    let note = text(&step["note"]);
    let sql = "INSERT INTO notes (note) VALUES ($1)";
    session.execute(sql, &[(&note as _, Type::TEXT)]).await?;
    Ok(())
}

/// One try of a stock change, and the settling after one that met reservations.
async fn stock(step: &Value, owner: &Pool, consumer: Option<&Pool>, keys: &[String]) -> Outcome {
    let mut session = transaction::begin(owner).await?;
    session.batch("SAVEPOINT work").await?;
    note(&mut session, step).await?;
    let reserved = close(&mut session, keys).await?;
    if !reserved.is_empty() {
        session.batch("ROLLBACK TO SAVEPOINT work").await?;
        open(&mut session, &reserved).await?;
    }
    transaction::finish(session, Ok::<_, Failure>(())).await?;
    let mut settled = Vec::new();
    for key in &reserved {
        settled.push(drive(owner, consumer, key).await?);
    }
    Ok(json!({ "reserved": reserved, "settled": settled }))
}

/// Where a source's keys are created: in their journals, or in a table of things.
struct Things(Option<String>);

impl Creation for Things {
    async fn read(&self, session: &mut Session, key: &str) -> Result<Option<Created>, Failure> {
        let Some(incarnation) = &self.0 else {
            return Ok(None);
        };
        let sql = "SELECT epoch FROM things WHERE key = $1";
        let rows = session.query(sql, &[(&key as _, Type::TEXT)]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(Created {
            source_incarnation: incarnation.clone(),
            key_creation_epoch: column::<i64>(row, 0)? as u64,
        }))
    }
}

fn epochs(source: &Value, owner: &Pool, pools: &mut Pools) -> Result<Epochs<Things>, Failure> {
    let incarnation = text(&source["incarnation"]);
    let routes = source["routes"].as_array().unwrap().iter();
    let routes = routes.map(|route| Route {
        consumer: Consumer {
            store_id: text(&route["storeId"]).into(),
            incarnation: text(&route["incarnation"]).into(),
        },
        pool: pools.at(&route["url"]),
    });
    let things = Things((source["things"] == true).then(|| incarnation.to_owned()));
    Epochs::new(owner.clone(), incarnation, routes.collect(), things)
}

fn closed(closure: &Closure) -> Value {
    let status = match closure.status {
        Status::Open => "OPEN",
        Status::Pending => "PENDING",
        Status::Blocked => "BLOCKED",
    };
    json!({
        "key": closure.key,
        "epoch": closure.epoch,
        "topologyRevision": closure.topology_revision,
        "status": status,
        "pendingConsumers": closure.pending,
        "reason": closure.reason,
        "permanent": closure.is_permanent,
    })
}

/// What a database says is its own affair.
fn told(failure: &Failure) -> String {
    match failure {
        Failure::Db(_) => "the database".into(),
        _ => failure.to_string(),
    }
}

struct Pools(HashMap<String, Pool>);

impl Pools {
    fn at(&mut self, url: &Value) -> Pool {
        let limits = Limits {
            connections: CONNECTIONS,
            idle: Duration::from_secs(60),
            wait: Duration::from_secs(20),
            idle_transaction: None,
        };
        let url = text(url);
        let pool = self.0.entry(url.into());
        pool.or_insert_with(|| Pool::new(url, limits)).clone()
    }
}

fn text(value: &Value) -> &str {
    value.as_str().expect("a text")
}

fn texts(value: &Value) -> Vec<String> {
    let all = value.as_array().into_iter().flatten();
    all.map(|value| text(value).to_owned()).collect()
}
