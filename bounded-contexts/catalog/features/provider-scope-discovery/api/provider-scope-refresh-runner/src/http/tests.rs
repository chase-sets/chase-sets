use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

const LIMIT: Duration = Duration::from_secs(5);
const SETS: &str = "https://api.scryfall.com/sets?a=b";

/// What a stand-in does with one request.
#[derive(Clone)]
enum Does {
    Says(String),
    /// Ends the connection without an answer.
    Closes,
    /// Ends it as a machine that crashed does.
    Resets,
    /// Keeps it open and says nothing.
    Waits,
}
use Does::{Closes, Resets, Says, Waits};

fn ok(body: &str) -> Does {
    says("200 OK", "", body)
}

fn says(status: &str, header: &str, body: &str) -> Does {
    let length = body.len();
    Says(format!(
        "HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n{header}\r\n{body}"
    ))
}

async fn asked(stream: &mut TcpStream) -> String {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
    }
    String::from_utf8(request).unwrap()
}

/// Meets one request with each of `does` in turn, and returns what was asked.
async fn stand_in(listener: TcpListener, does: Vec<Does>) -> Vec<String> {
    let mut requests = Vec::new();
    let mut open = Vec::new();
    for does in does {
        let (mut stream, _) = listener.accept().await.unwrap();
        requests.push(asked(&mut stream).await);
        match does {
            Says(answer) => {
                // The client hangs up on an answer it does not read to its end.
                let _ = stream.write_all(answer.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
            Closes => {}
            Resets => stream.set_zero_linger().unwrap(),
            Waits => open.push(stream),
        }
    }
    requests
}

async fn listening() -> (TcpListener, Providers) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/", listener.local_addr().unwrap());
    (listener, Providers::new(Some(&base)).unwrap())
}

/// What `source` listed, and the first line of each request made for it.
async fn listed(source: Source, does: &[Does]) -> (Result<String, String>, Vec<String>) {
    let (listener, providers) = listening().await;
    let (list, requests) = tokio::join!(
        providers.list(source, SETS, Instant::now() + LIMIT, LIMIT),
        stand_in(listener, does.to_vec())
    );
    let first = |request: &String| request.lines().next().unwrap().to_owned();
    (
        list.map(|body| String::from_utf8(body).unwrap()),
        requests.iter().map(first).collect(),
    )
}

const ASKED: &str = "GET /api.scryfall.com/sets?a=b HTTP/1.1";

#[tokio::test]
async fn a_list_is_asked_for_once_by_name() {
    let (listener, providers) = listening().await;
    let (list, requests) = tokio::join!(
        providers.list(Source::Ygojson, SETS, Instant::now() + LIMIT, LIMIT),
        stand_in(listener, vec![ok("[1]")])
    );
    assert_eq!(list.unwrap(), b"[1]");
    let request = requests[0].to_ascii_lowercase();
    assert!(request.starts_with(&ASKED.to_ascii_lowercase()));
    for header in [
        format!("\r\nuser-agent: {}\r\n", AGENT.to_ascii_lowercase()),
        format!("\r\naccept: {ACCEPTED}\r\n"),
    ] {
        assert!(request.contains(&header), "{request}");
    }
}

#[tokio::test]
async fn a_provider_that_cannot_be_read_fails_in_the_incumbents_words() {
    let failed = |says: &str| Err(says.to_owned());
    let short = Says("HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n[".into());
    for (source, does, expected) in [
        (
            Source::Mtgjson,
            says("503 Service Unavailable", "", "no"),
            "MTGJSON request failed with HTTP 503.",
        ),
        (Source::Mtgjson, Closes, "fetch failed"),
        (Source::Mtgjson, Resets, "fetch failed"),
        (Source::Mtgjson, short.clone(), "terminated"),
        (
            Source::Scryfall,
            says("503 Service Unavailable", "", "no"),
            "Scryfall /sets failed (HTTP 503).",
        ),
        (
            Source::Scryfall,
            short,
            "Scryfall /sets returned invalid JSON (HTTP 200, UND_ERR_SOCKET).",
        ),
        // Not a word of HTTP.
        (
            Source::Scryfall,
            Says("SSH-2.0-x\r\n\r\n".into()),
            "Scryfall /sets failed.",
        ),
    ] {
        let (list, requests) = listed(source, &[does]).await;
        assert_eq!((list, requests.len()), (failed(expected), 1), "{source:?}");
    }
}

#[tokio::test]
async fn only_scryfall_is_asked_once_more_and_only_when_it_was_not_reached() {
    for (does, says) in [
        (Closes, "Scryfall /sets failed (UND_ERR_SOCKET)."),
        (Resets, "Scryfall /sets failed (ECONNRESET)."),
    ] {
        let (list, requests) = listed(Source::Scryfall, &[does.clone(), ok("{}")]).await;
        assert_eq!((list, requests.len()), (Ok("{}".into()), 2));
        let (list, requests) = listed(Source::Scryfall, &[does.clone(), does]).await;
        assert_eq!((list, requests.len()), (Err(says.into()), 2));
    }

    // Nobody listens there.
    let (listener, providers) = listening().await;
    drop(listener);
    let started = Instant::now();
    let list = providers.list(Source::Scryfall, SETS, started + LIMIT, LIMIT);
    assert_eq!(
        list.await,
        Err("Scryfall /sets failed (ECONNREFUSED).".into())
    );
    assert!(started.elapsed() >= AGAIN_AFTER);
}

#[tokio::test]
async fn a_provider_has_until_its_limit_and_no_longer() {
    let limit = Duration::from_millis(300);
    let begun = Says("HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n[".into());
    for does in [Waits, begun] {
        let (listener, providers) = listening().await;
        let until = Instant::now() + limit;
        // The connection stays open past the limit.
        let holds = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            asked(&mut stream).await;
            if let Says(answer) = does {
                stream.write_all(answer.as_bytes()).await.unwrap();
            }
            stream
        };
        let (list, _open) =
            tokio::join!(providers.list(Source::Mtgjson, SETS, until, limit), holds);
        assert_eq!(
            list,
            Err("MTGJSON request did not finish within 300 ms.".into())
        );
    }
}

