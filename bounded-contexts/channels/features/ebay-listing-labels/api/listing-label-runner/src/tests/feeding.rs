//! One step at a time with a stand-in for eBay, as `feed.test.ts` has them.
use super::{FEED_TS, flat};
use crate::feed::{Asking, CALLING, Failed, Step};
use chase_sets_channels_ebay::{Ebay, Environment};
use serde_json::json;
use std::{future::pending, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::Instant,
};

/// What `work` comes to where eBay answers with this, and what it was asked. None says
/// nothing, and leaves the connection open.
async fn with<T>(
    reply: Option<&str>,
    within: Duration,
    work: impl AsyncFnOnce(Asking<'_>) -> T,
) -> (T, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let ebay = Ebay::read(Environment::Sandbox, Some("i"), Some("s"), Some("r"), false);
    let ebay = ebay.unwrap().unwrap().at(&base).unwrap();
    let asking = Asking {
        ebay: &ebay,
        token: "synthetic",
        until: Instant::now() + within,
    };
    let mut asked = Vec::new();
    let serve = async {
        let (mut stream, _) = listener.accept().await.unwrap();
        while stream.read_buf(&mut asked).await.unwrap_or(0) > 0 {
            let text = String::from_utf8_lossy(&asked);
            let Some((head, body)) = text.split_once("\r\n\r\n") else {
                continue;
            };
            let length = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "));
            if length.map_or(0, |length| length.parse().unwrap()) == body.len() {
                break;
            }
        }
        if let Some(reply) = reply {
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
        pending::<()>().await;
        drop(stream);
    };
    let came = tokio::select! {
        came = work(asking) => came,
        () = serve => unreachable!("it never ends"),
    };
    (came, String::from_utf8(asked).unwrap())
}

const LONG: Duration = Duration::from_secs(10);

fn answer(status: u16, head: &str, body: &str) -> String {
    let length = body.len();
    format!(
        "HTTP/1.1 {status} A\r\nConnection: close\r\n{head}Content-Length: {length}\r\n\r\n{body}"
    )
}

fn failed(step: Step, refused: bool, status: Option<u16>, ids: &[i64]) -> Failed {
    Failed {
        step,
        refused,
        status,
        ids: ids.to_vec(),
    }
}

fn refusal(status: u16) -> String {
    let body = json!({ "errors": [{ "errorId": 160_018, "message": "synthetic words" }] });
    answer(status, "", &body.to_string())
}

#[tokio::test]
async fn a_task_is_named_by_the_end_of_the_address_ebay_gives() {
    let most = "a".repeat(64);
    let more = "a".repeat(65);
    for (location, task) in [
        (
            "https://api.sandbox.ebay.com/sell/feed/v1/task/task-10-20000000",
            Some("task-10-20000000"),
        ),
        ("https://elsewhere.example/task/7/", Some("7")),
        (&format!("/task/{most}"), Some(most.as_str())),
        (&format!("/task/{more}"), None),
        ("https://api.sandbox.ebay.com/sell/feed/v1/task", None),
        ("/task/a b", None),
        ("/task/a//", None),
        ("/tasks/7", None),
        ("", None),
    ] {
        let reply = answer(202, &format!("Location: {location}\r\n"), "ignored");
        let (made, asked) = with(Some(&reply), LONG, async |ebay| ebay.create().await).await;
        let expected = task.map(str::to_owned);
        assert_eq!(
            made,
            expected.ok_or(failed(Step::Create, false, Some(202), &[])),
            "{location}"
        );
        let body = r#"{"feedType":"LMS_REVISE_FIXED_PRICE_ITEM","schemaVersion":"1235"}"#;
        assert!(asked.ends_with(body), "{asked}");
    }
    let without = answer(202, "", "");
    let (made, _) = with(Some(&without), LONG, async |ebay| ebay.create().await).await;
    assert_eq!(made, Err(failed(Step::Create, false, Some(202), &[])));
}

#[tokio::test]
async fn a_refusal_is_told_from_an_answer_that_says_nothing() {
    let upload = async |reply: Option<&str>, within| {
        let (came, asked) = with(reply, within, async |ebay| {
            ebay.upload("task-1", "<file/>").await
        })
        .await;
        assert!(asked.starts_with("POST /sell/feed/v1/task/task-1/upload_file "));
        assert!(asked.contains("filename=\"chase-sets-labels.xml\""));
        came
    };
    assert_eq!(upload(Some(&answer(200, "", "")), LONG).await, Ok(()));
    for (status, refused) in [
        (400, true),
        (403, true),
        (404, true),
        (401, false),
        (408, false),
        (409, false),
        (425, false),
        (429, false),
        (500, false),
        (503, false),
    ] {
        let expected = failed(Step::Upload, refused, Some(status), &[160_018]);
        let came = upload(Some(&refusal(status)), LONG).await;
        assert_eq!(came, Err(expected), "{status}");
    }
    let unread = answer(502, "", "<html>synthetic words</html>");
    let expected = failed(Step::Upload, false, Some(502), &[]);
    assert_eq!(upload(Some(&unread), LONG).await, Err(expected));
    let nothing = Err(failed(Step::Upload, false, None, &[]));
    // Where it points is never asked, whatever it says about the file.
    let elsewhere = answer(307, "Location: http://127.0.0.1:1/\r\n", "");
    for reply in ["", &elsewhere] {
        assert_eq!(upload(Some(reply), LONG).await, nothing);
    }
    assert_eq!(upload(None, Duration::from_millis(100)).await, nothing);
}

#[tokio::test]
async fn only_ebays_own_numbers_are_kept_of_a_refusal() {
    let errors = json!([
        { "errorId": -1 }, { "errorId": 1.5 }, { "errorId": "2" }, null, { "errorId": 9_007_199_254_740_991_i64 },
        { "errorId": 6 },
    ]);
    let said = json!({ "errors": errors }).to_string();
    let padded = said.clone() + &" ".repeat(65_537 - said.len());
    for (body, ids) in [
        (said.as_str(), vec![-1, 9_007_199_254_740_991]),
        (&padded, vec![]),
        ("[]", vec![]),
        ("null", vec![]),
    ] {
        let reply = answer(400, "", body);
        let (came, _) = with(Some(&reply), LONG, async |ebay| ebay.status("7").await).await;
        assert_eq!(came, Err(failed(Step::Status, true, Some(400), &ids)));
    }
}

#[tokio::test]
async fn a_task_stands_where_ebay_says_in_one_word() {
    let read = async |body: &str| {
        let reply = answer(200, "", body);
        let (came, asked) =
            with(Some(&reply), LONG, async |ebay| ebay.status("task-1").await).await;
        assert!(asked.starts_with("GET /sell/feed/v1/task/task-1 "));
        came
    };
    for body in [
        r#"{"taskId":"task-1","status":"IN_PROCESS","feedType":"X"}"#,
        r#"{"status":"IN_PROCESS"}"#,
    ] {
        assert_eq!(read(body).await.as_deref(), Ok("IN_PROCESS"));
    }
    let long = format!(r#"{{"status":"{}"}}"#, "A".repeat(41));
    for body in [
        "{}",
        r#"{"status":1}"#,
        r#"{"status":"synthetic words"}"#,
        r#"{"status":""}"#,
        r#"{"status":"QUEUED","taskId":"task-2"}"#,
        r#"{"status":"QUEUED","taskId":null}"#,
        "[]",
        "synthetic words",
        &long,
    ] {
        let expected = failed(Step::Status, false, Some(200), &[]);
        assert_eq!(read(body).await, Err(expected), "{body}");
    }
}

#[tokio::test]
async fn a_result_file_has_a_most_and_an_end() {
    let read = async |reply: &str, within| {
        let (came, asked) = with(Some(reply), within, async |ebay| {
            ebay.result("task-1").await
        })
        .await;
        assert!(asked.starts_with("GET /sell/feed/v1/task/task-1/download_result_file "));
        came
    };
    let file = answer(200, "", "<results/>");
    assert_eq!(read(&file, LONG).await.as_deref(), Ok(&b"<results/>"[..]));
    let huge = answer(200, "", &" ".repeat(crate::file::MOST + 1));
    let expected = failed(Step::Result, true, Some(200), &[]);
    assert_eq!(read(&huge, LONG).await, Err(expected));
    let cut = "HTTP/1.1 200 A\r\nContent-Length: 50\r\n\r\n<results/>";
    let expected = failed(Step::Result, false, Some(200), &[]);
    assert_eq!(read(cut, LONG).await, Err(expected));
}

#[test]
fn a_step_takes_as_long_as_the_incumbent_lets_it() {
    assert_eq!(CALLING, Duration::from_secs(20));
    assert!(
        flat(FEED_TS).contains("const callMs = 20_000; const maximumFileBytes = 8 * 1024 * 1024;")
    );
    assert_eq!(crate::file::MOST, 8 * 1024 * 1024);
}
