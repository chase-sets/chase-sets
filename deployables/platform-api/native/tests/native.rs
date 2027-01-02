//! What a request to an owned route passes, over real loopback sockets. No database answers here, so
//! a request that needed one would fail.

mod wire;

use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Asked, Call, Context, Failed, File, Mount, Refusals,
    Relayed, Rule, Waits, coerce, launch,
};
use chase_sets_event_store::{Stored, room};
use chase_sets_platform_api::{CONTEXTS, app, caller::caller, config::Config};
use corten::http::{Bytes, HeaderMap, HeaderValue, Method, StatusCode, header};
use serde_json::{Value, json};
use std::{
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Notify,
    time::timeout,
};
use wire::{PATIENCE, exchange, nobody, parts};

const fn rule(method: Method, path: &'static str, access: Access) -> Rule {
    Rule {
        method,
        path,
        access,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::None,
    }
}

static LISTS: Context = Context {
    mount: &Mount {
        name: "lists",
        rules: &[
            rule(Method::POST, "/api/lists", Access::Open),
            rule(Method::GET, "/api/lists", Access::Permission("lists.view")),
            rule(Method::GET, "/api/lists/{listId}", Access::Open),
            rule(Method::POST, "/api/lists/broken", Access::Open),
            rule(Method::POST, "/api/lists/slow", Access::Open),
            rule(Method::GET, "/api/lists/handed-back", Access::Open),
            rule(Method::GET, "/api/lists/{listId}/left", Access::Open),
            rule(Method::POST, "/api/lists/{listId}/left", Access::Open),
            rule(Method::GET, "/api/lists/{listId}/file", Access::Open),
            rule(Method::POST, "/api/lists/{listId}/told", Access::Open),
            rule(Method::GET, "/api/lists/{listId}/large", Access::Open),
            rule(Method::POST, "/api/lists/{listId}/large", Access::Open),
            rule(Method::POST, "/api/lists/{listId}/files", Access::Open),
        ],
        relayed: &[
            Relayed {
                method: Method::POST,
                path: "/api/lists/{listId}/files",
                asked: Some(Asked::Larger(room::Most::fixed(FILES))),
            },
            Relayed {
                method: Method::GET,
                path: "/api/lists/forecast",
                asked: None,
            },
            Relayed {
                method: Method::GET,
                path: "/api/lists/{listId}",
                asked: Some(Asked::Header("x-after")),
            },
        ],
        projections: &[],
    },
    reads: &[],
    settings: &[],
    answers: |_| Arc::new(Lists),
};

/// All the room there is for files.
const FILES: usize = 64 * 1024 * 1024;

static STARTED: Notify = Notify::const_new();
static GO: Notify = Notify::const_new();
static ENDED: Notify = Notify::const_new();

struct Lists;

/// How many chunks of an endless file were made.
static MADE: AtomicUsize = AtomicUsize::new(0);
const CHUNK: usize = 64 * 1024;

/// A file of three chunks, one of which is empty, one that fails in the middle, or one without end.
async fn chunk((id, at): (String, usize)) -> Result<(Bytes, Option<(String, usize)>), Failed> {
    let next = Some((id.clone(), at + 1));
    match (id.as_str(), at) {
        ("broken", 1) => {
            // As a database does. What fails at once takes along what was not sent yet.
            tokio::time::sleep(Duration::from_millis(50)).await;
            Err(Failed("the second part could not be read".into()))
        }
        ("endless", _) => {
            MADE.fetch_add(1, Ordering::Relaxed);
            Ok((vec![b'x'; CHUNK].into(), next))
        }
        (_, 1) => Ok((Bytes::new(), next)),
        (_, 2) => Ok(("last".into(), None)),
        _ => Ok(("first,".into(), next)),
    }
}

impl Answers for Lists {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            let stored = [Stored {
                id: "evt_1".into(),
                version: 1,
                position: 7,
                kind: "lists.list.created".into(),
                payload: json!({}),
                metadata: json!({}),
                performed_by_user_id: "usr_1".into(),
                for_account_id: "acc_1".into(),
            }];
            match (rule.method.as_str(), rule.path) {
                ("POST", "/api/lists") => {
                    let title = call.query.get("title").map(str::to_owned);
                    let given = match call.body.read().await {
                        Ok(bytes) => coerce::parse(&bytes).unwrap_or(Value::Null),
                        Err(refused) => return Ok(refused),
                    };
                    call.commits.record("lists", &stored);
                    let body = json!({ "title": title, "given": given });
                    Ok(Answer::new(StatusCode::CREATED, body))
                }
                ("GET", "/api/lists/{listId}") => {
                    let id = call.params.get("listId");
                    assert_ne!(id, "panic", "asked to");
                    let mut answer = Answer::ok(json!({ "listId": id }));
                    if id == "for-anyone" {
                        let kept = HeaderValue::from_static("public, max-age=60");
                        answer.headers.push((header::CACHE_CONTROL, kept));
                    }
                    if id == "changed-before" {
                        return Ok(answer.telling("lists", &stored));
                    }
                    Ok(answer)
                }
                ("POST", "/api/lists/broken") => {
                    call.commits.record("lists", &stored);
                    Err(Failed("relation lists_of_acc_1 does not exist".into()))
                }
                ("POST", "/api/lists/slow") => {
                    STARTED.notify_one();
                    GO.notified().await;
                    ENDED.notify_one();
                    Ok(Answer::ok(Value::Null))
                }
                (_, "/api/lists/{listId}/file") => {
                    let id = call.params.get("listId").to_owned();
                    let name = format!("list-{id}.csv");
                    if id == "whole" {
                        return Ok(Answer::file(File::whole("text/csv", name, "a,b")));
                    }
                    let file = File::in_chunks("text/csv", name, (id, 0), chunk).await?;
                    Ok(Answer::file(file))
                }
                (_, "/api/lists/{listId}/told") => Ok(match call.params.get("listId") {
                    "nothing" => Answer::no_content(),
                    _ => Answer::text(StatusCode::BAD_REQUEST, "Not a list."),
                }),
                (method, "/api/lists/{listId}/left") => {
                    let id = call.params.get("listId").to_owned();
                    if method == "POST" && id != "unread" {
                        room::changes_only_databases();
                        call.body.read().await.unwrap();
                    }
                    if id == "stored" {
                        call.commits.record("lists", &stored);
                    }
                    Ok(Answer::relayed())
                }
                (method, "/api/lists/{listId}/large") => {
                    if call.params.get("listId") == "only-stored" {
                        room::changes_only_databases();
                    }
                    // One of them needs nothing of the body.
                    if method == "POST"
                        && call.headers.get("x-body") != Some(&HeaderValue::from_static("unread"))
                        && let Err(refused) = call.body.read().await
                    {
                        return Ok(refused);
                    }
                    room::makes(100 * 1024 * 1024).await?;
                    unreachable!("nothing has so much room")
                }
                ("POST", "/api/lists/{listId}/files") => {
                    room::changes_only_databases();
                    STARTED.notify_one();
                    Ok(match call.body.read_files(FILES).await {
                        Ok(Some(files)) => Answer::ok(json!({
                            "listId": call.params.get("listId"),
                            "title": call.query.get("title"),
                            "bytes": files.len(),
                            "sum": files.iter().map(|byte| u64::from(*byte)).sum::<u64>(),
                        })),
                        Ok(None) => Answer::relayed(),
                        Err(refused) => refused,
                    })
                }
                _ => panic!("no caller gets here"),
            }
        })
    }

    fn is_slow(&self, rule: &Rule) -> bool {
        rule.path.ends_with("/files")
    }
}

