use super::*;
use crate::destination::Reach;
use chase_sets_platform_runtime::outbound::{GLOBAL_V6, SPECIAL_V4, SPECIAL_V6, public};
use std::net::IpAddr;
use url::Url;

const DESTINATION: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/outbound-destination.ts");
const DISPATCHER: &str = include_str!("../../agent-webhook-dispatcher.ts");
const OUTBOX: &str = include_str!("../../agent-webhook-outbox.ts");

/// A made-up secret of so many characters.
fn secret(length: usize) -> String {
    (b'a'..=b'z').cycle().take(length).map(char::from).collect()
}

/// What Node makes of the same secret, body and time. A secret longer than a block of the
/// digest is a secret too.
#[test]
fn a_webhook_is_signed_as_the_incumbent_signs_it() {
    for (length, expected) in [
        (
            20,
            "c1279a15cce486631a3902a1cf86406d8d73a356d3ede92340db43a270803dc0",
        ),
        (
            64,
            "1df5bb7597734b0729fcb2d99c4daba85923996a5b987277dc08c7fa7f654686",
        ),
        (
            65,
            "4f2812b49880e20496ec5768d03e67b08a08d391602b1652980ae67d22a5471b",
        ),
    ] {
        assert_eq!(
            signature(
                &secret(length),
                "{\"order\":\"\u{e9}\u{1f600}\"}",
                1_766_577_600
            ),
            format!("t=1766577600,v1={expected}"),
            "{length}"
        );
    }
}

#[test]
fn a_delivery_waits_twice_as_long_after_each_attempt_and_six_hours_at_the_most() {
    let waits: Vec<_> = (1..=12).map(retry_seconds).collect();
    assert_eq!(
        waits,
        [
            30, 60, 120, 240, 480, 960, 1920, 3840, 7680, 15360, 21600, 21600
        ]
    );
    assert_eq!([i32::MIN + 1, 0].map(retry_seconds), [30, 30]);
    assert_eq!(retry_seconds(i32::MAX), 21600);
}

fn record(
    status: &'static str,
    error: &str,
    response: Option<u16>,
    retry_seconds: Option<i64>,
) -> Record {
    Record {
        status,
        error: Some(error.into()),
        response,
        retry_seconds,
    }
}

#[test]
fn what_came_of_an_attempt_is_stored_as_the_incumbent_stores_it() {
    for status in [200, 204, 299] {
        let sent = Outcome::Answered(status);
        let expected = Record {
            status: "sent",
            error: None,
            response: Some(status),
            retry_seconds: None,
        };
        assert!(sent.sent());
        assert_eq!(
            (sent.record(1, 8), sent.record(8, 8)),
            (expected.clone(), expected)
        );
    }
    // An answer that is no, and what could not be checked, wait for the next attempt.
    for status in [300, 301, 302, 304, 307, 308, 400, 404, 410, 429, 500, 503] {
        let refused = Outcome::Answered(status);
        let error = format!("callback responded {status}");
        assert!(!refused.sent());
        assert_eq!(
            refused.record(1, 8),
            record("pending", &error, Some(status), Some(30))
        );
        assert_eq!(
            refused.record(7, 8),
            record("pending", &error, Some(status), Some(1920))
        );
        assert_eq!(
            refused.record(8, 8),
            record("failed", &error, Some(status), None)
        );
    }
    let unchecked = "delivery_admission_unavailable";
    assert_eq!(
        Outcome::Unchecked.record(2, 8),
        record("pending", unchecked, None, Some(60))
    );
    assert_eq!(
        Outcome::Unchecked.record(8, 8),
        record("failed", unchecked, None, None)
    );
    // What went wrong on the way is stored the same whatever it was.
    for fault in [Fault::Unsendable, Fault::Unreachable, Fault::NoReply] {
        let unanswered = |permitted| Outcome::Unanswered { fault, permitted };
        assert_eq!(
            unanswered(true).record(1, 8),
            record("pending", "delivery_transport_unavailable", None, Some(30))
        );
        let unknown = record("failed", "delivery_outcome_unknown", None, None);
        assert_eq!(unanswered(true).record(8, 8), unknown);
        assert_eq!(unanswered(false).record(1, 8), unknown);
    }
    // Where it was to go decides by itself whether there is another attempt.
    let destination = "callback_destination_refused";
    for permitted in [true, false] {
        let unanswered = |fault| Outcome::Unanswered { fault, permitted };
        let never = record("failed", destination, None, None);
        assert_eq!(unanswered(Fault::Refused).record(1, 8), never);
        assert_eq!(
            unanswered(Fault::NoAddress).record(1, 8),
            record("pending", destination, None, Some(30))
        );
        assert_eq!(unanswered(Fault::NoAddress).record(8, 8), never);
    }
    for (outcome, error) in [
        (Outcome::Revoked, "agent_grant_revoked"),
        (Outcome::NoSecret, "signing secret unavailable for client"),
    ] {
        assert_eq!(outcome.record(1, 8), record("failed", error, None, None));
    }
}

