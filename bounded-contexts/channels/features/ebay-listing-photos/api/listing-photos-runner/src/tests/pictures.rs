//! Reading one photo from a picture server on this machine, as `listing-photos.test.ts` has it.
use super::{PICTURES_TS, flat};
use crate::{
    listed::address_of,
    postgres::fetch::{LIMIT, Miss, Picture, Servers, pick},
};
use std::{net::SocketAddr, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const PHOTO: &str = "https://i.ebayimg.com/images/g/abcAAOSw/s-l500.jpg";
const LARGE: &str = "GET /i.ebayimg.com/images/g/abcAAOSw/s-l1600.jpg HTTP/1.1";
const NAMED: &str = "GET /i.ebayimg.com/images/g/abcAAOSw/s-l500.jpg HTTP/1.1";

fn said(status: &str, kind: &str, body: &str) -> String {
    let length = body.len();
    format!(
        "HTTP/1.1 {status}\r\ncontent-type: {kind}\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n{body}"
    )
}

/// What becomes of a photo of at most 100 bytes when the server says these, one after another,
/// and what it was asked.
async fn read(answers: &[String]) -> (Result<Picture, Miss>, Vec<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/", listener.local_addr().unwrap());
    let servers = Servers::new(Some(&base)).unwrap();
    let mut asked = Vec::new();
    let serve = async {
        for answer in answers {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                head.push(stream.read_u8().await.unwrap());
            }
            asked.push(String::from_utf8(head).unwrap());
            let _ = stream.write_all(answer.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
        std::future::pending::<()>().await;
    };
    let address = address_of(PHOTO).unwrap();
    let picture = tokio::select! {
        picture = servers.picture(&address, 100) => picture,
        () = serve => unreachable!(),
    };
    (picture, asked)
}

fn jpeg(body: &str) -> String {
    said("200 OK", "image/jpeg", body)
}

fn first_lines(asked: &[String]) -> Vec<&str> {
    let lines = asked.iter().filter_map(|head| head.lines().next());
    lines.collect()
}

#[tokio::test]
async fn the_largest_size_is_taken_without_a_token_or_cookie() {
    let (picture, asked) = read(&[said("200 OK", "Image/JPEG; q=1", "large")]).await;
    let expected = Picture {
        body: b"large".to_vec(),
        kind: "image/jpeg".into(),
    };
    assert_eq!(picture, Ok(expected));
    assert_eq!(first_lines(&asked), [LARGE]);
    let names = asked[0]
        .lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'));
    let mut names: Vec<_> = names.map(|(name, _)| name.to_ascii_lowercase()).collect();
    names.sort_unstable();
    assert_eq!(names, ["accept", "host"]);
    assert!(asked[0].contains("accept: image/jpeg, image/png\r\n"));
}

#[tokio::test]
async fn the_size_ebay_named_is_taken_when_the_largest_cannot_be() {
    let small = jpeg("small");
    for large in [
        said("404 Not Found", "image/jpeg", ""),
        jpeg(&"x".repeat(101)),
        said("200 OK", "text/html", "<html>"),
    ] {
        let (picture, asked) = read(&[large, small.clone()]).await;
        assert_eq!(picture.unwrap().body, b"small");
        assert_eq!(first_lines(&asked), [LARGE, NAMED]);
    }
}

#[tokio::test]
async fn why_there_is_no_photo_is_told_apart() {
    let moved = "HTTP/1.1 302 Found\r\nlocation: https://example.com/other.jpg\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
    for (answer, miss) in [
        (said("404 Not Found", "", ""), Miss::Gone),
        (said("403 Forbidden", "", ""), Miss::Gone),
        (moved.to_owned(), Miss::Gone),
        (jpeg(&"x".repeat(101)), Miss::TooLarge),
        (said("200 OK", "text/html", "<html>"), Miss::Unreadable),
        (jpeg(""), Miss::Unreadable),
    ] {
        let (picture, asked) = read(&[answer.clone(), answer]).await;
        assert_eq!((picture, asked.len()), (Err(miss), 2));
    }
    // Any of these can work later, so the other size is not asked for.
    let cut = "HTTP/1.1 200 OK\r\ncontent-type: image/jpeg\r\ncontent-length: 9\r\n\r\nhalf";
    for answer in [
        said("503 Service Unavailable", "", ""),
        said("429 Too Many Requests", "", ""),
        said("408 Request Timeout", "", ""),
        said("425 Too Early", "", ""),
        String::new(),
        cut.to_owned(),
    ] {
        let (picture, asked) = read(&[answer]).await;
        assert_eq!((picture, asked.len()), (Err(Miss::Busy), 1));
    }
    let whole = jpeg(&"x".repeat(100));
    assert_eq!(read(&[whole]).await.0.unwrap().body.len(), 100);
}

#[test]
fn a_seller_is_told_what_the_incumbent_says() {
    let source = flat(PICTURES_TS);
    let told = "export type PictureAnswer = Picture | \"gone\" | \"too-large\" | \"unreadable\" | \"busy\";";
    assert!(source.contains(told));
    let reasons = [Miss::Gone, Miss::TooLarge, Miss::Unreadable, Miss::Busy].map(Miss::reason);
    assert_eq!(reasons, ["gone", "too-large", "unreadable", "unavailable"]);
    assert!(source.contains("const pictureMs = 15_000;"));
    assert_eq!(LIMIT, Duration::from_secs(15));
}

#[test]
fn only_a_public_address_is_connected_to() {
    let at = |text: &str| text.parse::<SocketAddr>().unwrap();
    let (fourth, other, sixth) = (
        at("8.8.8.8:443"),
        at("8.8.4.4:443"),
        at("[2606:4700:4700::1111]:443"),
    );
    assert_eq!(pick(&[]), None);
    assert_eq!(pick(&[fourth, other]), Some(fourth));
    assert_eq!(pick(&[sixth, other]), Some(other));
    assert_eq!(pick(&[sixth]), Some(sixth));
    for inside in [
        "10.0.0.1:443",
        "127.0.0.1:443",
        "169.254.169.254:443",
        "[::1]:443",
        "[fd00::1]:443",
        "[::ffff:10.0.0.1]:443",
    ] {
        assert_eq!(pick(&[fourth, at(inside)]), None, "{inside}");
        assert_eq!(pick(&[at(inside)]), None, "{inside}");
    }
}

#[test]
fn a_stand_in_is_on_this_machine() {
    for here in [
        "http://127.0.0.1:4000",
        "http://localhost:1/",
        "http://[::1]:9/a",
    ] {
        assert!(Servers::new(Some(here)).is_some(), "{here}");
    }
    for elsewhere in [
        "https://127.0.0.1:4000",
        "http://example.com",
        "http://127.0.0.1.example.com",
        "http://a@127.0.0.1",
        "http://127.0.0.1/?a",
        "",
    ] {
        assert!(Servers::new(Some(elsewhere)).is_none(), "{elsewhere}");
    }
}