/// A host that owns these of the known contexts' routes, and has no database.
fn owning(upstream: SocketAddr, known: &[&'static Context], enabled: &str, except: &str) -> Config {
    let var = |name: &str| match name {
        "PLATFORM_API_UPSTREAM" => Some(format!("http://{upstream}")),
        "PLATFORM_API_NATIVE_CONTEXTS" => Some(enabled.to_owned()),
        "PLATFORM_API_NATIVE_EXCEPT" => Some(except.to_owned()),
        "HOSTS" => Some("localhost".into()),
        "DATABASE_URL" => Some("postgresql://nobody@localhost:1/none".into()),
        "PLATFORM_CONTROL_DATABASE_URL" => Some("postgresql://nobody@localhost:1/control".into()),
        "DATABASE_POOL_CONNECTION_TIMEOUT_MS" => Some("200".into()),
        "MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL" => Some("https://photos.example.test".into()),
        "MARKETPLACE_LISTING_PHOTO_STORAGE_KIND" => Some("s3".into()),
        "MARKETPLACE_LISTING_PHOTO_S3_BUCKET"
        | "MARKETPLACE_LISTING_PHOTO_S3_REGION"
        | "MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID"
        | "MARKETPLACE_LISTING_PHOTO_S3_SECRET_ACCESS_KEY" => Some("fixture".into()),
        // Any place that is there will do, since nothing is drawn here.
        "NATIVE_LISTING_PICTURE_MAKER" | "NATIVE_LISTING_PICTURE_LIBRARY" => {
            Some(std::env::temp_dir().to_str().unwrap().to_owned())
        }
        "NATIVE_SCRYDEX_CREDENTIALS" => Some("missing".into()),
        "STRIPE_PUBLISHABLE_KEY" => Some("pk_test_fixture".into()),
        "NATIVE_STRIPE_SECRET_KEY" => Some("sk_test_fixture".into()),
        "STRIPE_CONNECT_WEBHOOK_SECRET" => Some("whsec_fixture".into()),
        "STRIPE_WEBHOOK_SECRET" => Some("whsec_fixture".into()),
        "PLATFORM_INTERNAL_AUTH_SECRET" => Some("something".into()),
        // The connector's drill signs in in staging alone.
        "DEPLOYMENT_ENVIRONMENT" => Some("staging".into()),
        chase_sets_auth_api::persona::VERIFIER => Some("0".repeat(64)),
        "VOYAGE_API_KEY" => Some("fixture-voyage-key".into()),
        "CHASE_SETS_TRUST_FORWARDED_HEADERS" => Some("true".into()),
        "CHASE_SETS_CHECKOUT_CLOSED" => Some("false".into()),
        _ => None,
    };
    Config::from(var, known).unwrap()
}

async fn host() -> SocketAddr {
    host_before(nobody()).await
}

async fn host_before(upstream: SocketAddr) -> SocketAddr {
    let except = "GET /api/lists/handed-back";
    let config = owning(upstream, &[&LISTS], "lists", except);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(corten::serve_wrapped(vec![listener], caller, app(config)));
    address
}

fn request(line: &str, headers: &[&str], body: &str) -> String {
    let headers: String = headers
        .iter()
        .map(|header| format!("{header}\r\n"))
        .collect();
    let length = body.len();
    format!(
        "{line} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n{headers}content-length: {length}\r\n\r\n{body}"
    )
}

/// The status, the headers whose names begin with one of these, and the body.
async fn ask(host: SocketAddr, request: String, named: &[&str]) -> (u16, Vec<String>, String) {
    let answer = exchange(host, &request).await;
    let (head, body) = parts(&answer);
    let status = head[0].split(' ').nth(1).unwrap().parse().unwrap();
    let wanted = |line: &String| named.iter().any(|name| line.starts_with(name));
    (
        status,
        head.into_iter().filter(wanted).collect(),
        body.to_owned(),
    )
}

/// What Kubernetes asks by a pod's address is answered by this process, and the same by the names of the API.
#[tokio::test]
async fn a_host_that_answers_for_the_whole_api_tells_of_its_own_health() {
    let config = owning(nobody(), CONTEXTS, "platform-health", "");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap();
    tokio::spawn(corten::serve_wrapped(vec![listener], caller, app(config)));
    let get = |path: &str| request(&format!("GET {path}"), &[], "");
    // Its databases are out of reach.
    for (path, status) in [
        ("/health/live", 200),
        ("/health/ready", 503),
        ("/native-host/live", 200),
        ("/native-host/ready", 503),
    ] {
        let by_address = get(path).replace("host: localhost", &format!("host: {host}"));
        for asked in [get(path), by_address] {
            let (told, _, _) = ask(host, asked, &[]).await;
            assert_eq!(told, status, "{path}");
        }
    }
    let (status, _, ready) = ask(host, get("/api/health/ready"), &[]).await;
    let ready: Value = serde_json::from_str(&ready).unwrap();
    let names = ready["checks"].as_array().unwrap().iter();
    let names: Vec<_> = names.map(|check| &check["name"]).collect();
    assert_eq!(status, 503);
    assert_eq!(names, ["control.database", "context.databases"]);
    for path in ["/health", "/api/health"] {
        let (status, _, health) = ask(host, get(path), &[]).await;
        let health: Value = serde_json::from_str(&health).unwrap();
        assert_eq!(
            (status, &health["status"]),
            (200, &json!("degraded")),
            "{path}"
        );
    }
}

/// Every context this build knows, enabled alone and together: each finds the databases its handlers ask for,
/// no route is answered by another's rule, and those outside `/api` have an address here.
#[tokio::test]
async fn every_known_context_can_be_enabled_and_its_routes_are_its_own() {
    let names: Vec<_> = CONTEXTS.iter().map(|context| context.mount.name).collect();
    assert_eq!(
        names,
        [
            "agent-authorizations",
            "agent-commerce",
            "agent-documents",
            "agent-tools",
            "auth",
            "authenticity",
            "catalog",
            "catalog-promotions",
            "catalog-providers",
            "channel-connector",
            "channels",
            "checkout",
            "collections",
            "commercial-terms",
            "customer-feedback",
            "discovery",
            "ebay-account-deletion",
            "ebay-sellers",
            "fulfillment",
            "identity",
            "inventory",
            "local-files",
            "marketplace",
            "notifications",
            "notification-webhooks",
            "operator-session",
            "ordering",
            "payments",
            "platform-control",
            "platform-health",
            "platform-operations",
            "policy-console",
            "pricing",
            "public-presence",
            "realtime",
            "seller-desk",
            "settlement"
        ]
    );
    let upstream = nobody();
    for name in &names {
        // Ends here when a handler asks for a database that only another context says it reads.
        drop(app(owning(upstream, CONTEXTS, name, "")));
    }
    let config = owning(upstream, CONTEXTS, &names.join(","), "");
    let mut elsewhere = Vec::new();
    for context in CONTEXTS {
        // Those without which a route of this context is relayed.
        let needed = context.mount.relayed.iter().filter_map(|one| {
            let Some(Asked::NoHeader(name)) = one.asked else {
                return None;
            };
            Some((name.parse().unwrap(), HeaderValue::from_static("1")))
        });
        let mut headers: HeaderMap = needed.collect();
        // One without a length is relayed where a route leaves long bodies to the TypeScript API.
        headers.insert("content-length", HeaderValue::from_static("0"));
        for rule in context.mount.rules {
            let path = rule.path.replace(['{', '}'], "");
            let owned = config
                .ownership
                .route(&rule.method, &path, None, &headers)
                .unwrap();
            assert!(std::ptr::eq(owned.rule, rule), "{} {path}", rule.method);
            if !path.starts_with("/api/") {
                elsewhere.push(format!("{} {path}", rule.method));
            }
        }
    }
    assert!(elsewhere.len() > 20, "{elsewhere:?}");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap();
    tokio::spawn(corten::serve_wrapped(vec![listener], caller, app(config)));
    let mut asked = tokio::task::JoinSet::new();
    for line in elsewhere {
        let ask = async move { (exchange(host, &request(&line, &[], "")).await, line) };
        asked.spawn(ask);
    }
    // Corten has a page for an address nobody has.
    for (answer, line) in asked.join_all().await {
        assert!(!answer.contains("<html"), "{line}");
    }
}

/// The TypeScript API refuses these routes for all contexts at once while nobody may check out. A context that
/// serves one here has to be told whether that is so.
#[test]
fn a_context_that_sells_is_told_whether_checkout_is_open() {
    let source = include_str!(
        "../../../../bounded-contexts/checkout/support/request-support/checkout-closed.ts"
    );
    let prefix = "/api/marketplace/account";
    assert!(source.contains(&format!("const accountPrefix = \"{prefix}\";")));
    let (_, listed) = source.split_once("const closedPosts = new Set([").unwrap();
    let (listed, _) = listed.split_once("]);").unwrap();
    let listed = listed
        .split('`')
        .filter_map(|part| part.strip_prefix("${accountPrefix}"));
    let posts: Vec<_> = listed.map(|path| format!("{prefix}{path}")).collect();
    assert_eq!(posts.len(), 5, "{posts:?}");
    let sessions = "${accountPrefix}/checkout-sessions/";
    assert!(source.contains(&format!("route.startsWith(`{sessions}`)")));
    let mut sellers = Vec::new();
    for context in CONTEXTS {
        let is_closed = |rule: &Rule| {
            let is_listed =
                rule.method == Method::POST && posts.iter().any(|path| path == rule.path);
            let of_session = rule
                .path
                .starts_with(&format!("{prefix}/checkout-sessions/"));
            is_listed || (of_session && rule.method != Method::GET)
        };
        if !context.mount.rules.iter().any(is_closed) {
            continue;
        }
        let name = context.mount.name;
        let mut settings = context.settings.iter();
        let setting = settings.find(|setting| setting.name == launch::CLOSED);
        assert!(setting.is_some_and(|setting| setting.is_needed), "{name}");
        sellers.push(name);
    }
    assert_eq!(sellers, ["checkout", "ordering", "payments"]);
}

/// They are the only routes outside `/api`, and need nothing of a database that does not answer.
#[tokio::test]
async fn agent_documents_are_answered_under_the_name_they_were_asked_at() {
    let config = owning(nobody(), CONTEXTS, "agent-documents", "");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap();
    tokio::spawn(corten::serve_wrapped(vec![listener], caller, app(config)));
    let get = |path: &str| request(&format!("GET /.well-known/{path}"), &[], "");
    let (status, headers, body) = ask(
        host,
        get("oauth-protected-resource"),
        &["cache-control", "content-type"],
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        headers,
        [
            "cache-control: private, no-cache",
            "content-type: application/json"
        ]
    );
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["resource"], "http://localhost/mcp");
    // This host was given no keys, and nobody listens where it leaves the rest.
    for left in ["ucp", "oauth-protected-resource/", "nothing"] {
        assert_eq!(ask(host, get(left), &[]).await.0, 502, "{left}");
    }
}