#[tokio::test]
async fn a_redirect_is_followed_only_to_where_a_provider_may_be_asked() {
    let to = |place: &str| says("302 Found", &format!("Location: {place}\r\n"), "");
    let (list, requests) =
        listed(Source::Mtgjson, &[to("/api.scryfall.com/moved"), ok("[]")]).await;
    assert_eq!(list, Ok("[]".into()));
    assert_eq!(requests, [ASKED, "GET /api.scryfall.com/moved HTTP/1.1"]);

    for place in [
        "https://api.scryfall.com/moved",
        "http://127.0.0.1:9/moved",
        "http://localhost/moved",
    ] {
        let (list, requests) = listed(Source::Mtgjson, &[to(place)]).await;
        let refused = Err("MTGJSON request failed with HTTP 302.".into());
        assert_eq!((list, requests.len()), (refused, 1), "{place}");
    }

    // Round and round.
    let (listener, providers) = listening().await;
    let round = vec![to("/api.scryfall.com/sets?a=b"); REDIRECTS + 1];
    let (list, requests) = tokio::join!(
        providers.list(Source::Mtgjson, SETS, Instant::now() + LIMIT, LIMIT),
        stand_in(listener, round)
    );
    assert_eq!(list, Err("MTGJSON request failed with HTTP 302.".into()));
    assert_eq!(requests.len(), REDIRECTS + 1);
}

#[tokio::test]
async fn one_provider_s_client_asks_nobody_else() {
    const HOST: &str = "https://api.scryfall.com/";
    let to = |place: &str| says("302 Found", &format!("Location: {place}\r\n"), "");
    for (does, expected) in [
        (vec![to("/api.scryfall.com/moved"), ok("[]")], Ok(200)),
        (
            vec![to("/cards.example.test/moved")],
            Err(Unread::Refused(302, Duration::ZERO)),
        ),
        (
            vec![to("/api.scryfall.com.example.test/moved")],
            Err(Unread::Refused(302, Duration::ZERO)),
        ),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let providers = Providers::below(HOST, Some(&base)).unwrap();
        let count = does.len();
        let (read, requests) = tokio::join!(
            providers.read(SETS, 9, Instant::now() + LIMIT, |_| false),
            stand_in(listener, does)
        );
        assert_eq!(read.map(|(status, _)| status), expected);
        assert_eq!(requests.len(), count);
    }

    for stand_in in [None, Some("http://127.0.0.1:9")] {
        let providers = Providers::below(HOST, stand_in).unwrap();
        assert!(providers.address(SETS).is_some());
        for other in [
            "https://api.scryfall.com.example.test/sets",
            "https://api.scryfall.com:8443/sets",
            "https://cards.example.test/https://api.scryfall.com/",
            "http://api.scryfall.com/sets",
        ] {
            assert_eq!(providers.address(other), None, "{other}");
        }
    }
    assert!(Providers::below("http://api.scryfall.com/", None).is_none());
}