/// Whether the worker takes a code for a job's own words (`JOB_FAILURE`).
fn readable(code: &str) -> bool {
    let mut words: Vec<_> = code.split('-').collect();
    if words
        .last()
        .is_some_and(|last| last.len() == 3 && last.bytes().all(|digit| digit.is_ascii_digit()))
    {
        words.pop();
    }
    (2..=4).contains(&words.len())
        && words.iter().all(|word| {
            (2..=20).contains(&word.len()) && word.bytes().all(|letter| letter.is_ascii_lowercase())
        })
}

#[test]
fn every_failure_has_a_code_the_worker_reads() {
    let socket =
        include_str!("../../../../../../../infrastructure/platform-runtime/projection-socket.ts");
    assert!(socket.contains(r"|[a-z]{2,20}(?:-[a-z]{2,20}){1,3}(?:-\\d{3}(?:-"));
    let unanswered = |fault| Outcome::Unanswered {
        fault,
        permitted: true,
    };
    for (outcome, code) in [
        (Outcome::Answered(404), "callback-responded-404"),
        (Outcome::Answered(302), "callback-responded-302"),
        (unanswered(Fault::Refused), "destination-refused"),
        (unanswered(Fault::NoAddress), "no-usable-address"),
        (unanswered(Fault::Unsendable), "not-sendable"),
        (unanswered(Fault::Unreachable), "receiver-unreachable"),
        (unanswered(Fault::NoReply), "no-reply"),
        (Outcome::NoSecret, "no-secret"),
        (Outcome::Unchecked, "grants-unchecked"),
    ] {
        assert_eq!(outcome.code().as_deref(), Some(code));
        assert!(readable(code), "{code}");
    }
    #[cfg(feature = "native-postgres")]
    for code in [
        crate::postgres::CUT_SHORT,
        crate::postgres::TAKEN_OVER,
        crate::postgres::NOT_STORED,
    ] {
        assert!(readable(code), "{code}");
    }
    for settled in [Outcome::Answered(200), Outcome::Revoked] {
        assert_eq!(settled.code(), None);
    }
    for unread in ["refused", "No-reply", "no reply", "a-b", "no-reply-4040"] {
        assert!(!readable(unread), "{unread}");
    }
}

#[test]
fn only_a_public_host_s_address_is_public() {
    for address in [
        "1.1.1.1",
        "9.255.255.255",
        "11.0.0.0",
        "100.63.255.255",
        "100.128.0.0",
        "126.255.255.255",
        "128.0.0.0",
        "169.253.255.255",
        "172.15.255.255",
        "172.32.0.0",
        "192.0.1.0",
        "198.17.255.255",
        "198.20.0.0",
        "223.255.255.255",
        "2001:200::1",
        "2606:4700::1111",
        "3ffe::1",
    ] {
        assert!(public(address.parse().unwrap()), "{address}");
    }
    for address in [
        "0.0.0.0",
        "0.255.255.255",
        "10.0.0.1",
        "10.255.255.255",
        "100.64.0.1",
        "100.127.255.255",
        "127.0.0.1",
        "127.255.255.254",
        // Where a cloud keeps what its machines are allowed.
        "169.254.169.254",
        "172.16.0.1",
        "172.31.255.255",
        "192.0.0.8",
        "192.0.2.1",
        "192.31.196.1",
        "192.52.193.1",
        "192.88.99.1",
        "192.168.1.1",
        "192.175.48.1",
        "198.18.0.1",
        "198.19.255.255",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "239.255.255.255",
        "240.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "::7f00:1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "::ffff:1.1.1.1",
        "64:ff9b::a00:1",
        "100::1",
        "1fff:ffff::1",
        "2001::1",
        "2001:1ff::1",
        "2001:db8::1",
        "2002:a00:1::1",
        "2620:4f:8000::1",
        "3fff::1",
        "4000::1",
        "fc00::1",
        "fd12:3456::1",
        "fe80::1",
        "ff02::1",
    ] {
        assert!(!public(address.parse().unwrap()), "{address}");
    }
}

fn allows(reach: Reach, url: &str) -> bool {
    reach.allows(&Url::parse(url).unwrap())
}

#[test]
fn a_webhook_goes_to_a_public_host_over_tls_or_nowhere() {
    for url in [
        "https://agent.example.test/hooks?of=orders",
        "https://agent.example.test:8443/",
        "https://1.1.1.1/",
        "https://[2606:4700::1111]/",
        // Any port, and a fragment that says nothing.
        "https://agent.example.test:22/",
        "https://agent.example.test/#",
        // What a name stands for is asked when it is connected to.
        "https://internal.example.test/",
        "https://localhost.example.test/",
        "https://notlocalhost/",
    ] {
        assert!(allows(Reach::Public, url), "{url}");
    }
    for url in [
        "http://agent.example.test/",
        "http://localhost/",
        "ftp://agent.example.test/",
        "wss://agent.example.test/",
        "file:///etc/hosts",
        "data:text/plain,hook",
        "https://user@agent.example.test/",
        "https://user:word@agent.example.test/",
        "https://:word@agent.example.test/",
        "https://agent.example.test/#part",
        // The names every machine has for itself.
        "https://localhost/",
        "https://LOCALHOST/",
        "https://localhost./",
        "https://agent.localhost/",
        "https://agent.localhost.:8443/",
        // Every way there is to write this machine and the networks around it.
        "https://127.0.0.1/",
        "https://127.1/",
        "https://2130706433/",
        "https://0x7f000001/",
        "https://0177.0.0.1/",
        "https://%31%32%37.0.0.1/",
        "https://127.0.0.1./",
        "https://0/",
        "https://10.0.0.1/",
        "https://169.254.169.254/latest/meta-data/",
        "https://192.168.1.1/",
        "https://[::]/",
        "https://[::1]/",
        "https://[::ffff:127.0.0.1]/",
        "https://[::ffff:7f00:1]/",
        "https://[64:ff9b::a9fe:a9fe]/",
        "https://[fd00::1]/",
        "https://[fe80::1]/",
    ] {
        assert!(!allows(Reach::Public, url), "{url}");
    }
}