#[tokio::test]
async fn a_handler_gets_the_request_and_its_answer_names_what_it_stored() {
    let host = host().await;
    let post = request(
        "POST /api/lists?title=a+b",
        &[
            "content-type: application/json",
            "cookie: chase_sets_session=%",
        ],
        "{\"n\":1.0,\"t\":\"\u{e9}\"}",
    );
    let (status, headers, body) = ask(
        host,
        post,
        &["content-type", "cache-control", "chase-sets-"],
    )
    .await;
    assert_eq!(
        (status, body.as_str()),
        (
            201,
            "{\"title\":\"a b\",\"given\":{\"n\":1,\"t\":\"\u{e9}\"}}"
        )
    );
    assert_eq!(
        headers,
        [
            "cache-control: private, no-cache",
            "chase-sets-commit-event-ids: evt_1",
            "chase-sets-commit-position: 7",
            "chase-sets-commit-receipt: %5B%7B%22sourceContextName%22%3A%22lists%22%2C%22maxGlobalPosition%22%3A%227%22%2C%22eventIds%22%3A%5B%22evt_1%22%5D%7D%5D",
            "chase-sets-consistency: eventual",
            "content-type: application/json",
        ]
    );
    let (status, headers, body) = ask(
        host,
        request("GET /api/lists/svl_1", &[], ""),
        &["chase-sets-"],
    )
    .await;
    assert_eq!(
        (status, headers.len(), body.as_str()),
        (200, 0, r#"{"listId":"svl_1"}"#)
    );
    for (written, id) in [("a:b", "a:b"), ("a%3Ab%2f%C3%A9%25", "a:b/\u{e9}%")] {
        let line = format!("GET /api/lists/{written}");
        let (status, _, body) = ask(host, request(&line, &[], ""), &[]).await;
        assert_eq!((status, body), (200, json!({ "listId": id }).to_string()));
    }
    let (status, headers, body) = ask(
        host,
        request("HEAD /api/lists/svl_1", &[], ""),
        &["content-type"],
    )
    .await;
    assert_eq!((status, body.as_str()), (200, ""));
    assert_eq!(headers, ["content-type: application/json"]);
}

#[tokio::test]
async fn a_file_is_sent_whole_or_in_chunks_and_a_part_is_never_taken_for_all_of_it() {
    let host = host().await;
    let named = ["content-", "transfer-encoding", "cache-control"];
    let file = |method: &str, id: &str| request(&format!("{method} /api/lists/{id}/file"), &[], "");
    let kept = "cache-control: private, no-cache";
    let policy = "content-security-policy: default-src 'none'; frame-ancestors 'none'";
    let (status, headers, body) = ask(host, file("GET", "whole"), &named).await;
    assert_eq!((status, body.as_str()), (200, "a,b"));
    let name = "content-disposition: attachment; filename=\"list-whole.csv\"";
    let media = "content-type: text/csv";
    let length = "content-length: 3";
    assert_eq!(headers, [kept, name, length, policy, media]);

    let (status, headers, body) = ask(host, file("GET", "parts"), &named).await;
    assert_eq!(status, 200);
    assert_eq!(body, "6\r\nfirst,\r\n4\r\nlast\r\n0\r\n\r\n");
    let name = "content-disposition: attachment; filename=\"list-parts.csv\"";
    let chunked = "transfer-encoding: chunked";
    assert_eq!(headers, [kept, name, policy, media, chunked]);
    let (status, _, body) = ask(host, file("HEAD", "parts"), &named).await;
    assert_eq!((status, body.as_str()), (200, ""));

    // Its status was sent before it failed, and its end never is.
    let (status, _, body) = ask(host, file("GET", "broken"), &named).await;
    assert_eq!((status, body.as_str()), (200, "6\r\nfirst,\r\n"));

    // A name that would end the header is no name.
    let (status, _, _) = ask(host, file("GET", "a%0Ab"), &named).await;
    assert_ne!(status, 200);
}

/// What a caller does not read is not made, and nothing is once they have left.
#[tokio::test]
async fn a_file_is_made_as_fast_as_it_is_read() {
    let host = host().await;
    let mut socket = TcpStream::connect(host).await.unwrap();
    let asked = request("GET /api/lists/endless/file", &[], "");
    socket.write_all(asked.as_bytes()).await.unwrap();
    let settled = async || {
        let mut made = MADE.load(Ordering::Relaxed);
        loop {
            tokio::time::sleep(Duration::from_millis(300)).await;
            match MADE.load(Ordering::Relaxed) {
                now if now == made => return made,
                now => made = now,
            }
        }
    };
    let unread = timeout(PATIENCE, settled()).await.expect("it waits");
    assert!(unread > 0);
    let mut read = vec![0; 40 * unread * CHUNK / 10];
    timeout(PATIENCE, socket.read_exact(&mut read))
        .await
        .expect("the rest")
        .unwrap();
    let more = timeout(PATIENCE, settled()).await.expect("it waits again");
    assert!(more > unread);
    drop(socket);
    let left = timeout(PATIENCE, settled()).await.expect("it ends");
    assert!(left <= more + 2);
}

/// Only an answer that says so itself may be kept by others, and then for every caller.
#[tokio::test]
async fn an_answer_may_be_kept_by_others_only_where_its_route_says_so() {
    let host = host().await;
    for headers in [
        &[][..],
        &["cookie: theme=dark"],
        &["authorization: Bearer x"],
    ] {
        for (id, kept) in [
            ("svl_1", "private, no-cache"),
            ("for-anyone", "public, max-age=60"),
        ] {
            let get = request(&format!("GET /api/lists/{id}"), headers, "");
            let (status, found, _) = ask(host, get, &["cache-control"]).await;
            assert_eq!(status, 200, "{id} {headers:?}");
            assert_eq!(
                found,
                [format!("cache-control: {kept}")],
                "{id} {headers:?}"
            );
        }
    }
}
/// The TypeScript API compresses nothing, so moving a route here changes nothing about its answer.
#[tokio::test]
async fn an_answer_is_sent_uncompressed_to_a_caller_that_would_take_it_compressed() {
    let host = host().await;
    let id = "svl_".repeat(1024);
    let get = request(
        &format!("GET /api/lists/{id}"),
        &["accept-encoding: br, gzip, zstd"],
        "",
    );
    let (status, headers, body) = ask(host, get, &["content-encoding"]).await;
    assert_eq!((status, headers.len()), (200, 0), "{headers:?}");
    assert_eq!(body, format!(r#"{{"listId":"{id}"}}"#));
}

/// A refusal in plain text stays one, though Corten makes a shape of its own of such answers.
#[tokio::test]
async fn an_answer_may_be_a_text_or_nothing() {
    let host = host().await;
    let named = &["content-type", "content-length"];
    let text = request("POST /api/lists/none/told", &[], "");
    let (status, headers, body) = ask(host, text, named).await;
    assert_eq!((status, body.as_str()), (400, "Not a list."));
    assert_eq!(
        headers,
        [
            "content-length: 11",
            "content-type: text/plain; charset=UTF-8"
        ]
    );
    let nothing = request("POST /api/lists/nothing/told", &[], "");
    let (status, headers, body) = ask(host, nothing, named).await;
    assert_eq!((status, headers.len(), body.as_str()), (204, 0, ""));
}

#[tokio::test]
async fn nobody_reaches_a_handler_who_may_not() {
    let host = host().await;
    let json = &["content-type: application/json"];
    // Before its body is read, and without a database.
    let signed_out = request("GET /api/lists", &["authorization: Basic x"], "");
    let (status, _, body) = ask(host, signed_out, &[]).await;
    assert_eq!(
        (status, body.as_str()),
        (401, r#"{"error":{"code":"authentication_required"}}"#)
    );
    let internal = r#"{"error":{"code":"internal_error","message":"Internal server error."}}"#;
    // A caller nobody can look up is not a caller without a name, and is not sent elsewhere.
    let unknown = request("GET /api/lists", &["cookie: chase_sets_session=abc"], "");
    let (status, _, body) = ask(host, unknown, &[]).await;
    assert_eq!((status, body.as_str()), (500, internal));

    for named in [
        "origin: https://elsewhere.example",
        "sec-fetch-site: cross-site",
    ] {
        let elsewhere = request("POST /api/lists", &[named, json[0]], "{}");
        let (status, headers, body) = ask(host, elsewhere, &["chase-sets-"]).await;
        assert_eq!((status, headers.len()), (403, 0), "{named}: {body}");
        assert!(
            body.starts_with(r#"{"error":{"code":"forbidden","message":""#),
            "{body}"
        );
    }
    let misnamed = request("POST /api/lists", json, "{}")
        .replace("host: localhost", "host: elsewhere.example");
    assert_eq!(ask(host, misnamed, &[]).await.0, 421);

    let largest = 1024 * 1024;
    let (status, _, body) = ask(
        host,
        request("POST /api/lists", json, &" ".repeat(largest)),
        &[],
    )
    .await;
    assert_eq!(
        (status, body.as_str()),
        (201, r#"{"title":null,"given":null}"#)
    );
    // Many small members need far more than their text.
    let many = format!("[{}0]", r#"{"":0},"#.repeat(100_000));
    for body in [" ".repeat(largest + 1), many] {
        let sent = request("POST /api/lists", json, &body);
        let (status, headers, body) = ask(host, sent, &["chase-sets-"]).await;
        assert_eq!((status, headers.len()), (413, 0));
        assert_eq!(
            body,
            r#"{"error":{"code":"payload_too_large","message":"The request body is too large."}}"#
        );
    }
}

#[tokio::test]
async fn a_failure_tells_its_caller_only_what_was_stored_before_it() {
    let host = host().await;
    let internal = r#"{"error":{"code":"internal_error","message":"Internal server error."}}"#;
    let (status, headers, body) = ask(
        host,
        request("POST /api/lists/broken", &[], ""),
        &["chase-sets-commit-position"],
    )
    .await;
    assert_eq!((status, body.as_str()), (500, internal));
    assert_eq!(headers, ["chase-sets-commit-position: 7"]);
    let (status, _, body) = ask(host, request("GET /api/lists/panic", &[], ""), &[]).await;
    assert_eq!((status, body.as_str()), (500, internal));
}

/// `GET /api/marketplace/mutation-attempts/{attemptId}` is one that does.
#[tokio::test]
async fn a_read_names_an_earlier_commit_only_where_its_handler_does() {
    let host = host().await;
    let named = &[
        "chase-sets-commit-event-ids",
        "chase-sets-commit-position",
        "chase-sets-consistency",
    ];
    let told = [
        "chase-sets-commit-event-ids: evt_1",
        "chase-sets-commit-position: 7",
        "chase-sets-consistency: eventual",
    ];
    for (id, wanted) in [("changed-before", &told[..]), ("svl_1", &[])] {
        let get = request(&format!("GET /api/lists/{id}"), &[], "");
        let (status, headers, _) = ask(host, get, named).await;
        assert_eq!(status, 200, "{id}");
        assert_eq!(headers, wanted, "{id}");
    }
}

#[tokio::test]
async fn only_the_routes_listed_are_answered_here() {
    let host = host().await;
    for line in [
        "GET /api/lists/handed-back",
        "GET /api/lists/forecast",
        "PUT /api/lists",
        "GET /api/lists/",
        "GET /api/lists/%61",
        "GET /api/lists/a%00",
        "GET /api",
    ] {
        let (status, _, body) = ask(host, request(line, &[], ""), &[]).await;
        assert_eq!(status, 502, "{line}: {body}");
    }
    let one = |headers: &[&str]| ask(host, request("GET /api/lists/a", headers, ""), &[]);
    assert_eq!(one(&["x-before: 1"]).await.0, 200);
    for header in ["X-After: 1", "x-after:"] {
        assert_eq!(one(&[header]).await.0, 502, "{header}");
    }
}

/// Told to answer alone, the host refuses at each place where it would ask the TypeScript API.
#[tokio::test]
async fn a_host_that_answers_alone_asks_nobody_else() {
    let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let except = "GET /api/lists/handed-back";
    // As every build, this one knows of the host's own health, which nobody turned on here.
    let health = CONTEXTS
        .iter()
        .find(|context| context.mount.name == "platform-health");
    let known = [&LISTS, *health.unwrap()];
    let mut config = owning(upstream.local_addr().unwrap(), &known, "lists", except);
    config.is_alone = true;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap();
    tokio::spawn(corten::serve_wrapped(vec![listener], caller, app(config)));
    let refused =
        r#"{"error":{"code":"not_native","message":"This request cannot be answered here."}}"#;
    for line in [
        "GET /api/lists/handed-back",
        "GET /api/lists/forecast",
        "GET /health",
        // These could be read in two ways, and one may be a route.
        "GET /api/lists/",
        "GET /api/lists/%61",
        // What a handler leaves, and what there is no room for.
        "GET /api/lists/a/left",
        "POST /api/lists/a/left",
        "GET /api/lists/a/large",
        "POST /api/lists/only-stored/large",
    ] {
        let (status, headers, body) = ask(host, request(line, &[], "{}"), &["cache-control"]).await;
        assert_eq!(
            (status, headers, body.as_str()),
            (501, vec!["cache-control: no-store".to_owned()], refused),
            "{line}"
        );
    }
    // Nobody has these.
    for line in [
        "PUT /api/lists",
        "GET /mcp",
        "GET /.well-known/openid-configuration",
        "GET /wp-login.php",
    ] {
        let answer = ask(
            host,
            request(line, &[], ""),
            &["cache-control", "content-type"],
        )
        .await;
        let kind = vec!["content-type: text/plain; charset=UTF-8".to_owned()];
        assert_eq!(answer, (404, kind, "404 Not Found".to_owned()), "{line}");
    }
    let own = ask(host, request("GET /api/lists/a", &[], ""), &[]).await;
    assert_eq!(own.0, 200);
    let asked = timeout(Duration::from_millis(200), upstream.accept()).await;
    assert!(asked.is_err());
}

#[tokio::test]
async fn a_write_ends_what_it_began_when_its_caller_has_left() {
    let host = host().await;
    let mut socket = TcpStream::connect(host).await.unwrap();
    let post = request("POST /api/lists/slow", &[], "");
    socket.write_all(post.as_bytes()).await.unwrap();
    timeout(PATIENCE, STARTED.notified())
        .await
        .expect("it starts");
    drop(socket);
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    GO.notify_one();
    timeout(PATIENCE, ENDED.notified()).await.expect("it ends");
}

/// A handler that has read the database may leave a read to the TypeScript API, which then gets the
/// request its caller sent and answers in its own words.
#[tokio::test]
async fn a_read_its_handler_leaves_is_answered_by_the_typescript_api() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let kept = seen.clone();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut message = Vec::new();
            while !message.ends_with(b"\r\n\r\n") {
                message.push(socket.read_u8().await.unwrap());
            }
            kept.lock()
                .unwrap()
                .push(String::from_utf8(message).unwrap());
            let answer = "HTTP/1.1 202 Accepted\r\ncache-control: no-store\r\nx-upstream: kept\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
            socket.write_all(answer.as_bytes()).await.unwrap();
        }
    });
    let host = host_before(upstream).await;
    for (method, body) in [("GET", ""), ("GET", "{}"), ("HEAD", "")] {
        let line = format!("{method} /api/lists/a%3Ab/left?q=a+b");
        let named = [
            "cookie: chase_sets_session=abc",
            "x-forwarded-for: 203.0.113.7",
        ];
        let answer = exchange(host, &request(&line, &named, body)).await;
        let (head, _) = parts(&answer);
        assert_eq!(
            head,
            [
                "HTTP/1.1 202 Accepted",
                "cache-control: no-store",
                "content-length: 0",
                "x-upstream: kept",
            ],
            "{method} {body}"
        );
        let seen = std::mem::take(&mut *seen.lock().unwrap());
        let [seen] = seen.as_slice() else {
            panic!("one request, not {}", seen.len())
        };
        assert_eq!(
            parts(seen).0,
            [
                &format!("{line} HTTP/1.1"),
                "cookie: chase_sets_session=abc",
                "host: localhost",
                "x-forwarded-for: 203.0.113.7",
            ],
            "{method} {body}"
        );
    }
    // Neither a write whose body nobody has nor what follows one is sent on because its handler says so.
    let internal = r#"{"error":{"code":"internal_error","message":"Internal server error."}}"#;
    // A read doesn't tell what it stored either.
    for (line, commits) in [
        ("POST /api/lists/unread/left", 0),
        ("POST /api/lists/stored/left", 1),
        ("GET /api/lists/stored/left", 0),
    ] {
        let named = ["chase-sets-commit-position"];
        let (status, headers, body) = ask(host, request(line, &[], ""), &named).await;
        assert_eq!(
            (status, headers.len(), body.as_str()),
            (500, commits, internal),
            "{line}"
        );
    }
    assert!(seen.lock().unwrap().is_empty());
}

/// One request with its body, as it came off the socket.
async fn received(socket: &mut TcpStream) -> String {
    let mut message = Vec::new();
    let mut whole = None;
    while whole.is_none_or(|whole| message.len() < whole) {
        assert_ne!(socket.read_buf(&mut message).await.unwrap(), 0);
        let end = message.windows(4).position(|bytes| bytes == b"\r\n\r\n");
        if let (None, Some(end)) = (whole, end) {
            let head = std::str::from_utf8(&message[..end]).unwrap();
            let mut lines = head.lines();
            let length = lines.find_map(|line| line.strip_prefix("content-length: "));
            whole = Some(end + 4 + length.map_or(0, |length| length.parse().unwrap()));
        }
    }
    String::from_utf8(message).unwrap()
}

/// A handler may also leave a write whose body it has read, as long as it has left nothing itself. The TypeScript API
/// gets that body to the byte: a signature may be of it.
#[tokio::test]
async fn a_write_its_handler_leaves_is_sent_on_as_it_came() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = host_before(listener.local_addr().unwrap()).await;
    let upstream = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let seen = received(&mut socket).await;
        let answer = "HTTP/1.1 202 Accepted\r\ncontent-length: 4\r\nconnection: close\r\n\r\nmade";
        socket.write_all(answer.as_bytes()).await.unwrap();
        seen
    });
    let named = [
        "content-type: application/json",
        "stripe-signature: t=1,v1=a",
    ];
    let body = "{\"n\" : 1.0}\n";
    let sent = request("POST /api/lists/a/left?q=a+b", &named, body);
    let (status, _, answer) = ask(host, sent, &[]).await;
    assert_eq!((status, answer.as_str()), (202, "made"));
    let seen = timeout(PATIENCE, upstream).await.unwrap().unwrap();
    let (head, got) = parts(&seen);
    assert_eq!(head[0], "POST /api/lists/a/left?q=a+b HTTP/1.1");
    let length = format!("content-length: {}", body.len());
    for line in [named[0], named[1], &length] {
        assert!(
            head.iter().any(|own| own == line),
            "{line} is not in {head:?}"
        );
    }
    assert_eq!(got, body);
}

