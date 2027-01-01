//! Every platform here is a stand-in on this machine.

use super::{super::validity::tests::profile, *};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::Semaphore,
};

/// A table of one process, which can be out of reach.
#[derive(Default)]
struct Table {
    rows: Mutex<HashMap<String, Value>>,
    is_down: AtomicBool,
}

impl Store for Arc<Table> {
    async fn kept(&self, address: &str) -> Result<Option<Value>, Failed> {
        if self.is_down.load(SeqCst) {
            return Err(rows::unread());
        }
        Ok(lock(&self.rows).get(address).cloned())
    }

    async fn keep(&self, address: &str, profile: &Value) -> Result<(), Failed> {
        lock(&self.rows).insert(address.to_owned(), profile.clone());
        Ok(())
    }
}

/// A platform that gives every caller the same answer, once `open` lets it.
struct Platform {
    origin: String,
    asked: Arc<AtomicUsize>,
    open: Arc<Semaphore>,
}

impl Platform {
    async fn answering(answer: String) -> Self {
        Self::opened(answer, Semaphore::MAX_PERMITS).await
    }

    async fn opened(answer: String, places: usize) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let asked = Arc::new(AtomicUsize::new(0));
        let open = Arc::new(Semaphore::new(places));
        let platform = Self {
            origin,
            asked: asked.clone(),
            open: open.clone(),
        };
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                asked.fetch_add(1, SeqCst);
                let (answer, open) = (answer.clone(), open.clone());
                tokio::spawn(async move {
                    let mut request = [0; 4096];
                    let length = socket.read(&mut request).await.unwrap();
                    let request = String::from_utf8_lossy(&request[..length]).to_lowercase();
                    assert!(request.contains("accept: application/json\r\n"));
                    open.acquire().await.unwrap().forget();
                    // A caller that has read enough is gone.
                    let _ = socket.write_all(answer.as_bytes()).await;
                });
            }
        });
        platform
    }

    fn asked(&self) -> usize {
        self.asked.load(SeqCst)
    }
}

fn http(status: &str, body: &str) -> String {
    let length = body.len();
    format!("HTTP/1.1 {status}\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n{body}")
}

fn whole() -> Value {
    profile("dev.ucp.shopping.order", "2026-08-25")
}

fn here(table: &Arc<Table>) -> Profiles<Arc<Table>> {
    Profiles::new(table.clone(), Sender::to_loopback(None), FOR_ONE)
}

#[tokio::test]
async fn a_profile_is_read_once_and_then_kept() {
    let platform = Platform::answering(http("200 OK", &whole().to_string())).await;
    let table = Arc::default();
    let profiles = here(&table);
    let address = format!("{}/profile", platform.origin);
    for _ in 0..3 {
        assert_eq!(*profiles.resolve(&address, "a").await.unwrap(), whole());
    }
    assert_eq!(platform.asked(), 1);
    // One that is kept but is no profile is read again.
    lock(&table.rows).insert(address.clone(), Value::Null);
    assert_eq!(*profiles.resolve(&address, "a").await.unwrap(), whole());
    assert_eq!(platform.asked(), 2);
}

/// The rule for addresses is the sender's, whose own tests have every form, every network and the hosts
/// whose names stand for one of them.
#[tokio::test]
async fn only_public_https_addresses_are_asked() {
    let platform = Platform::answering(http("200 OK", &whole().to_string())).await;
    let port = platform.origin.rsplit(':').next().unwrap();
    let table = Arc::default();
    let profiles = Profiles::new(Arc::clone(&table), Sender::new(), FOR_ONE);
    for address in [
        "not an address".to_owned(),
        format!("{}/", platform.origin),
        format!("https://127.0.0.1:{port}/"),
        format!("https://localhost:{port}/"),
        format!("https://agent.localhost:{port}/"),
        format!("https://[::1]:{port}/"),
        format!("https://[::ffff:7f00:1]:{port}/"),
        "https://10.0.0.1/".into(),
        "https://169.254.169.254/latest/meta-data/".into(),
        "https://user:word@agent.example/".into(),
        "https://agent.example/#part".into(),
        "http://agent.example/".into(),
    ] {
        // Not even what is kept for it is told.
        lock(&table.rows).insert(address.clone(), whole());
        let told = profiles.resolve(&address, "a").await;
        assert_eq!(told, Err(Unresolved::Address), "{address}");
    }
    assert_eq!(platform.asked(), 0);
}

