//! Marked loopback fixture only. Shows the worker's front over databases that the opt-in spec made, and
//! prints its port, what it told of its end and how many heartbeats failed. No address, name of a
//! database or reason of a failure is printed.
use chase_sets_projection_schedule::postgres::Address;
use chase_sets_worker_front::{
    Unverified, Worker,
    heartbeat::{Identity, beat, keep},
    postgres::Postgres,
    server::{Server, Told},
};
use serde_json::{Map, Value, json};
use std::{
    cell::{Cell, RefCell},
    io::Write,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader, Lines, Stdin},
    net::TcpListener,
    sync::Notify,
};

const DATABASE: &str = "worker_front_parity";

/// Says of itself what the spec gave it.
struct Given {
    unverified: RefCell<Option<Unverified>>,
    status: Map<String, Value>,
    heartbeat: Map<String, Value>,
}

impl Worker for Given {
    fn unverified(&self) -> Option<Unverified> {
        self.unverified.borrow().clone()
    }

    fn status(&self) -> Map<String, Value> {
        self.status.clone()
    }

    fn heartbeat(&self) -> Map<String, Value> {
        self.heartbeat.clone()
    }
}

fn say(told: &Value) {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{told}").expect("stdout is open");
    out.flush().expect("stdout is open");
}

fn text<'a>(given: &'a Value, name: &str) -> &'a str {
    given[name].as_str().expect("a text")
}

fn members(given: &Value) -> Map<String, Value> {
    given.as_object().expect("an object").clone()
}

fn address<'a>(url: &'a str, role: &'a str) -> Address<'a> {
    let schema = role;
    Address {
        url,
        database: DATABASE,
        role,
        schema,
    }
}

/// `reached`, then `stop`, then `drained`, each on a line of its own.
async fn follow(mut lines: Lines<BufReader<Stdin>>, worker: &Given, stop: &Notify, end: &Notify) {
    while let Ok(Some(line)) = lines.next_line().await {
        match line.as_str() {
            "reached" => *worker.unverified.borrow_mut() = Some(Unverified::default()),
            "stop" => stop.notify_waiters(),
            "drained" => end.notify_one(),
            _ => panic!("an unknown step"),
        }
        say(&json!({ "did": line }));
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let given = lines.next_line().await.expect("stdin is open");
    let given: Value = serde_json::from_str(&given.expect("one line")).expect("JSON");
    let worker = Given {
        unverified: RefCell::new(None),
        status: members(&given["status"]),
        heartbeat: members(&given["heartbeat"]),
    };
    let work = address(text(&given, "work"), "front_work");
    let contexts = ["catalog", "inventory", "pricing", "settlement"].map(|name| (name, work));
    let board = Postgres::new(address(text(&given, "control"), "front_control"), &contexts);
    let who = Identity {
        worker_id: text(&given, "workerId"),
        worker_kind: text(&given, "workerKind"),
    };
    beat(&board, who, &worker)
        .await
        .expect("the first heartbeat");

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let port = listener.local_addr().expect("its address").port();
    say(&json!({ "port": port }));
    let (stop, end, failed) = (Notify::new(), Notify::new(), Cell::new(0));
    let server = Server {
        worker: &worker,
        board: &board,
        grace: Duration::from_secs(5),
    };
    let tell = |told: Told| {
        say(&match told {
            Told::DrainStarted { requests } => json!({ "drains": requests }),
            Told::TimedOut { requests } => json!({ "timedOut": requests }),
            Told::Stopped { .. } => json!({ "stopped": failed.get() }),
        });
    };
    let every = Duration::from_millis(500);
    let count = |_| failed.set(failed.get() + 1);
    let shown = async {
        tokio::join!(
            server.run(listener, stop.notified(), end.notified(), tell),
            keep(&board, who, &worker, every, stop.notified(), count),
        );
    };
    tokio::select! {
        () = shown => {}
        // Whoever closes stdin before that wants no answer.
        () = follow(lines, &worker, &stop, &end) => {}
    }
    // A read of stdin may still wait, and the runtime would wait for it.
    std::process::exit(0);
}