/// What this host has no room for is the TypeScript API's to answer. A write is sent there only when
/// it can have changed nothing yet.
#[tokio::test]
async fn a_request_too_large_for_this_host_is_sent_on_as_it_came() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = host_before(listener.local_addr().unwrap()).await;
    let upstream = tokio::spawn(async move {
        let mut seen = Vec::new();
        for _ in 0..4 {
            let (mut socket, _) = listener.accept().await.unwrap();
            seen.push(received(&mut socket).await);
            let answer =
                "HTTP/1.1 202 Accepted\r\ncontent-length: 4\r\nconnection: close\r\n\r\nmade";
            socket.write_all(answer.as_bytes()).await.unwrap();
        }
        (seen, listener)
    });
    let json = &["content-type: application/json"];
    // Its many small members need too much before anything is made of them.
    let many = format!("[{}0]", r#"{"":0},"#.repeat(100_000));
    let unread = &["content-type: application/json", "x-body: unread"];
    for (line, headers, body) in [
        ("GET /api/lists/a/large?q=a+b", json as &[&str], ""),
        ("POST /api/lists/only-stored/large", json, "{\"n\": 1}"),
        ("POST /api/lists/only-stored/large", json, &many),
        ("POST /api/lists/only-stored/large", unread, "[2]"),
    ] {
        let sent = request(line, headers, body);
        let answer = ask(host, sent, &["content-length"]).await;
        let length = vec!["content-length: 4".to_owned()];
        assert_eq!(answer, (202, length, "made".to_owned()), "{line}");
    }
    let (seen, listener) = timeout(PATIENCE, upstream).await.unwrap().unwrap();
    let seen: Vec<_> = seen.iter().map(|message| parts(message)).collect();
    let [(read, _), (write, body), (_, costly), (_, unread)] = seen.as_slice() else {
        panic!("four requests, not {}", seen.len())
    };
    assert_eq!(*unread, "[2]");
    assert!(*costly == many);
    let named = ["content-type: application/json", "host: localhost"];
    assert_eq!(read[0], "GET /api/lists/a/large?q=a+b HTTP/1.1");
    assert_eq!(read[1..], named);
    assert_eq!(write[0], "POST /api/lists/only-stored/large HTTP/1.1");
    assert_eq!(write[1], "content-length: 8");
    assert_eq!(
        (&write[2..], *body),
        (&named.map(String::from)[..], "{\"n\": 1}")
    );

    let (status, _, _) = ask(host, request("POST /api/lists/a/large", json, "{}"), &[]).await;
    assert_eq!(status, 500);
    let next = timeout(std::time::Duration::from_millis(100), listener.accept()).await;
    assert!(next.is_err(), "it was sent on");
}