#[tokio::test]
async fn an_answer_that_is_no_profile_is_told_apart_from_none() {
    let elsewhere = Platform::answering(http("200 OK", &whole().to_string())).await;
    let moved = format!(
        "HTTP/1.1 302 Found\r\nlocation: {}/\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
        elsewhere.origin
    );
    let mut long = whole();
    long["padding"] = "a".repeat(LONGEST).into();
    for (answer, why) in [
        (moved, Unresolved::Unreachable),
        (http("404 Not Found", "{}"), Unresolved::Unreachable),
        (
            http("500 Internal Server Error", &whole().to_string()),
            Unresolved::Unreachable,
        ),
        // It ends before all of it is there.
        (
            "HTTP/1.1 200 OK\r\ncontent-length: 9\r\n\r\n{".into(),
            Unresolved::Unreachable,
        ),
        (http("200 OK", "{"), Unresolved::Malformed),
        (http("200 OK", "{}"), Unresolved::Malformed),
        (
            "HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n".into(),
            Unresolved::Malformed,
        ),
        (http("200 OK", &long.to_string()), Unresolved::Malformed),
    ] {
        let platform = Platform::answering(answer).await;
        let table = Arc::default();
        let told = here(&table).resolve(&platform.origin, "a").await;
        assert_eq!((told, platform.asked()), (Err(why), 1));
        assert!(lock(&table.rows).is_empty());
    }
    assert_eq!(elsewhere.asked(), 0);
    let nobody = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}/", nobody.local_addr().unwrap());
    drop(nobody);
    let told = here(&Arc::default()).resolve(&address, "a").await;
    assert_eq!(told, Err(Unresolved::Unreachable));
}

#[tokio::test]
async fn a_platform_that_never_answers_is_left_after_five_seconds() {
    let platform = Platform::opened(String::new(), 0).await;
    let begun = Instant::now();
    let told = here(&Arc::default()).resolve(&platform.origin, "a").await;
    assert_eq!(told, Err(Unresolved::Unreachable));
    let took = begun.elapsed();
    assert!(took >= LIMIT && took < LIMIT * 2);
}

#[tokio::test]
async fn nobody_is_asked_while_the_table_is_out_of_reach() {
    let platform = Platform::answering(http("200 OK", &whole().to_string())).await;
    let table: Arc<Table> = Arc::default();
    table.is_down.store(true, SeqCst);
    let told = here(&table).resolve(&platform.origin, "a").await;
    assert_eq!((told, platform.asked()), (Err(Unresolved::Unreachable), 0));
}

#[tokio::test]
async fn callers_share_one_request_and_four_go_out_at_once() {
    let platform = Platform::opened(http("200 OK", &whole().to_string()), 0).await;
    let profiles = Arc::new(here(&Arc::default()));
    let ask = |path: usize| {
        let address = format!("{}/{path}", platform.origin);
        let profiles = profiles.clone();
        tokio::spawn(async move { profiles.resolve(&address, "a").await })
    };
    let first: Vec<_> = (0..AT_ONCE)
        .flat_map(|path| [ask(path), ask(path)])
        .collect();
    while platform.asked() < AT_ONCE {
        tokio::task::yield_now().await;
    }
    let one_more = ask(AT_ONCE).await.unwrap();
    assert_eq!(one_more, Err(Unresolved::Unreachable));
    // Whoever asked first leaves, and the other still gets it.
    first[0].abort();
    platform.open.add_permits(AT_ONCE + 1);
    for asking in first.into_iter().skip(1) {
        assert_eq!(*asking.await.unwrap().unwrap(), whole());
    }
    assert_eq!(platform.asked(), AT_ONCE);
    while !lock(&profiles.0.under_way).is_empty() {
        tokio::task::yield_now().await;
    }
    assert_eq!(*ask(AT_ONCE).await.unwrap().unwrap(), whole());
}

#[tokio::test]
async fn sixty_go_out_in_a_minute() {
    let platform = Platform::answering(http("404 Not Found", "")).await;
    let profiles = here(&Arc::default());
    let ask = async |caller: usize| {
        let caller = caller.to_string();
        let told = profiles.resolve(&platform.origin, &caller).await;
        assert_eq!(told, Err(Unresolved::Unreachable));
        while !lock(&profiles.0.under_way).is_empty() {
            tokio::task::yield_now().await;
        }
    };
    for caller in 0..=A_MINUTE {
        ask(caller).await;
    }
    assert_eq!(platform.asked(), A_MINUTE);
    // A minute later there is room for the next.
    let past = Instant::now().checked_sub(Duration::from_secs(60));
    lock(&profiles.0.begun)[0] = past.unwrap();
    ask(0).await;
    assert_eq!(platform.asked(), A_MINUTE + 1);
}

#[tokio::test]
async fn ten_go_out_in_a_minute_for_one_caller() {
    let platform = Platform::answering(http("200 OK", &whole().to_string())).await;
    let table = Arc::default();
    let profiles = here(&table);
    let ask = async |path: u32, caller| {
        let address = format!("{}/{path}", platform.origin);
        let told = profiles.resolve(&address, caller).await;
        while !lock(&profiles.0.under_way).is_empty() {
            tokio::task::yield_now().await;
        }
        told.map(drop)
    };
    // One that is kept counts for nobody.
    for _ in 0..FOR_ONE.max * 2 {
        assert_eq!(ask(0, "a").await, Ok(()));
    }
    for path in 1..FOR_ONE.max {
        assert_eq!(ask(path, "a").await, Ok(()));
    }
    let refused = ask(FOR_ONE.max, "a").await.unwrap_err();
    assert!(
        matches!(refused, Unresolved::TooMany(1..=60)),
        "{refused:?}"
    );
    assert_eq!(platform.asked(), FOR_ONE.max as usize);
    assert_eq!(ask(1, "a").await, Ok(()));
    assert_eq!(ask(FOR_ONE.max, "b").await, Ok(()));
    assert_eq!(ask(FOR_ONE.max, "a").await, Ok(()));
}
