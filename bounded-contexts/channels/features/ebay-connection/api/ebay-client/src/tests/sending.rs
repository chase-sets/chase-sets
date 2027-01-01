//! What `Ebay::send` asks and how it takes eBay's answer.
use super::*;
use std::time::Duration;
use tokio::net::TcpStream;

const PUBLICATION_TS: &str = include_str!("../../../../../ebay-publication/api/provider.ts");
const PATH: &str = "/sell/inventory/v1/offer/9%2F0?sku=a+b";
/// In another order than serde_json would write it.
const BODY: &str = r#"{"b":1,"a":"\u00e9"}"#;

#[tokio::test]
async fn a_call_is_sent_with_the_incumbent_request() {
    let written = |length: &'static str| {
        let kind = "content-type: application/json";
        vec![kind, "content-language: en-US", length]
    };
    for (call, method, body, more) in [
        (Call::Get, "GET", "", vec![]),
        (Call::Post(None), "POST", "", vec!["content-length: 0"]),
        (
            Call::Post(Some(BODY.into())),
            "POST",
            BODY,
            written("content-length: 20"),
        ),
        (
            Call::Put(BODY.into()),
            "PUT",
            BODY,
            written("content-length: 20"),
        ),
    ] {
        let (ebay, listener) = stand_in().await;
        let replies = [Some((200, "{}"))];
        let (answered, requests) = tokio::join!(
            ebay.send(call, PATH, "synthetic-access"),
            answer(listener, &replies)
        );
        assert!(answered.unwrap().ok());
        let (head, sent) = requests[0].split_once("\r\n\r\n").unwrap();
        assert_eq!(sent, body);
        let (first, headers) = head.split_once("\r\n").unwrap();
        assert_eq!(first, format!("{method} {PATH} HTTP/1.1"));
        let mut headers: Vec<_> = headers
            .lines()
            .filter(|h| !h.starts_with("host: "))
            .collect();
        let mut expected = more;
        expected.push("authorization: Bearer synthetic-access");
        expected.push("accept: application/json");
        expected.push("accept-language: en-US");
        headers.sort_unstable();
        expected.sort_unstable();
        assert_eq!(headers, expected, "{method}");
    }
    let incumbent = flat(PUBLICATION_TS);
    for rule in [
        "const callMs = 15_000; const maximumBytes = 256 * 1024;",
        "{ method, signal: AbortSignal.timeout(callMs), redirect: \"error\", cache: \"no-store\", headers: { authorization: `Bearer ${grant.accessToken}`, accept: \"application/json\", ...(body ? { \"content-type\": \"application/json\", \"content-language\": \"en-US\" } : {}), }, ...(body ? { body: JSON.stringify(body) } : {}), }); } catch { throw new EbayPublicationRefusal(\"provider-unavailable\"); }",
        "if (method === \"PUT\" && response.ok) { await response.body?.cancel().catch(() => undefined); return {}; }",
        "answer = await readEbayProviderJson(response, maximumBytes, true); } catch {",
        "throw new EbayPublicationRefusal(response.ok ? \"provider-unavailable\" : refusal(response.status, null)); }",
        "if (!response.ok) { const { errors } = record(answer); throw new EbayPublicationRefusal(refusal(response.status, errors), explanation(errors)); } return record(answer);",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
    assert_eq!((CALLING.as_millis(), provider::CALLED), (15_000, 262_144));
}

/// What was refused, and what is no number of eBay's.
const REFUSED: &str = r#"{"errors":[{"errorId":25713,"message":"private"},{"errorId":2.5001e4},{"errorId":"25002"},{"errorId":2.5},{},7]}"#;