#[test]
fn what_reaches_this_machine_reaches_nothing_else() {
    for url in [
        "http://127.0.0.1:8080/hook",
        "https://[::1]:8080/hook",
        "http://localhost:8080/hook",
        "http://receiver.localhost:8080/hook",
        "http://127.0.0.1:6000/",
        // What any other name stands for is looked up, and it needs TLS.
        "https://receiver.example.test/",
    ] {
        assert!(allows(Reach::Loopback, url), "{url}");
    }
    for url in [
        "http://1.1.1.1/",
        "http://10.0.0.1/",
        "http://169.254.169.254/",
        "https://[2606:4700::1111]/",
        "http://user@127.0.0.1/",
        "http://127.0.0.1/#part",
        "http://receiver.example.test/",
        "ftp://127.0.0.1/",
    ] {
        assert!(!allows(Reach::Loopback, url), "{url}");
    }
    let admits = |address: &str| Reach::Loopback.admits(address.parse::<IpAddr>().unwrap());
    assert!(admits("127.0.0.1") && admits("::1"));
    assert!(!admits("1.1.1.1") && !admits("10.0.0.1") && !admits("::ffff:127.0.0.1"));
}

/// The rule is that of outbound-destination.ts, with all of its networks and no others.
#[test]
fn the_destinations_are_the_incumbent_s() {
    let networks = |family: &str| -> Vec<(IpAddr, u32)> {
        let (list, _) = DESTINATION
            .split_once(&format!(
                "specialUse.addSubnet(address, prefix, \"{family}\");"
            ))
            .unwrap();
        let list = list.rsplit("of [").next().unwrap();
        list.split("] as const")
            .next()
            .unwrap()
            .lines()
            .filter_map(|line| line.trim().strip_prefix("[\"")?.strip_suffix("],"))
            .map(|pair| {
                let (address, length) = pair.split_once("\", ").unwrap();
                (address.parse().unwrap(), length.parse().unwrap())
            })
            .collect()
    };
    let v4: Vec<_> = SPECIAL_V4
        .iter()
        .map(|(a, n)| (IpAddr::from(*a), *n))
        .collect();
    let v6: Vec<_> = SPECIAL_V6
        .iter()
        .map(|(a, n)| (IpAddr::from(*a), *n))
        .collect();
    assert_eq!((networks("ipv4"), networks("ipv6")), (v4, v6));
    let (address, length) = GLOBAL_V6;
    assert!(DESTINATION.contains(&format!(
        "globalV6.addSubnet(\"{address}\", {length}, \"ipv6\")"
    )));
    // The fourth is this machine's own.
    assert!(DESTINATION.contains("loopbackV4.addSubnet(\"127.0.0.0\", 8, \"ipv4\");"));
    assert_eq!(DESTINATION.matches(".addSubnet(").count(), 4);
    for declared in [
        "if (url.username || url.password || url.hash) return false;",
        "const name = host.toLowerCase().replace(/\\.$/, \"\");",
        "return name === \"localhost\" || name.endsWith(\".localhost\");",
        "if (!(policy.allowLoopback && policy.allowLoopbackHttp && loopback)) return false;",
        "if (loopback) return policy.allowLoopback === true;",
        "return !literal || isPublicAddress(host);",
    ] {
        assert!(DESTINATION.contains(declared), "{declared}");
    }
}

/// The words, the names and the times are the incumbent's, wherever it keeps them.
#[test]
fn the_names_are_the_incumbent_s() {
    let signing = include_str!("../../webhook-signing.ts");
    for (name, header) in [
        ("SIGNATURE", SIGNATURE),
        ("ID", ID),
        ("EVENT_TYPE", EVENT_TYPE),
    ] {
        let declared = format!("export const AGENT_WEBHOOK_{name}_HEADER = \"{header}\";");
        assert!(signing.contains(&declared), "{declared}");
    }
    assert!(signing.contains("AGENT_WEBHOOK_SIGNATURE_SCHEME_VERSION = \"v1\";"));
    assert!(signing.contains("return `${timestampSeconds}.${body}`;"));
    let unanswered = |permitted| Outcome::Unanswered {
        fault: Fault::NoReply,
        permitted,
    };
    for outcome in [
        Outcome::Revoked,
        Outcome::NoSecret,
        Outcome::Unchecked,
        unanswered(true),
        unanswered(false),
        Outcome::Unanswered {
            fault: Fault::Refused,
            permitted: true,
        },
    ] {
        let error = outcome.record(1, 8).error.unwrap();
        assert!(DISPATCHER.contains(&format!("\"{error}\"")), "{error}");
    }
    assert!(DISPATCHER.contains("`callback responded ${result.status}`"));
    assert!(OUTBOX.contains(&format!("last_error = '{UNKNOWN}'")));
    for declared in [
        "DEFAULT_RETRY_BASE_MS = 30_000;",
        "DEFAULT_RETRY_CAP_MS = 6 * 60 * 60_000;",
    ] {
        assert!(DISPATCHER.contains(declared), "{declared}");
    }
}

