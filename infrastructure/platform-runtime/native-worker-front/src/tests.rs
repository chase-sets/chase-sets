use super::*;
use crate::{
    heartbeat::{Identity, beat, every, keep},
    server::{Server, Told},
};
use chase_sets_projection_schedule::Cause;
use serde_json::json;
use std::{
    cell::{Cell, RefCell},
    future::pending,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Notify,
    time::{sleep, timeout},
};

const WHO: Identity<'_> = Identity {
    worker_id: "wrk_a",
    worker_kind: "platform",
};

#[derive(Default)]
struct Fake {
    unverified: RefCell<Option<Unverified>>,
    fails: Cell<bool>,
    /// Holds each read of the board until it is told to go on.
    held: Option<Notify>,
    beats: RefCell<Vec<Value>>,
}

impl Fake {
    fn level() -> Self {
        Self {
            unverified: RefCell::new(Some(Unverified::default())),
            ..Self::default()
        }
    }

    async fn asked(&self) -> Result<(), Failure> {
        if let Some(held) = &self.held {
            held.notified().await;
        }
        if self.fails.get() {
            return Err(Cause::Connect.into());
        }
        Ok(())
    }
}

impl Worker for Fake {
    fn unverified(&self) -> Option<Unverified> {
        self.unverified.borrow().clone()
    }

    fn status(&self) -> Map<String, Value> {
        let told = json!({ "workerKind": "platform", "loops": [{ "name": "wakes" }] });
        told.as_object().unwrap().clone()
    }

    fn heartbeat(&self) -> Map<String, Value> {
        let told = json!({ "beat": self.beats.borrow().len(), "consumedEventTypes": ["a"] });
        told.as_object().unwrap().clone()
    }
}

impl Board for Fake {
    async fn is_alive(&self) -> Result<(), Failure> {
        self.asked().await
    }

    async fn beat(&self, sql: &'static str, of: [&str; 3]) -> Result<(), Failure> {
        assert!(sql.starts_with("INSERT INTO platform_worker_heartbeats "));
        assert_eq!(of[..2], ["wrk_a", "platform"]);
        self.beats
            .borrow_mut()
            .push(serde_json::from_str(of[2]).unwrap());
        self.asked().await
    }

    async fn status(&self) -> Result<Map<String, Value>, Failure> {
        self.asked().await?;
        Ok(json!({ "workers": [] }).as_object().unwrap().clone())
    }

    async fn snapshots(&self) -> Result<Value, Failure> {
        self.asked().await?;
        Ok(json!([]))
    }
}

