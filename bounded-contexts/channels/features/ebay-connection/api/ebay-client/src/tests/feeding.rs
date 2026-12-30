//! What `Ebay::feed` asks, and an answer's address and bytes.
use super::*;

const FEED_TS: &str = include_str!("../../../../../ebay-listing-labels/api/feed.ts");
const MADE: &str = r#"{"feedType":"SOMETHING","schemaVersion":"1"}"#;
const TASK: &str = "/sell/feed/v1/task/task-1%2F2";
const ID: &str = "task-1/2";
const FORM: &str =
    "content-type: multipart/form-data; boundary=----chase-sets-form-7c1b5a90e4d24f0f";
const PART: &str = "------chase-sets-form-7c1b5a90e4d24f0f\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.xml\"\r\nContent-Type: application/xml\r\n\r\n<a/>\r\n------chase-sets-form-7c1b5a90e4d24f0f--\r\n";

#[tokio::test]
async fn a_task_is_worked_with_the_incumbent_requests() {
    let json = "accept: application/json";
    let upload = Feed::Upload {
        id: ID,
        name: "a.xml",
        document: "<a/>",
    };
    let made = vec![
        json,
        "content-type: application/json",
        "x-ebay-c-marketplace-id: EBAY_US",
    ];
    for (step, first, body, more) in [
        (
            Feed::Create(MADE),
            "POST /sell/feed/v1/task".to_owned(),
            MADE,
            made,
        ),
        (
            upload,
            format!("POST {TASK}/upload_file"),
            PART,
            vec![json, FORM],
        ),
        (Feed::Status(ID), format!("GET {TASK}"), "", vec![json]),
        (
            Feed::Answers(ID),
            format!("GET {TASK}/download_result_file"),
            "",
            vec!["accept: */*"],
        ),
    ] {
        let (ebay, listener) = stand_in().await;
        let replies = [Some((200, "{}"))];
        let (reply, requests) =
            tokio::join!(ebay.feed(step, "synthetic"), answer(listener, &replies));
        assert!(reply.unwrap().ok());
        let (head, sent) = requests[0].split_once("\r\n\r\n").unwrap();
        assert_eq!(sent, body);
        let (asked, headers) = head.split_once("\r\n").unwrap();
        assert_eq!(asked, format!("{first} HTTP/1.1"));
        let kept = |line: &&str| !line.starts_with("host: ") && !line.starts_with("content-length");
        let mut headers: Vec<_> = headers.lines().filter(kept).collect();
        let mut expected = more;
        expected.push("authorization: Bearer synthetic");
        expected.push("accept-language: en-US");
        headers.sort_unstable();
        expected.sort_unstable();
        assert_eq!(headers, expected, "{first}");
    }
    let incumbent = flat(FEED_TS);
    for rule in [
        "`${ebayHosts(grant.environment).api}/sell/feed/v1/task${path}`",
        "{ ...init, signal: AbortSignal.timeout(callMs), redirect: \"error\", cache: \"no-store\", headers: { ...init.headers, authorization: `Bearer ${grant.accessToken}` }, }",
        "\"create\", \"\", { method: \"POST\", headers: { accept: \"application/json\", \"content-type\": \"application/json\", \"x-ebay-c-marketplace-id\": \"EBAY_US\", },",
        "body.set(\"file\", new Blob([file], { type: \"application/xml\" }), \"chase-sets-labels.xml\");",
        "\"upload\", `/${encodeURIComponent(taskId)}/upload_file`, { method: \"POST\", headers: { accept: \"application/json\" }, body, }",
        "\"status\", `/${encodeURIComponent(taskId)}`, { headers: { accept: \"application/json\" }, }",
        "\"result\", `/${encodeURIComponent(taskId)}/download_result_file`)",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
}

#[tokio::test]
async fn a_document_that_would_end_its_form_is_not_sent() {
    let (ebay, listener) = stand_in().await;
    for (name, document) in [
        ("a.xml", "------chase-sets-form-7c1b5a90e4d24f0f--"),
        ("a\"", "<a/>"),
        ("a\r\nb", "<a/>"),
    ] {
        let upload = Feed::Upload {
            id: ID,
            name,
            document,
        };
        assert!(ebay.feed(upload, "synthetic").await.is_none());
    }
    let nobody = tokio::time::timeout(std::time::Duration::from_millis(50), listener.accept());
    assert!(nobody.await.is_err());
}

#[tokio::test]
async fn an_answers_address_and_bytes_are_read_as_they_came() {
    for (head, sent, location, body) in [
        ("Content-Length: 2", "ab", None, Ok(b"ab".to_vec())),
        (
            "Location: /task/7\r\nContent-Length: 0",
            "",
            Some("/task/7"),
            Ok(Vec::new()),
        ),
        ("Content-Length: 5", "abcde", None, Err(Unread::TooMany)),
        ("Content-Length: 4", "ab", None, Err(Unread::Broken)),
    ] {
        let (ebay, listener) = stand_in().await;
        let served = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !whole(&request) {
                assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
            }
            let reply = format!("HTTP/1.1 202 A\r\n{head}\r\n\r\n{sent}");
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.shutdown().await;
        };
        let read = async {
            let reply = ebay.feed(Feed::Answers("7"), "synthetic").await.unwrap();
            assert_eq!(reply.location(), location);
            reply.body(4).await.map(|body| body.to_vec())
        };
        let (read, ()) = tokio::join!(read, served);
        assert_eq!(read, body, "{head}");
    }
}