#[cfg(feature = "native-postgres")]
mod sending {
    use super::*;
    use crate::send::{Found, LIMIT, LookUp, Sender, Unread, Webhook, authorities};
    use std::{
        io,
        net::{Ipv4Addr, SocketAddr},
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::{Duration, SystemTime, UNIX_EPOCH},
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        sync::mpsc::{UnboundedReceiver, unbounded_channel},
    };

    const BODY: &str = "{\"order\":\"\u{e9}\"}";

    fn webhook(url: &str) -> Webhook<'_> {
        Webhook {
            url,
            id: "client_a:evt_1:ord_1",
            event_type: "ordering.order.created",
            body: BODY,
        }
    }

    /// Whether all of a request is there.
    fn whole(request: &[u8]) -> bool {
        let request = String::from_utf8_lossy(request);
        let Some((head, body)) = request.split_once("\r\n\r\n") else {
            return false;
        };
        let length = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length: "));
        body.len() == length.map_or(0, |length| length.parse().unwrap())
    }

    /// A receiver on this machine: its port, and each request it gets. It gives every one
    /// the same answer and hangs up, or without an answer keeps it waiting.
    async fn receiver(answer: Option<String>) -> (u16, UnboundedReceiver<String>) {
        receiver_at((Ipv4Addr::LOCALHOST, 0), answer).await
    }

    async fn receiver_at(
        at: (Ipv4Addr, u16),
        answer: Option<String>,
    ) -> (u16, UnboundedReceiver<String>) {
        let listener = TcpListener::bind(at).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tell, told) = unbounded_channel();
        tokio::spawn(async move {
            let mut waiting = Vec::new();
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut request = Vec::new();
                while !whole(&request) && stream.read_buf(&mut request).await.unwrap() > 0 {}
                let request = String::from_utf8_lossy(&request).into_owned();
                if tell.send(request).is_err() {
                    break;
                }
                match &answer {
                    Some(answer) => stream.write_all(answer.as_bytes()).await.unwrap(),
                    None => waiting.push(stream),
                }
            }
        });
        (port, told)
    }

    fn answer(status: u16, more: &str) -> Option<String> {
        Some(format!(
            "HTTP/1.1 {status} Told\r\ncontent-length: 0\r\n{more}\r\n"
        ))
    }

    /// Look-ups that give each of `answers` in turn, the last one for good, and how many
    /// there were.
    fn look_ups(answers: Vec<Vec<IpAddr>>) -> (LookUp, Arc<AtomicUsize>) {
        let asked = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&asked);
        let look_up = move |_: String| -> Found {
            let turn = count.fetch_add(1, Ordering::SeqCst).min(answers.len() - 1);
            let found = answers[turn].clone();
            Box::pin(async move { Ok(found) })
        };
        (Arc::new(look_up), asked)
    }

    fn ips(addresses: &[&str]) -> Vec<IpAddr> {
        addresses.iter().map(|ip| ip.parse().unwrap()).collect()
    }

    fn sender(reach: Reach, limit: Duration, look_up: &LookUp) -> Sender {
        Sender::of(reach, limit, Arc::clone(look_up), authorities()).unwrap()
    }

    /// A sender to this machine that looks up no name.
    fn here() -> Sender {
        let (look_up, _) = look_ups(vec![Vec::new()]);
        sender(Reach::Loopback, LIMIT, &look_up)
    }

    #[tokio::test]
    async fn a_webhook_goes_out_once_with_its_signature_and_nothing_else_of_ours() {
        let (port, mut told) = receiver(answer(200, "")).await;
        let url = format!("http://127.0.0.1:{port}/hooks/orders?of=a%20b");
        let before = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        assert_eq!(here().post(webhook(&url), &secret(20)).await, Ok(200));
        let request = told.recv().await.unwrap();
        let (head, body) = request.split_once("\r\n\r\n").unwrap();
        assert_eq!(body, BODY);
        let mut lines = head.lines();
        assert_eq!(lines.next(), Some("POST /hooks/orders?of=a%20b HTTP/1.1"));
        let mut headers: Vec<_> = lines.map(|line| line.split_once(": ").unwrap()).collect();
        headers.sort_unstable();
        let signed = headers.iter().find(|(name, _)| *name == SIGNATURE);
        let signed = signed.unwrap().1.to_owned();
        let seconds = signed.strip_prefix("t=").unwrap();
        let seconds: u64 = seconds.split_once(',').unwrap().0.parse().unwrap();
        assert!(seconds.abs_diff(before.as_secs()) <= 60);
        assert_eq!(signed, signature(&secret(20), BODY, seconds));
        let (host, length) = (format!("127.0.0.1:{port}"), BODY.len().to_string());
        assert_eq!(
            headers,
            [
                (EVENT_TYPE, "ordering.order.created"),
                (ID, "client_a:evt_1:ord_1"),
                (SIGNATURE, &signed),
                ("connection", "close"),
                ("content-length", &length),
                ("content-type", "application/json"),
                ("host", &host),
            ]
        );
        assert!(told.try_recv().is_err());
    }

    #[tokio::test]
    async fn an_answer_is_its_status_and_a_redirect_is_not_followed() {
        for status in [
            200, 202, 204, 299, 300, 304, 400, 401, 404, 410, 421, 429, 500, 503,
        ] {
            let (port, mut told) = receiver(answer(status, "")).await;
            let url = format!("http://127.0.0.1:{port}/");
            assert_eq!(here().post(webhook(&url), &secret(20)).await, Ok(status));
            assert!(told.recv().await.is_some() && told.try_recv().is_err());
        }
        let (elsewhere, mut followed) = receiver(answer(200, "")).await;
        for status in [301, 302, 303, 307, 308] {
            let to = format!("location: http://127.0.0.1:{elsewhere}/\r\n");
            let (port, mut told) = receiver(answer(status, &to)).await;
            let url = format!("http://127.0.0.1:{port}/");
            assert_eq!(
                here().post(webhook(&url), &secret(20)).await,
                Ok(status),
                "{status}"
            );
            assert!(told.recv().await.is_some() && told.try_recv().is_err());
        }
        assert!(followed.try_recv().is_err());
    }

    #[tokio::test]
    async fn no_answer_is_told_apart_from_no_receiver() {
        // Hangs up, or says what is no answer.
        for said in ["", "nonsense\r\n\r\n", "HTTP/1.1 200"] {
            let (port, mut told) = receiver(Some(said.into())).await;
            let url = format!("http://127.0.0.1:{port}/");
            assert_eq!(
                here().post(webhook(&url), &secret(20)).await,
                Err(Fault::NoReply),
                "{said}"
            );
            // Never sent a second time, though the connection broke.
            assert!(told.recv().await.is_some() && told.try_recv().is_err());
        }
        let (port, mut told) = receiver(None).await;
        let (look_up, _) = look_ups(vec![Vec::new()]);
        let hasty = sender(Reach::Loopback, Duration::from_millis(300), &look_up);
        let url = format!("http://127.0.0.1:{port}/");
        assert_eq!(
            hasty.post(webhook(&url), &secret(20)).await,
            Err(Fault::NoReply)
        );
        assert!(told.recv().await.is_some() && told.try_recv().is_err());
        let closed = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let url = format!("http://{}/", closed.local_addr().unwrap());
        drop(closed);
        assert_eq!(
            here().post(webhook(&url), &secret(20)).await,
            Err(Fault::Unreachable)
        );
    }

    #[tokio::test]
    async fn a_name_is_looked_up_once_for_each_webhook_and_connected_to_only_there() {
        let (port, mut told) = receiver(answer(200, "")).await;
        let url = format!("http://receiver.localhost:{port}/");
        // It stands for another host a moment later, as a name does that is up to no good.
        let answers = vec![ips(&["127.0.0.1"]), ips(&["127.0.0.1", "10.0.0.1"])];
        let (look_up, asked) = look_ups(answers);
        let sender = sender(Reach::Loopback, LIMIT, &look_up);
        assert_eq!(sender.post(webhook(&url), &secret(20)).await, Ok(200));
        assert!(
            told.recv()
                .await
                .unwrap()
                .contains(&format!("\r\nhost: receiver.localhost:{port}\r\n"))
        );
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        assert_eq!(
            sender.post(webhook(&url), &secret(20)).await,
            Err(Fault::NoAddress)
        );
        assert_eq!(asked.load(Ordering::SeqCst), 2);
        // An address is not looked up.
        let url = format!("http://127.0.0.1:{port}/");
        assert_eq!(sender.post(webhook(&url), &secret(20)).await, Ok(200));
        assert_eq!(asked.load(Ordering::SeqCst), 2);
        assert!(told.recv().await.is_some() && told.try_recv().is_err());
    }

    /// Asked by itself, so that not even a mistake connects to anybody.
    #[tokio::test]
    async fn one_address_that_is_not_public_refuses_a_name() {
        let url = Url::parse("https://receiver.example.test:8443/").unwrap();
        let found = async |reach: Reach, addresses: &[&str]| {
            let (look_up, _) = look_ups(vec![ips(addresses)]);
            let found = sender(reach, LIMIT, &look_up).addresses(&url).await?;
            assert!(found.iter().all(|address| address.port() == 8443));
            Some(found.iter().map(SocketAddr::ip).collect::<Vec<_>>())
        };
        let public = ["1.1.1.1", "2606:4700::1111"];
        assert_eq!(found(Reach::Public, &public).await, Some(ips(&public)));
        for private in ["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1", "fd00::1"] {
            for addresses in [&[private][..], &["1.1.1.1", private], &[private, "1.1.1.1"]] {
                assert_eq!(found(Reach::Public, addresses).await, None, "{addresses:?}");
            }
        }
        let here = ["127.0.0.1", "::1"];
        assert_eq!(found(Reach::Loopback, &here).await, Some(ips(&here)));
        assert_eq!(
            found(Reach::Loopback, &["127.0.0.1", "1.1.1.1"]).await,
            None
        );
    }

    #[tokio::test]
    async fn a_name_without_an_address_in_time_gets_nothing() {
        let failed: LookUp = Arc::new(|_| Box::pin(async { Err(io::Error::other("no such")) }));
        let endless: LookUp = Arc::new(|_| Box::pin(std::future::pending()));
        let (empty, _) = look_ups(vec![Vec::new()]);
        for look_up in [failed, endless, empty] {
            let hasty = sender(Reach::Public, Duration::from_millis(100), &look_up);
            assert_eq!(
                hasty
                    .post(webhook("https://receiver.example.test/"), &secret(20))
                    .await,
                Err(Fault::NoAddress)
            );
        }
    }

    #[tokio::test]
    async fn the_next_address_is_tried_only_while_there_is_no_connection() {
        const OTHER: Ipv4Addr = Ipv4Addr::new(127, 0, 0, 2);
        let (port, mut told) = receiver(answer(200, "")).await;
        let (look_up, asked) = look_ups(vec![ips(&["127.0.0.2", "127.0.0.1"])]);
        let sender = sender(Reach::Loopback, Duration::from_secs(2), &look_up);
        let url = format!("http://receiver.localhost:{port}/");
        // Nobody is at the first.
        assert_eq!(sender.post(webhook(&url), &secret(20)).await, Ok(200));
        assert!(told.recv().await.is_some());
        // Somebody is, and what they make of it counts.
        for (said, expected) in [
            (answer(503, ""), Ok(503)),
            (Some(String::new()), Err(Fault::NoReply)),
        ] {
            let (_, mut first) = receiver_at((OTHER, port), said).await;
            assert_eq!(sender.post(webhook(&url), &secret(20)).await, expected);
            assert!(first.recv().await.is_some() && first.try_recv().is_err());
            first.close();
            // The receiver ends with the next that calls, which frees the port.
            let _ = tokio::net::TcpStream::connect((OTHER, port)).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(told.try_recv().is_err());
        assert_eq!(asked.load(Ordering::SeqCst), 3);
        // Nor is there another try once a connection is not that host's.
        let listener = TcpListener::bind((OTHER, port)).await.unwrap();
        let hangs_up = tokio::spawn(async move { drop(listener.accept().await.unwrap()) });
        let url = format!("https://receiver.example.test:{port}/");
        assert_eq!(
            sender.post(webhook(&url), &secret(20)).await,
            Err(Fault::Unreachable)
        );
        hangs_up.await.unwrap();
        assert!(told.try_recv().is_err());
    }

    /// Only Linux leaves a caller waiting whose turn never comes.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_address_that_never_answers_leaves_time_for_the_next() {
        use tokio::{
            net::{TcpSocket, TcpStream},
            task::JoinSet,
        };
        let (port, mut told) = receiver(answer(200, "")).await;
        let silent = TcpSocket::new_v4().unwrap();
        let at = SocketAddr::from(([127, 0, 0, 2], port));
        silent.bind(at).unwrap();
        let _silent = silent.listen(0).unwrap();
        let mut waiting = JoinSet::new();
        for _ in 0..4 {
            waiting.spawn(TcpStream::connect(at));
        }
        let mut taken = Vec::new();
        while let Ok(Some(one)) =
            tokio::time::timeout(Duration::from_millis(200), waiting.join_next()).await
        {
            taken.push(one);
        }
        assert!(!waiting.is_empty());
        let (look_up, _) = look_ups(vec![ips(&["127.0.0.2", "127.0.0.1"])]);
        let sender = sender(Reach::Loopback, Duration::from_secs(1), &look_up);
        let url = format!("http://receiver.localhost:{port}/");
        let began = std::time::Instant::now();
        assert_eq!(sender.post(webhook(&url), &secret(20)).await, Ok(200));
        assert!(began.elapsed() >= Duration::from_millis(450));
        assert!(told.recv().await.is_some() && told.try_recv().is_err());
    }

    #[tokio::test]
    async fn nothing_is_sent_to_a_destination_that_is_refused() {
        let (port, mut told) = receiver(answer(200, "")).await;
        let (look_up, asked) = look_ups(vec![ips(&["127.0.0.1"])]);
        let public = sender(Reach::Public, LIMIT, &look_up);
        let nothing = async |sender: &Sender, webhook: Webhook<'_>, why: Fault| {
            let came = sender.post(webhook, &secret(20)).await;
            assert_eq!(came, Err(why), "{}", webhook.url);
        };
        // The name is public's to look at, and what it stands for is this machine.
        let url = format!("https://receiver.example.test:{port}/");
        nothing(&public, webhook(&url), Fault::NoAddress).await;
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        for url in [
            format!("http://receiver.example.test:{port}/"),
            format!("https://receiver.localhost:{port}/"),
            format!("https://127.0.0.1:{port}/"),
            format!("https://2130706433:{port}/"),
            format!("https://[::ffff:127.0.0.1]:{port}/"),
            format!("https://user:word@receiver.example.test:{port}/"),
            format!("https://receiver.example.test:{port}/#part"),
            "https://".into(),
            "/hooks".into(),
            String::new(),
        ] {
            nothing(&public, webhook(&url), Fault::Refused).await;
        }
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        // Nor what no header can carry.
        let url = format!("http://127.0.0.1:{port}/");
        for text in ["a\r\nx-other: b", "a\nb", "a\0b"] {
            let id = Webhook {
                id: text,
                ..webhook(&url)
            };
            let event_type = Webhook {
                event_type: text,
                ..webhook(&url)
            };
            for unsendable in [id, event_type] {
                nothing(&here(), unsendable, Fault::Unsendable).await;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(told.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_document_is_read_once_when_it_is_a_success_and_no_longer_than_it_may_be() {
        let told = |status: u16, body: &str| {
            let length = body.len();
            let head = format!("HTTP/1.1 {status} Told\r\nlocation: /other\r\n");
            Some(format!("{head}content-length: {length}\r\n\r\n{body}"))
        };
        for (status, body, most, expected) in [
            (200, "{}", 2, Some("{}")),
            (203, "", 2, Some("")),
            (200, "{ }", 2, None),
            (302, "{}", 2, None),
            (404, "{}", 2, None),
            (500, "{}", 2, None),
        ] {
            let (port, mut asked) = receiver(told(status, body)).await;
            let url = format!("http://127.0.0.1:{port}/agent.json?of=a%20b");
            let read = here().read(&url, LIMIT, most).await;
            assert_eq!(read.as_deref(), expected.map(str::as_bytes), "{status}");
            let request = asked.recv().await.unwrap();
            let mut lines: Vec<&str> = request.trim_end().lines().collect();
            lines[1..].sort_unstable();
            let host = format!("host: 127.0.0.1:{port}");
            assert_eq!(
                lines,
                [
                    "GET /agent.json?of=a%20b HTTP/1.1",
                    "accept: application/json",
                    "connection: close",
                    &host,
                ]
            );
            assert!(asked.try_recv().is_err());
        }
        // One that tells its length only by its end.
        let endless = Some(format!("HTTP/1.1 200 Told\r\n\r\n{}", "x".repeat(100)));
        let (port, _asked) = receiver(endless).await;
        let url = format!("http://127.0.0.1:{port}/");
        assert_eq!(here().read(&url, LIMIT, 99).await, None);
        assert!(here().read(&url, LIMIT, 100).await.is_some());
    }

    /// What became of an address, with and without the reason.
    async fn unread(sender: &Sender, url: &str, limit: Duration) -> Unread {
        assert_eq!(sender.read(url, limit, 2).await, None);
        match sender.find(url, limit).await {
            Ok(found) => found.read(2).await.unwrap_err(),
            Err(why) => why,
        }
    }

    #[tokio::test]
    async fn it_is_said_why_a_document_was_not_read() {
        let whole = "HTTP/1.1 200 Told\r\ncontent-length: 3\r\n\r\n{ }";
        let cut = "HTTP/1.1 200 Told\r\ncontent-length: 2\r\n\r\n{";
        let moved = "HTTP/1.1 302 Told\r\nlocation: /other\r\ncontent-length: 3\r\n\r\n{ }";
        for (told, expected) in [
            (whole, Unread::TooLong),
            (cut, Unread::Unreachable),
            (moved, Unread::Unreachable),
        ] {
            let (port, _asked) = receiver(Some(told.into())).await;
            let url = format!("http://127.0.0.1:{port}/");
            assert_eq!(unread(&here(), &url, LIMIT).await, expected, "{told}");
        }
        let (port, _asked) = receiver(None).await;
        let url = format!("http://127.0.0.1:{port}/");
        let soon = Duration::from_millis(50);
        assert_eq!(unread(&here(), &url, soon).await, Unread::Unreachable);

        // A name without an address, with one that is not public, and one nobody answers for in time.
        for (answers, expected) in [
            (vec![], Unread::Refused),
            (ips(&["8.8.8.8", "10.0.0.1"]), Unread::Refused),
        ] {
            let (look_up, asked) = look_ups(vec![answers.clone(), answers]);
            let public = sender(Reach::Public, LIMIT, &look_up);
            let url = "https://agent.example.test/";
            assert_eq!(unread(&public, url, LIMIT).await, expected);
            assert_eq!(asked.load(Ordering::SeqCst), 2);
        }
        let never: LookUp = Arc::new(|_| Box::pin(std::future::pending()));
        let public = sender(Reach::Public, LIMIT, &never);
        let url = "https://agent.example.test/";
        assert_eq!(unread(&public, url, soon).await, Unread::Unreachable);
    }

    #[tokio::test]
    async fn a_document_is_not_waited_for_and_not_read_from_this_machine() {
        let (port, _asked) = receiver(None).await;
        let url = format!("http://127.0.0.1:{port}/");
        let limit = Duration::from_millis(50);
        assert_eq!(here().read(&url, limit, 100).await, None);

        let (port, mut asked) = receiver(answer(200, "")).await;
        let (look_up, _) = look_ups(vec![ips(&["127.0.0.1"])]);
        let public = sender(Reach::Public, LIMIT, &look_up);
        for url in [
            format!("https://agent.example.test:{port}/"),
            format!("https://127.0.0.1:{port}/"),
            format!("http://agent.example.test:{port}/"),
            "agent.json".into(),
        ] {
            assert_eq!(public.read(&url, LIMIT, 100).await, None, "{url}");
        }
        assert!(asked.try_recv().is_err());
    }

    /// Outside of tests there is one sender, and it reaches public hosts alone.
    #[tokio::test]
    async fn the_sender_of_a_worker_does_not_reach_this_machine() {
        let sender = Sender::new().unwrap();
        let (port, mut told) = receiver(answer(200, "")).await;
        for host in ["localhost", "127.0.0.1", "[::1]"] {
            for scheme in ["http", "https"] {
                let url = format!("{scheme}://{host}:{port}/");
                assert_eq!(
                    sender.post(webhook(&url), &secret(20)).await,
                    Err(Fault::Refused),
                    "{url}"
                );
            }
        }
        assert!(told.try_recv().is_err());
    }

    #[test]
    fn a_send_takes_as_long_as_the_incumbent_lets_it() {
        assert_eq!(LIMIT, Duration::from_secs(10));
        assert!(DISPATCHER.contains("const DEFAULT_SEND_TIMEOUT_MS = 10_000;"));
        for declared in [
            "const connectTimeoutMs = last ? null : (deadline - performance.now()) / 2;",
            "if (!addresses.length) return { refused: \"destination\", retry: true };",
            "if (!url || !acceptsOutboundUrl(url, policy)) return { refused: \"destination\", retry: false };",
        ] {
            assert!(DISPATCHER.contains(declared), "{declared}");
        }
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use super::{DISPATCHER, OUTBOX, UNKNOWN};
    use crate::postgres::*;

    /// The text on one line, without the casts that say what a parameter is.
    fn plain(sql: &str) -> String {
        let sql = sql
            .replace("${tableName}", "identity_agent_webhook_deliveries")
            .replace("::text::timestamptz", "")
            .replace("::timestamptz", "");
        sql.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    fn holds(source: &str, sql: &str) {
        let sql = plain(sql);
        assert!(plain(source).contains(&sql), "{sql}");
    }

    #[test]
    fn the_statements_are_the_incumbent_s() {
        let (exhausted, ended) = END.split_once("UPDATE identity_").unwrap();
        holds(OUTBOX, exhausted);
        let ended = format!("UPDATE identity_{ended}").replace("$3", &format!("'{UNKNOWN}'"));
        holds(OUTBOX, &ended);
        // It takes up one at a time, not from a platform that did not answer, and gets the
        // secret with it.
        let due = "SELECT outbox_id FROM ${tableName} WHERE ( (status = 'pending' AND next_attempt_at <= $1 AND attempt_count < max_attempts) OR (status = 'sending' AND claimed_until <= $1 AND attempt_count < max_attempts) )";
        let first = "ORDER BY next_attempt_at ASC, outbox_id ASC LIMIT";
        let taken = "FOR UPDATE SKIP LOCKED ) UPDATE ${tableName} AS outbox SET status = 'sending', claim_owner_id = $3, claimed_until = $4, updated_at = $1 FROM claimable WHERE outbox.outbox_id = claimable.outbox_id RETURNING";
        // The attempt begins with the claim, and is counted in the same statement.
        let count = " attempt_count = outbox.attempt_count + 1,";
        assert_eq!(plain(CLAIM).matches(count).count(), 1);
        let claimed = plain(CLAIM).replace(count, "");
        for sql in [due, first, taken] {
            holds(OUTBOX, sql);
            holds(&claimed, sql);
        }
        holds(
            OUTBOX,
            "SET attempt_count = attempt_count + 1, claimed_until = $4, updated_at = $1 WHERE delivery_id = $2 AND claim_owner_id = $3 AND status = 'sending' AND attempt_count < max_attempts RETURNING attempt_count",
        );
        let registration = include_str!("../../agent-webhook-registration.ts");
        let secret = "SELECT webhook_signing_secret FROM identity_ucp_oauth_clients";
        holds(registration, secret);
        holds(CLAIM, secret);
        // What came of an attempt is stored for that attempt alone.
        for (mark, attempt) in [
            (MARK_SENT, " AND attempt_count = $5"),
            (MARK_FAILED, " AND attempt_count = $8"),
        ] {
            assert_eq!(mark.matches(attempt).count(), 1);
            holds(OUTBOX, &mark.replace(attempt, ""));
        }
        let owner =
            include_str!("../../../../../../identity/features/agent-grants/api/revocation.ts");
        holds(owner, ACTIVE);
    }

    #[test]
    fn the_schedule_is_the_incumbent_s_and_every_context_has_its_own_name() {
        let schedule = WebhookDispatch::SCHEDULE;
        assert!(schedule.valid());
        let worker = include_str!("../../../../runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("name: \"{}\",", schedule.name)));
        assert!(worker.contains("claimOwnerId: `${input.workerId}:auth-agent-webhooks`,"));
        assert!(!FURTHER.contains(&schedule.target));
        assert_eq!((BATCH, CLAIM_MS), (25, 60_000));
        for declared in ["DEFAULT_BATCH_SIZE = 25;", "DEFAULT_CLAIM_TTL_MS = 60_000;"] {
            assert!(DISPATCHER.contains(declared), "{declared}");
        }
    }
}
