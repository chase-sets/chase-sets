use super::*;
use std::cell::Cell;
use tokio::sync::Notify;

#[test]
fn require_three_distinct_complete_identities() {
    let input = |s: &str| {
        if s == "DISCOVERY_CATEGORY_SOCKET" {
            return Some("/private/test.sock".into());
        }
        let (group, key) = s.strip_prefix("DISCOVERY_CATEGORY_")?.split_once('_')?;
        let name = group.to_ascii_lowercase();
        Some(match key {
            "URL" => format!("postgresql://{name}:fixture@localhost:5433/test"),
            "ROLE" | "SCHEMA" => name,
            "DATABASE" => "test".into(),
            _ => return None,
        })
    };
    assert!(config::Config::load(input).is_some());
    for key in ["URL", "ROLE", "DATABASE", "SCHEMA"] {
        let omitted = format!("DISCOVERY_CATEGORY_CONTROL_{key}");
        assert!(config::Config::load(|s| input(s).filter(|_| s != omitted)).is_none());
    }
    for (field, value) in [
        ("CONTROL_SCHEMA", "discovery"),
        ("CONTROL_DATABASE", "wrong"),
        ("CATALOG_ROLE", "wrong"),
        ("DISCOVERY_SCHEMA", "pg_catalog"),
        ("SOCKET", "relative.sock"),
        ("MARKER", ""),
    ] {
        assert!(
            config::Config::load(|s| if s == format!("DISCOVERY_CATEGORY_{field}") {
                Some(value.into())
            } else {
                input(s)
            })
            .is_none()
        );
    }
    assert!(config::Config::load(|s| input(&s.replace("CONTROL", "CATALOG"))).is_none());
}

async fn send(mut stream: UnixStream, frame: &str) -> String {
    stream.write_all(frame.as_bytes()).await.unwrap();
    stream.shutdown().await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    response
}

#[tokio::test]
async fn probes_and_refusals_never_dispatch() {
    for (frame, expected) in [
        ("live\n", "live\n"),
        ("ready\n", "ready\n"),
        ("", "refused\n"),
        ("search.run\n", "refused\n"),
        ("category.run", "refused\n"),
        ("category.run\nX", "refused\n"),
        ("category.run\0", "refused\n"),
    ] {
        let (a, b) = UnixStream::pair().unwrap();
        let (response, dispatch) = tokio::join!(send(a, frame), request(b));
        assert_eq!(response, expected);
        assert!(dispatch.is_none());
    }
}

#[tokio::test]
async fn overlapping_requests_share_one_pass_until_completion() {
    let starts = Cell::new(0);
    let run = || {
        starts.set(starts.get() + 1);
        std::future::ready(Ok(None))
    };
    let mut flight = None;
    coalesce(&mut flight, &run);
    coalesce(&mut flight, &run);
    assert_eq!(starts.get(), 1);
    assert_eq!(reply(flight.take().unwrap().await), "contended\n");
    coalesce(&mut flight, &run);
    assert_eq!(starts.get(), 2);
    assert_eq!(reply(Err(Error::Drain)), "failed\n");
}

#[tokio::test]
async fn uncertain_drain_retires_the_owner_instead_of_readmitting_it() {
    let path = std::env::temp_dir().join(format!("category-drain-{}.sock", std::process::id()));
    let listener = UnixListener::bind(&path).unwrap();
    let server = serve(
        listener,
        || async { Err(Error::Drain) },
        std::future::pending(),
    );
    let client = async { send(UnixStream::connect(&path).await.unwrap(), "category.run\n").await };
    let result = timeout(Duration::from_secs(5), async {
        tokio::join!(server, client)
    })
    .await;
    std::fs::remove_file(path).unwrap();
    let (done, response) = result.unwrap();
    assert_eq!(response, "failed\n");
    assert_eq!(done, Err(()));
}

#[tokio::test]
async fn stop_drains_and_delivers_the_acquired_receipt() {
    let path = std::env::temp_dir().join(format!("category-test-{}.sock", std::process::id()));
    let listener = UnixListener::bind(&path).unwrap();
    let started = Notify::new();
    let release = Notify::new();
    let stop = Notify::new();
    let stopping = Notify::new();
    let server = serve(
        listener,
        || async {
            started.notify_one();
            release.notified().await;
            Ok(Some(Applied {
                owner_id: "native-category-test".into(),
                fencing_token: i64::MAX,
                checkpoint: 42,
                processed: 1,
            }))
        },
        async {
            stop.notified().await;
            stopping.notify_one();
        },
    );
    let client = async { send(UnixStream::connect(&path).await.unwrap(), "category.run\n").await };
    let terminate = async {
        started.notified().await;
        assert_eq!(
            send(UnixStream::connect(&path).await.unwrap(), "live\n").await,
            "live\n"
        );
        stop.notify_one();
        stopping.notified().await;
        release.notify_one();
    };
    let result = timeout(Duration::from_secs(5), async {
        tokio::join!(server, client, terminate)
    })
    .await;
    std::fs::remove_file(path).unwrap();
    let (done, response, ()) = result.unwrap();
    assert_eq!(done, Ok(()));
    assert_eq!(
        response,
        "applied native-category-test 9223372036854775807 42 1\n"
    );
}