/// Files that find no room are the TypeScript API's from their first byte on, and so are those that could
/// never have any.
#[tokio::test]
async fn files_are_read_here_or_sent_on_unread() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = host_before(listener.local_addr().unwrap()).await;
    let upstream = tokio::spawn(async move {
        let mut seen = Vec::new();
        for _ in 0..2 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut message = received(&mut socket).await;
            if message.contains("transfer-encoding: chunked") {
                while !message.ends_with("\r\n0\r\n\r\n") {
                    let mut more = Vec::new();
                    assert_ne!(socket.read_buf(&mut more).await.unwrap(), 0);
                    message.push_str(std::str::from_utf8(&more).unwrap());
                }
            }
            seen.push(message);
            let answer =
                "HTTP/1.1 202 Accepted\r\ncontent-length: 4\r\nconnection: close\r\n\r\nmade";
            socket.write_all(answer.as_bytes()).await.unwrap();
        }
        seen
    });
    let photos = "b".repeat(3_000_000);
    let line = "POST /api/lists/a%20b/files?title=c+d";
    let (status, _, told) = ask(host, request(line, &[], &photos), &[]).await;
    let told: Value = serde_json::from_str(&told).unwrap();
    let read = json!({ "listId": "a b", "title": "c d", "bytes": 3_000_000, "sum": 294_000_000 });
    assert_eq!((status, told), (200, read));

    // Another caller says that all the room is needed, and sends little.
    timeout(PATIENCE, STARTED.notified()).await.unwrap();
    let mut slow = TcpStream::connect(host).await.unwrap();
    let head = format!(
        "POST /api/lists/slow/files HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\ncontent-length: {FILES}\r\n\r\nb"
    );
    slow.write_all(head.as_bytes()).await.unwrap();
    timeout(PATIENCE, STARTED.notified()).await.unwrap();
    let (status, _, answer) = ask(host, request(line, &["x-a: 1"], &photos), &[]).await;
    assert_eq!((status, answer.as_str()), (202, "made"));

    // One without a length.
    let chunked = format!(
        "{line} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\ntransfer-encoding: chunked\r\n\r\n1\r\nb\r\n0\r\n\r\n"
    );
    assert_eq!(ask(host, chunked, &[]).await.0, 202);
    let seen = timeout(PATIENCE, upstream).await.unwrap().unwrap();
    let (head, body) = parts(&seen[0]);
    assert_eq!(head[0], format!("{line} HTTP/1.1"));
    for named in ["content-length: 3000000", "x-a: 1"] {
        assert!(head.iter().any(|line| line == named), "{named}: {head:?}");
    }
    assert!(body == photos);

    // The one that stopped gives its room back.
    slow.shutdown().await.unwrap();
    drop(slow);
    let again = async {
        loop {
            let answer = ask(host, request(line, &[], "b"), &[]).await;
            if answer.0 == 200 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(PATIENCE, again).await.unwrap();
    // Nobody reaches what has longer by its own address.
    let own = request(
        "POST /native-host/slow/api/lists/a/files",
        &["x-forwarded-proto: https"],
        "b",
    );
    assert_eq!(ask(host, own, &[]).await.0, 502);
}

/// Agents learn here what there is for them, and so do the pages that may ask. What they then do with it is the
/// TypeScript API's, which gets every request this host leaves as it came.
#[tokio::test]
async fn agents_find_their_tools_here_and_call_them_at_the_typescript_api() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = owning(listener.local_addr().unwrap(), CONTEXTS, "agent-tools", "");
    let own = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = own.local_addr().unwrap();
    tokio::spawn(corten::serve_wrapped(vec![own], caller, app(config)));
    let json = "content-type: application/json";

    let list = r#"{"jsonrpc":"2.0","id":"a","method":"tools/list"}"#;
    let (status, _, told) = ask(host, request("POST /mcp", &[json], list), &[]).await;
    let told: Value = serde_json::from_str(&told).unwrap();
    assert_eq!((status, &told["id"]), (200, &json!("a")));
    let (status, _, tools) = ask(host, request("GET /mcp/tools", &[], ""), &[]).await;
    let tools: Value = serde_json::from_str(&tools).unwrap();
    assert_eq!((status, &tools), (200, &told["result"]));
    let tools = tools["tools"].as_array().unwrap();
    assert!(!tools.is_empty());
    for tool in tools {
        let notes = &tool["annotations"];
        assert_eq!(notes["availability"], "available");
        assert_eq!(notes["requiredPermissions"], json!([]));
    }
    let wrong = r#"{"id":7,"method":"tools/list"}"#;
    let version = "mcp-protocol-version: 1999-01-01";
    let (status, _, told) = ask(host, request("POST /mcp", &[json, version], wrong), &[]).await;
    let told: Value = serde_json::from_str(&told).unwrap();
    assert_eq!(
        (status, &told["id"], &told["error"]["code"]),
        (400, &json!(7), &json!(-32004))
    );

    // An id comes back as JavaScript writes it, and what is no request has none.
    let unknown = r#"{"id":[1.0,{"b":1,"0":2}],"method":"tools/call","params":{"name":"a"}}"#;
    for (sent, expected) in [
        (
            unknown,
            r#"200 {"jsonrpc":"2.0","id":[1,{"0":2,"b":1}],"error":{"code":-32602,"message":"Unknown MCP tool 'a'."}}"#,
        ),
        (
            "[]",
            r#"400 {"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"JSON-RPC batch requests are not supported."}}"#,
        ),
        (
            "{",
            r#"400 {"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Invalid JSON-RPC request."}}"#,
        ),
    ] {
        let (status, _, told) = ask(host, request("POST /mcp", &[json], sent), &[]).await;
        assert_eq!(format!("{status} {told}"), expected);
    }

    let told = ["access-control-allow-origin", "vary"];
    let [ours, theirs] = ["https://chasesets.com", "https://elsewhere.example"];
    for (line, body, allowed) in [
        ("POST /mcp", list, 200),
        ("GET /mcp/tools", "", 200),
        ("OPTIONS /mcp", "", 204),
        ("OPTIONS /mcp/resources", "", 204),
    ] {
        for (origin, status) in [(ours, allowed), (theirs, 403)] {
            let page = [
                json,
                "sec-fetch-site: cross-site",
                &format!("origin: {origin}"),
            ];
            let (its, headers, body) = ask(host, request(line, &page, body), &told).await;
            assert_eq!(its, status, "{line} from {origin}: {body}");
            let is_allowed = headers.contains(&format!("{}: {origin}", told[0]));
            assert_eq!(
                is_allowed,
                origin == ours,
                "{line} from {origin}: {headers:?}"
            );
            let varies = headers
                .iter()
                .any(|line| line.starts_with("vary") && line.contains("Origin"));
            assert!(varies, "{line} from {origin}: {headers:?}");
        }
        // Somebody who is no page is told of none.
        let (its, headers, _) = ask(host, request(line, &[json], body), &told[..1]).await;
        assert_eq!((its, headers.len()), (allowed, 0), "{line}");
    }

    let call = r#"{"id":1.0,"method":"tools/call","params":{"name":"discovery.search-market","arguments":{"a":1e2}}}"#;
    // What a seller's stock may come in: longer than a native route reads, and shorter with far more in it.
    let calling = |rows: &str| format!(r#"{{"id":1,"method":"tools/call","params":{rows}}}"#);
    let long = calling(&format!(r#""{}""#, "a".repeat(1_500_000)));
    let dense = calling(&format!("[{}0]", r#"{"":0},"#.repeat(70_000)));
    let left = [
        ("POST /mcp", vec![json], call),
        ("POST /mcp", vec![json], &long),
        ("POST /mcp", vec![json], &dense),
        // JavaScript reads this, and nothing here does.
        (
            "POST /mcp",
            vec![json],
            r#"{"id":"\ud800","method":"tools/list"}"#,
        ),
        (
            "POST /mcp",
            vec![json, "origin: https://chasesets.com"],
            call,
        ),
        // No widgets were built where this test runs, so this host cannot say which there are.
        ("GET /mcp/resources", vec![], ""),
        ("GET /mcp/services", vec![], ""),
        ("GET /mcp", vec![], ""),
    ];
    let bodies: Vec<_> = left.iter().map(|(_, _, body)| (*body).to_owned()).collect();
    let upstream = tokio::spawn(async move {
        let mut seen = Vec::new();
        for _ in bodies {
            let (mut socket, _) = listener.accept().await.unwrap();
            seen.push(received(&mut socket).await);
            let answer =
                "HTTP/1.1 202 Accepted\r\ncontent-length: 4\r\nconnection: close\r\n\r\nmade";
            socket.write_all(answer.as_bytes()).await.unwrap();
        }
        seen
    });
    for (line, headers, body) in &left {
        let (status, _, told) = ask(host, request(line, headers, body), &[]).await;
        assert_eq!(
            (status, told.as_str()),
            (202, "made"),
            "{line} {headers:?} {body}"
        );
    }
    let seen = timeout(PATIENCE, upstream).await.unwrap().unwrap();
    for (message, (line, _, body)) in seen.iter().zip(&left) {
        let (head, sent) = parts(message);
        assert_eq!(
            (head[0].as_str(), sent),
            (&*format!("{line} HTTP/1.1"), *body)
        );
    }
}

#[tokio::test]
async fn so_many_too_large_requests_are_sent_on_at_once_and_the_next_waits_its_turn() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = host_before(listener.local_addr().unwrap()).await;
    let get = || {
        let line = request("GET /api/lists/a/large", &[], "");
        tokio::spawn(ask(host, line, &["retry-after"]))
    };
    let mut asked = Vec::new();
    let mut waiting = Vec::new();
    for _ in 0..4 {
        asked.push(get());
        waiting.push(
            timeout(PATIENCE, listener.accept())
                .await
                .unwrap()
                .unwrap()
                .0,
        );
    }
    // It is made whether or not its caller is still there.
    asked.pop().unwrap().abort();
    let (status, headers, body) = timeout(PATIENCE, get()).await.unwrap().unwrap();
    assert_eq!((status, headers), (503, vec!["retry-after: 5".to_owned()]));
    assert!(body.starts_with(r#"{"error":{"code":"unavailable","#));

    // A turn lasts until the whole answer has been taken.
    let next = get();
    let mut first = waiting.remove(0);
    received(&mut first).await;
    let head = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n1";
    first.write_all(head.as_bytes()).await.unwrap();
    let early = timeout(std::time::Duration::from_millis(200), listener.accept()).await;
    assert!(early.is_err(), "a fifth was sent on");
    first.write_all(b"2").await.unwrap();
    let answered = asked.remove(0).await.unwrap();
    assert_eq!((answered.0, answered.2.as_str()), (200, "12"));
    // It may come over the connection that is free now.
    let again = timeout(PATIENCE, async {
        tokio::select! {
            other = listener.accept() => drop(other.unwrap()),
            _ = received(&mut first) => {}
        }
    });
    again.await.expect("its turn");
    next.abort();
}