/// The status line's code, the type and the body of one answer.
async fn ask(port: u16, line: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = format!("{line} HTTP/1.1\r\nhost: worker\r\nconnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut told = String::new();
    stream.read_to_string(&mut told).await.unwrap();
    let (head, body) = told.split_once("\r\n\r\n").unwrap();
    let kind = head
        .lines()
        .find_map(|line| line.strip_prefix("content-type: "));
    let code = head[9..12].parse().unwrap();
    (code, kind.unwrap_or_default().to_owned(), body.to_owned())
}

/// Runs `client` beside a server that stops when it has ended, with `drain` as its work.
async fn with<T>(
    fake: &Fake,
    grace: Duration,
    stop: impl Future<Output = ()>,
    drain: impl Future<Output = ()>,
    client: impl AsyncFnOnce(u16) -> T,
) -> (T, Vec<Told>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let told = RefCell::new(Vec::new());
    let server = Server {
        worker: fake,
        board: fake,
        grace,
    };
    let run = server.run(listener, stop, drain, |one| told.borrow_mut().push(one));
    let ((), done) = tokio::join!(run, client(port));
    (done, told.into_inner())
}

const SECOND: Duration = Duration::from_secs(1);

#[tokio::test]
async fn each_route_answers_as_the_typescript_worker_does() {
    let fake = Fake::level();
    let done = Notify::new();
    let ((), _) = with(&fake, SECOND, done.notified(), async {}, async |port| {
        let ok = "{\"status\":\"ok\"}";
        for path in ["/health/live", "/health/ready"] {
            let told = ask(port, &format!("GET {path}")).await;
            assert_eq!(told, (200, "application/json".into(), ok.into()));
        }
        let (code, _, body) = ask(port, "HEAD /health/ready").await;
        assert_eq!((code, body.as_str()), (200, ""));

        let (code, _, body) = ask(port, "GET /internal/workers/status?a=b").await;
        let told: Value = serde_json::from_str(&body).unwrap();
        let whole = json!({ "status": "ok", "workerKind": "platform", "loops": [{ "name": "wakes" }], "workers": [] });
        assert_eq!((code, told), (200, whole));
        let (code, _, body) = ask(port, "GET /internal/workers/hot-lag-evidence").await;
        let told: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(code, 200);
        assert_eq!(told["schemaVersion"], "projection-hot-lag-evidence/v1");

        for line in ["GET /", "GET /health", "POST /health/live", "DELETE /internal/workers/status"] {
            let (code, kind, body) = ask(port, line).await;
            assert_eq!((code, body.as_str()), (404, "404 Not Found"), "{line}");
            assert_eq!(kind, "text/plain; charset=UTF-8");
        }

        fake.fails.set(true);
        for path in ["/health/ready", "/internal/workers/status", "/internal/workers/hot-lag-evidence"] {
            let (code, _, body) = ask(port, &format!("GET {path}")).await;
            assert_eq!((code, body.as_str()), (500, "Internal Server Error"), "{path}");
        }
        assert_eq!(ask(port, "GET /health/live").await.0, 200);
        done.notify_one();
    })
    .await;
}

#[tokio::test]
async fn a_worker_that_never_reached_a_database_is_not_ready() {
    let fake = Fake::default();
    let done = Notify::new();
    with(&fake, SECOND, done.notified(), async {}, async |port| {
        let message = async || {
            let (code, _, body) = ask(port, "GET /health/ready").await;
            let told: Value = serde_json::from_str(&body).unwrap();
            assert_eq!((code, &told["status"]), (503, &json!("degraded")));
            assert_eq!(told["checks"][0]["name"], "native-host.databases");
            told["checks"][0]["message"].as_str().unwrap().to_owned()
        };
        assert_eq!(
            message().await,
            "The native host's schedule has not started."
        );
        let of = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect();
        *fake.unverified.borrow_mut() = Some(Unverified {
            contexts: of(&["catalog", "pricing"]),
            misconfigured: Vec::new(),
        });
        assert_eq!(
            message().await,
            "The native host has not reached: catalog, pricing."
        );
        *fake.unverified.borrow_mut() = Some(Unverified {
            contexts: of(&["catalog", "pricing"]),
            misconfigured: of(&["pricing"]),
        });
        assert_eq!(
            message().await,
            "The native host refuses the database, role or credential of: pricing."
        );
        *fake.unverified.borrow_mut() = Some(Unverified::default());
        assert_eq!(ask(port, "GET /health/ready").await.0, 200);
        done.notify_one();
    })
    .await;
}

/// The kubelet takes a worker that stops from its service and must still find it alive, or it would
/// kill the work under way.
#[tokio::test]
async fn a_worker_that_stops_answers_until_its_work_has_ended() {
    let fake = Fake::level();
    let (stop, work) = (Notify::new(), Notify::new());
    let (port, told) = with(
        &fake,
        SECOND,
        stop.notified(),
        work.notified(),
        async |port| {
            stop.notify_one();
            sleep(Duration::from_millis(50)).await;
            let (code, _, body) = ask(port, "GET /health/ready").await;
            assert_eq!(code, 503);
            assert!(body.contains("process.draining"), "{body}");
            assert_eq!(ask(port, "GET /health/live").await.0, 200);
            assert_eq!(ask(port, "GET /internal/workers/status").await.0, 200);
            work.notify_one();
            port
        },
    )
    .await;
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    assert_eq!(told[0], Told::DrainStarted { requests: 0 });
    assert!(matches!(told[1..], [Told::Stopped { .. }]), "{told:?}");
}

#[tokio::test]
async fn an_open_request_gets_its_answer_or_is_cut_off_in_time() {
    for is_answered in [true, false] {
        let fake = Fake {
            held: Some(Notify::new()),
            ..Fake::level()
        };
        let stop = Notify::new();
        let grace = Duration::from_millis(300);
        let client = async |port| {
            let asked = async {
                let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                let request = b"GET /health/ready HTTP/1.1\r\nhost: worker\r\n\r\n";
                stream.write_all(request).await.unwrap();
                let mut told = Vec::new();
                let _ = stream.read_to_end(&mut told).await;
                String::from_utf8(told).unwrap()
            };
            let ends = async {
                sleep(Duration::from_millis(100)).await;
                stop.notify_one();
                sleep(Duration::from_millis(50)).await;
                if is_answered {
                    fake.held.as_ref().unwrap().notify_one();
                }
            };
            tokio::join!(asked, ends).0
        };
        let (answer, told) = with(&fake, grace, stop.notified(), async {}, client).await;
        assert_eq!(told[0], Told::DrainStarted { requests: 1 });
        if is_answered {
            assert!(answer.starts_with("HTTP/1.1 200 "), "{answer}");
            assert!(matches!(told[1..], [Told::Stopped { .. }]), "{told:?}");
        } else {
            assert_eq!(answer, "");
            assert_eq!(told[1], Told::TimedOut { requests: 1 });
        }
    }
}

/// A connection that a client keeps open without a request does not hold up the end.
#[tokio::test]
async fn an_idle_connection_is_closed_at_once() {
    let fake = Fake::level();
    let stop = Notify::new();
    let ((), told) = with(
        &fake,
        20 * SECOND,
        stop.notified(),
        async {},
        async |port| {
            let mut idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            idle.write_all(b"GET /health/live HTTP/1.1\r\nhost: worker\r\n\r\n")
                .await
                .unwrap();
            let mut first = [0; 12];
            idle.read_exact(&mut first).await.unwrap();
            stop.notify_one();
            let mut rest = Vec::new();
            timeout(5 * SECOND, idle.read_to_end(&mut rest))
                .await
                .expect("the server closes it")
                .unwrap();
        },
    )
    .await;
    assert!(matches!(told[1..], [Told::Stopped { .. }]), "{told:?}");
}

#[test]
fn three_heartbeats_are_due_within_a_lease() {
    let of = |seconds| every(Duration::from_secs(seconds)).as_millis();
    assert_eq!(
        [of(30), of(90), of(15), of(1)],
        [10_000, 30_000, 5_000, 5_000]
    );
}

#[tokio::test(start_paused = true)]
async fn the_heartbeat_goes_on_after_one_that_failed_and_ends_with_the_worker() {
    let fake = Fake::level();
    beat(&fake, WHO, &fake).await.unwrap();
    let failed = Cell::new(0);
    let stop = async {
        sleep(Duration::from_secs(15)).await;
        fake.fails.set(true);
        sleep(Duration::from_secs(10)).await;
        fake.fails.set(false);
        sleep(Duration::from_secs(10)).await;
    };
    let tell = |_| failed.set(failed.get() + 1);
    keep(&fake, WHO, &fake, 10 * SECOND, stop, tell).await;
    // Each tells the worker as it is then.
    let beats: Vec<_> = fake
        .beats
        .borrow()
        .iter()
        .map(|one| one["beat"].clone())
        .collect();
    assert_eq!(
        (beats, failed.get()),
        (vec![json!(0), json!(1), json!(2), json!(3)], 1)
    );
}

#[tokio::test(start_paused = true)]
async fn a_heartbeat_under_way_ends_before_the_worker_does() {
    let fake = Fake {
        held: Some(Notify::new()),
        ..Fake::level()
    };
    let ended = Cell::new(false);
    let run = async {
        keep(&fake, WHO, &fake, 10 * SECOND, sleep(11 * SECOND), |_| ()).await;
        ended.set(true);
    };
    let look = async {
        sleep(60 * SECOND).await;
        assert!(!ended.get());
        fake.held.as_ref().unwrap().notify_one();
    };
    tokio::join!(run, look);
    // A slow one is not followed by those that would have been due meanwhile.
    assert_eq!(fake.beats.borrow().len(), 1);
    let _ = timeout(SECOND, pending::<()>()).await;
}

fn on_one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The two runtimes answer the same questions while both are deployed.
#[test]
fn the_statements_are_those_of_the_typescript_worker() {
    let plane = on_one_line(include_str!("../../control-plane.ts"));
    let signals = on_one_line(include_str!("../../work-signal-store.ts"));
    for (sql, text) in [
        (postgres::RUNNERS, &plane),
        (postgres::LEASES, &plane),
        (postgres::SNAPSHOTS, &plane),
        (postgres::INTENTS, &signals),
        (postgres::BREAKDOWN, &signals),
    ] {
        assert!(text.contains(&on_one_line(sql)), "{sql}");
    }
}

#[test]
fn each_kind_of_long_job_is_counted_in_its_own_table() {
    let texts = [
        include_str!(
            "../../../../bounded-contexts/catalog/features/source-observations/api/runtime.ts"
        ),
        include_str!(
            "../../../../bounded-contexts/catalog/features/source-observations/api/runtime.ts"
        ),
        include_str!(
            "../../../../bounded-contexts/catalog/support/authoring-support/bulk-authoring-jobs.ts"
        ),
        include_str!(
            "../../../../bounded-contexts/inventory/features/import-batches/api/runtime.ts"
        ),
        include_str!(
            "../../../../bounded-contexts/pricing/features/recommendations/api/runtime.ts"
        ),
        include_str!(
            "../../../../bounded-contexts/settlement/features/payouts/api/payout-reconciliation-jobs.ts"
        ),
    ];
    let quoted = |text: &str| format!("\"{text}\"");
    for (workflow, text) in postgres::WORKFLOWS.iter().zip(texts) {
        let table = workflow.sql.rsplit(' ').next().unwrap();
        let at = text.find(&format!("workUnitsTable: {}", quoted(table)));
        let store = &text[at.expect(table)..];
        let store = &store[..store.find("workflowName: ").unwrap() + 80];
        assert!(store.contains(&quoted(workflow.name)), "{table}");
        assert!(workflow.name.starts_with(workflow.context), "{table}");
    }
}