#[tokio::test]
async fn pages_come_back_in_order_without_those_that_cannot_be_read() {
    let (listener, providers) = listening().await;
    let names: Vec<String> = (0..2 * PAGES + 3).map(|at| at.to_string()).collect();
    let urls = |names: &[String]| -> Vec<String> {
        let url = |name: &String| format!("https://api.tcgdex.net/v2/en/sets/{name}");
        names.iter().map(url).collect()
    };
    let answers = async {
        for _ in &names {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = asked(&mut stream).await;
            let path = request.split(' ').nth(1).unwrap();
            let name = path.strip_prefix("/api.tcgdex.net/v2/en/sets/").unwrap();
            let Says(answer) = (match name {
                "3" => says("404 Not Found", "", "{}"),
                name => ok(name),
            }) else {
                unreachable!();
            };
            stream.write_all(answer.as_bytes()).await.unwrap();
        }
    };
    let until = Instant::now() + LIMIT;
    let (pages, ()) = tokio::join!(providers.pages(urls(&names), until), answers);
    for (name, page) in names.iter().zip(&pages) {
        let expected = (name != "3").then_some(name.as_bytes());
        assert_eq!(page.as_deref(), expected, "{name}");
    }

    // The first is answered. No more than `PAGES` wait at once, and none past the limit.
    let holds = async {
        let mut open = Vec::new();
        for at in 0..=PAGES {
            let (mut stream, _) = listener.accept().await.unwrap();
            asked(&mut stream).await;
            if at == 0 {
                let Says(answer) = ok("first") else {
                    unreachable!();
                };
                stream.write_all(answer.as_bytes()).await.unwrap();
            }
            open.push(stream);
        }
        let more = timeout(Duration::from_millis(100), listener.accept()).await;
        assert!(more.is_err());
        open
    };
    let until = Instant::now() + Duration::from_millis(400);
    let (pages, _open) = tokio::join!(providers.pages(urls(&names), until), holds);
    assert_eq!(pages.len(), names.len());
    assert_eq!(pages.iter().flatten().count(), 1);
    assert!(providers.pages(Vec::new(), until).await.is_empty());
}

#[tokio::test]
async fn no_more_is_read_than_is_kept() {
    let (listener, providers) = listening().await;
    let address = providers.address(SETS).unwrap();
    for (length, kept) in [(4, true), (5, false)] {
        let read = async {
            let answer = providers.answer(&address).await.ok().unwrap();
            body(answer, 4).await
        };
        let answers = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            asked(&mut stream).await;
            let Says(answer) = ok(&"1".repeat(length)) else {
                unreachable!();
            };
            stream.write_all(answer.as_bytes()).await.unwrap();
        };
        let (read, ()) = tokio::join!(read, answers);
        match read {
            Ok(body) => assert!(kept && body.len() == length),
            Err(unread) => assert!(!kept && matches!(unread, Unread::Endless)),
        }
    }
    assert_eq!(
        Source::Ygojson.endless(),
        "YGOJSON returned more than is read of a list."
    );
}

#[tokio::test]
async fn a_refusal_says_how_long_the_provider_asks_to_be_left_alone() {
    for (header, seconds) in [
        ("", 0),
        ("Retry-After: 7\r\n", 7),
        ("Retry-After: 0\r\n", 0),
        ("Retry-After: 1.5\r\n", 0),
        ("Retry-After: soon\r\n", 0),
        ("Retry-After: Sun, 06 Nov 1994 08:49:37 GMT\r\n", 0),
        ("Retry-After: 99999999999999999999999\r\n", u64::MAX),
    ] {
        let (listener, providers) = listening().await;
        let does = vec![says("503 Service Unavailable", header, "{}")];
        let (read, _) = tokio::join!(
            providers.read(SETS, 9, Instant::now() + LIMIT, |_| false),
            stand_in(listener, does)
        );
        let expected = Unread::Refused(503, Duration::from_secs(seconds));
        assert_eq!(read, Err(expected), "{header}");
    }
    let since = |seconds| Some(Duration::from_secs(seconds));
    assert_eq!(date("Sun, 06 Nov 1994 08:49:37 GMT"), since(784_111_777));
    assert_eq!(date("Fri, 01 Jan 2100 00:00:00 GMT"), since(4_102_444_800));
    assert_eq!(date("Sun, 06 Now 1994 08:49:37 GMT"), None);
    assert_eq!(date("Sun, 06 Nov 1994 08:49:37 CET"), None);
}