#[tokio::test]
async fn an_answer_is_told_from_none_and_asked_for_once() {
    let padded = |length: usize| format!("{{}}{}", " ".repeat(length - 2));
    let (longest, longer) = (padded(262_144), padded(262_145));
    let part = r#"{"responses":[],"errors":[{"errorId":25002}]}"#;
    let get = || Call::Get;
    let put = || Call::Put(BODY.into());
    let post = || Call::Post(None);
    let said = |text: &str| serde_json::from_str::<Value>(text).unwrap();
    let nothing = |status: u16| Some((status, vec![], Value::Null));
    for (call, reply, told) in [
        (get(), Some((200, "{}")), Some((200, vec![], json!({})))),
        (
            get(),
            Some((200, longest.as_str())),
            Some((200, vec![], json!({}))),
        ),
        (
            post(),
            Some((207, part)),
            Some((207, vec![25002], said(part))),
        ),
        // What eBay did is not known.
        (get(), Some((200, longer.as_str())), None),
        (post(), Some((200, "")), None),
        (post(), Some((204, "")), None),
        (post(), Some((200, "<html>")), None),
        (post(), None, None),
        (put(), None, None),
        (post(), Some((301, "{}")), None),
        (put(), Some((302, "{}")), None),
        (post(), Some((303, "{}")), None),
        (put(), Some((307, "{}")), None),
        (get(), Some((308, "{}")), None),
        // What it stored it does not repeat.
        (put(), Some((200, "<html>")), nothing(200)),
        (put(), Some((201, "{}")), nothing(201)),
        (put(), Some((204, "")), nothing(204)),
        // It did not do it, whether or not it says why.
        (get(), Some((304, "")), nothing(304)),
        (
            put(),
            Some((400, REFUSED)),
            Some((400, vec![25713, 25001], Value::Null)),
        ),
        (post(), Some((400, longer.as_str())), nothing(400)),
        (post(), Some((400, "<html>")), nothing(400)),
        (get(), Some((401, "")), nothing(401)),
        (get(), Some((404, "[]")), nothing(404)),
        (post(), Some((429, "")), nothing(429)),
        (post(), Some((503, "")), nothing(503)),
    ] {
        let (ebay, listener) = stand_in().await;
        let again = [reply, Some((200, r#"{"again":true}"#))];
        let answered = tokio::select! {
            answered = ebay.send(call, PATH, "t") => answered,
            _ = answer(listener, &again) => panic!("asked twice"),
        };
        let answered = answered.map(|a| (a.status, a.ids, a.body));
        assert_eq!(answered, told, "{:?}", reply.map(|(status, _)| status));
    }
}

/// Reads a request, says so much and then no more.
async fn say(stream: &mut TcpStream, text: &str) {
    let mut request = Vec::new();
    while !whole(&request) {
        assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
    }
    stream.write_all(text.as_bytes()).await.unwrap();
}

#[tokio::test]
async fn a_call_that_is_cut_off_or_takes_too_long_ends_with_what_is_known() {
    let begun = |status: u16| format!("HTTP/1.1 {status} A\r\nContent-Length: 99\r\n\r\n{{");
    for (text, told) in [
        (String::new(), Err(None)),
        ("HTTP/1.1 200".to_owned(), Err(None)),
        (begun(200), Err(Some(200))),
        (begun(400), Ok(400)),
    ] {
        for hangs_up in [true, false] {
            let (ebay, listener) = stand_in().await;
            let ask = ebay.ask_within(Duration::from_millis(200), Call::Post(None), PATH, "t");
            let serve = async {
                let (mut stream, _) = listener.accept().await.unwrap();
                say(&mut stream, &text).await;
                if hangs_up {
                    let _ = stream.shutdown().await;
                }
                // Until the call is over.
                let _ = stream.read(&mut [0]).await;
            };
            let (answered, ()) = tokio::join!(ask, serve);
            assert_eq!(answered.map(|a| a.status), told, "{text} {hangs_up}");
        }
    }
}

#[test]
fn what_ebay_says_of_a_refusal_is_for_the_seller_alone() {
    let refused = |errors: Value| Answered::read(400, json!({ "errors": errors }));
    let a = |length: usize| "a".repeat(length);
    for (errors, said) in [
        (
            json!([{ "longMessage": "long", "message": "short" }]),
            Some("long".to_owned()),
        ),
        (
            json!([{ "longMessage": "", "message": "short" }]),
            Some("short".to_owned()),
        ),
        (
            json!([{ "longMessage": 7, "message": "short" }]),
            Some("short".to_owned()),
        ),
        (json!([{ "message": "" }, { "message": "second" }]), None),
        (json!([7]), None),
        (json!([]), None),
        (json!({ "message": "a" }), None),
        (json!(null), None),
        (json!([{ "message": a(501) }]), Some(a(500))),
        // A character of two units, of which one is left.
        (
            json!([{ "message": format!("{}\u{1f0cf}", a(499)) }]),
            Some(format!("{}\u{fffd}", a(499))),
        ),
    ] {
        assert_eq!(refused(errors).explanation(), said.as_deref());
    }
    assert!(Answered::read(400, json!([])).explanation().is_none());
    let answered = refused(json!([{ "errorId": 25713, "message": "private" }]));
    assert_eq!(answered.explanation(), Some("private"));
    assert_eq!(
        format!("{answered:?}"),
        "Answered { status: 400, ids: [25713], .. }"
    );
    let part = json!({ "errors": [{ "errorId": 25002, "message": "private" }] });
    let answered = Answered::read(207, part);
    assert!(answered.ok() && answered.explanation().is_none());
    assert_eq!(
        format!("{answered:?}"),
        "Answered { status: 207, ids: [25002], .. }"
    );

    let incumbent = flat(PUBLICATION_TS);
    for rule in [
        "const text = (value: unknown) => (typeof value === \"string\" && value.length ? value : null);",
        "const ids = Array.isArray(errors) ? errors.map((error) => record(error).errorId) : [];",
        "const [first] = Array.isArray(errors) ? errors.map(record) : []; return (text(first?.longMessage) ?? text(first?.message))?.slice(0, 500) ?? null;",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
}