#[tokio::test]
async fn a_reader_says_how_much_it_takes_and_what_it_asks_for_again() {
    let short = Says("HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n[".into());
    let created = says("201 Created", "", "{}");
    let missing = says("404 Not Found", "", "no");
    let reset = Unread::Unreached(Some("ECONNRESET"));
    for (does, longest, again, expected) in [
        (vec![created], 2, false, Ok((201, b"{}".to_vec()))),
        (vec![ok("{}")], 1, false, Err(Unread::Endless)),
        (
            vec![missing],
            9,
            true,
            Err(Unread::Refused(404, Duration::ZERO)),
        ),
        (
            vec![short],
            9,
            true,
            Err(Unread::Cut(200, Some("UND_ERR_SOCKET"))),
        ),
        (vec![Resets], 9, false, Err(reset)),
        (vec![Resets, ok("{}")], 9, true, Ok((200, b"{}".to_vec()))),
        (vec![Resets, Resets], 9, true, Err(reset)),
    ] {
        let (listener, providers) = listening().await;
        let count = does.len();
        let until = Instant::now() + LIMIT;
        let (read, requests) = tokio::join!(
            providers.read(SETS, longest, until, |_| again),
            stand_in(listener, does)
        );
        assert_eq!((read, requests.len()), (expected, count));
    }

    let (listener, providers) = listening().await;
    let until = Instant::now() + Duration::from_millis(200);
    let read = providers.read(SETS, 9, until, |_| true);
    assert_eq!(read.await, Err(Unread::Late));
    drop(listener);
    let read = providers.read("http://api.scryfall.com/sets", 9, until, |_| true);
    assert_eq!(read.await, Err(Unread::Unasked));
}

#[test]
fn a_provider_is_asked_only_over_https_and_a_stand_in_only_on_this_machine() {
    let real = Providers::new(None).unwrap();
    let address = |of: &Providers, url: &str| of.address(url).map(String::from);
    assert_eq!(address(&real, SETS).as_deref(), Some(SETS));
    for wrong in [
        "",
        "/sets",
        "http://api.scryfall.com/sets",
        "file:///etc/hosts",
        "https://user@api.scryfall.com/sets",
        "https://:word@api.scryfall.com/sets",
    ] {
        assert_eq!(address(&real, wrong), None, "{wrong}");
    }
    for base in [
        "http://127.0.0.1:9/a/",
        "http://localhost:9/a",
        "http://[::1]:9/a",
    ] {
        let providers = Providers::new(Some(base)).unwrap();
        let expected = format!("{}/api.scryfall.com/sets?a=b", base.trim_end_matches('/'));
        assert_eq!(address(&providers, SETS), Some(expected));
        assert_eq!(address(&providers, "http://127.0.0.1:9/a/sets"), None);
    }
    for wrong in [
        "",
        "https://127.0.0.1:9",
        "http://127.0.0.1.example.test",
        "http://10.0.0.1:9",
        "http://user@127.0.0.1:9",
        "http://127.0.0.1:9/?a=b",
    ] {
        assert!(Providers::new(Some(wrong)).is_none(), "{wrong}");
    }
}

#[test]
fn a_failure_of_the_machine_has_the_code_node_gives_it() {
    let lookup =
        |why: &str| io::Error::other(format!("failed to lookup address information: {why}"));
    for (error, code) in [
        (lookup("Name or service not known"), Some("ENOTFOUND")),
        (lookup("Name does not resolve"), Some("ENOTFOUND")),
        (
            lookup("Temporary failure in name resolution"),
            Some("EAI_AGAIN"),
        ),
        (lookup("Try again"), Some("EAI_AGAIN")),
        (io::ErrorKind::TimedOut.into(), Some("ETIMEDOUT")),
        (io::ErrorKind::BrokenPipe.into(), Some("EPIPE")),
        (io::Error::other("invalid peer certificate"), None),
    ] {
        assert_eq!(system(&error), code, "{error}");
    }
    for (code, again) in [
        (Some("EAI_AGAIN"), true),
        (Some("ENOTFOUND"), false),
        (None, false),
    ] {
        assert_eq!(Source::Scryfall.again(code), again);
        assert!(!Source::Mtgjson.again(code));
    }
}

#[test]
fn the_incumbent_still_asks_this_way() {
    const SCRYFALL: &str =
        include_str!("../../../../../source-observations/api/providers/scryfall/adapter.ts");
    const YGOPRODECK: &str =
        include_str!("../../../../../source-observations/api/providers/ygoprodeck/adapter.ts");
    for incumbent in [SCRYFALL, YGOPRODECK] {
        assert!(incumbent.contains(&format!("\"{AGENT}\"")));
        assert!(incumbent.contains(&format!("Accept: \"{ACCEPTED}\"")));
    }
    assert!(SCRYFALL.contains(&format!("retryDelayMs = {};", AGAIN_AFTER.as_millis())));
    // Every code `again` meets but the one it leaves out.
    let (_, codes) = SCRYFALL
        .split_once("transientTransportCodes = new Set([")
        .unwrap();
    let (codes, _) = codes.split_once("]);").unwrap();
    for code in [
        "EAI_AGAIN",
        "ECONNREFUSED",
        "ECONNRESET",
        "EPIPE",
        "ETIMEDOUT",
        "UND_ERR_CONNECT_TIMEOUT",
        "UND_ERR_SOCKET",
    ] {
        assert!(codes.contains(&format!("\"{code}\"")), "{code}");
    }
    assert!(!codes.contains("ENOTFOUND"));
}
