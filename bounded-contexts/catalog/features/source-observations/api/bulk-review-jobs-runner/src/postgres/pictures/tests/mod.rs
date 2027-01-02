use super::*;
use crate::promotion::keys::sha256;
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Barrier, Mutex},
    thread,
};

const YUGIPEDIA: &str = "https://ms.yugipedia.com//1/10/Card.png";
const CARD: &str = "https://cards.scryfall.io/png/1.png";

/// One request as it came: its first line, its headers and its body.
#[derive(Debug, Clone)]
struct Came {
    line: String,
    head: String,
    body: Vec<u8>,
}

/// Answers on this machine, each request by its first line and without waiting for another, for as
/// long as the test runs.
struct Here {
    base: String,
    came: Arc<Mutex<Vec<Came>>>,
}

impl Here {
    fn new(answer: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let came = Arc::new(Mutex::new(Vec::new()));
        let kept = came.clone();
        let answer = Arc::new(answer);
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (kept, answer) = (kept.clone(), answer.clone());
                thread::spawn(move || {
                    if let Some(request) = read(&stream) {
                        let line = request.line.clone();
                        kept.lock().unwrap().push(request);
                        let _ = (&stream).write_all(&answer(&line));
                    }
                });
            }
        });
        Self { base, came }
    }

    fn lines(&self) -> Vec<String> {
        let came = self.came.lock().unwrap();
        came.iter().map(|request| request.line.clone()).collect()
    }
}

fn read(mut stream: &TcpStream) -> Option<Came> {
    let mut all = Vec::new();
    let mut part = [0; 4096];
    loop {
        if let Some(at) = all.windows(4).position(|of| of == b"\r\n\r\n") {
            let head = String::from_utf8(all[..at].to_vec()).ok()?.to_lowercase();
            let length = head.split("content-length: ").nth(1);
            let length = length.map_or(Some(0), |of| of.lines().next()?.parse().ok())?;
            let body = &all[at + 4..];
            if body.len() >= length {
                let line = String::from_utf8(all[..at].to_vec()).ok()?;
                let line = line.lines().next()?.trim_end_matches(" HTTP/1.1").into();
                let body = body.to_vec();
                return Some(Came { line, head, body });
            }
        }
        match stream.read(&mut part).ok()? {
            0 => return None,
            count => all.extend_from_slice(&part[..count]),
        }
    }
}

fn moved(status: u16, to: &str) -> Vec<u8> {
    let head = format!("HTTP/1.1 {status} Moved\r\nLocation: {to}\r\nContent-Length: 0\r\n");
    format!("{head}Connection: close\r\n\r\n").into_bytes()
}

fn answer(status: &str, kind: &str, body: &[u8]) -> Vec<u8> {
    let kind = match kind {
        "" => String::new(),
        kind => format!("Content-Type: {kind}\r\n"),
    };
    let length = body.len();
    let head =
        format!("HTTP/1.1 {status}\r\n{kind}Content-Length: {length}\r\nConnection: close\r\n\r\n");
    [head.as_bytes(), body].concat()
}

/// A maker that is a script for this machine's shell, which gets the picture on its input.
struct Script(PathBuf);

impl Script {
    fn new(name: &str, text: &str) -> Self {
        let name = format!("chase-sets-maker-{}-{name}.sh", std::process::id());
        let path = std::env::temp_dir().join(name);
        std::fs::write(&path, text).unwrap();
        Self(path)
    }
}

impl Drop for Script {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn settings<'a>(here: &'a str, script: &Script) -> StudioSettings<'a> {
    StudioSettings {
        maker: "/bin/sh".into(),
        library: script.0.clone(),
        bucket: BucketSettings {
            bucket: "fixture-bucket",
            region: "fixture",
            endpoint: Some(here),
            access_key_id: "fixture",
            secret_access_key: "fixture",
            path_style: true,
        },
        public_url: "https://pictures.example/",
        stand_in: Some(here),
    }
}

fn studio(here: &str, script: &Script) -> Studio {
    Studio::new(settings(here, script)).unwrap()
}

fn fetch(way: Way, provider: &str, address: &str) -> Order {
    Order::Fetch {
        item: "cat_1".into(),
        way,
        provider: provider.into(),
        address: address.into(),
        corner: Some(0.5),
        at: "2026-01-02T03:04:05.000Z".into(),
        held: Vec::new(),
        is_owned: true,
        is_worked_out: false,
    }
}

/// What a maker writes of a source of six bytes, and nothing else.
fn made(source: &str) -> String {
    let (hash, shown) = (sha256("source"), sha256("shown"));
    let sizes = r#"[[96,134,1],[192,268,1],[224,313,1],[448,626,1],[480,670,1],[960,1341,1]]"#;
    format!(r#"{{"source":[745,1040,{source}],"hash":"{hash}","shown":"{shown}","sizes":{sizes}}}"#)
}

#[test]
fn what_the_maker_says_is_taken_apart() {
    let told = |line: &str, rest: &str| reply(format!("{line}\n{rest}").as_bytes());
    let refused = told(r#"{"error":"Input buffer is empty"}"#, "");
    assert_eq!(
        refused,
        Some(Reply::Refused("Input buffer is empty".into()))
    );
    let long = format!(r#"{{"error":"{}"}}"#, "\u{e9}".repeat(LONGEST + 1));
    let kept = "\u{e9}".repeat(LONGEST);
    assert_eq!(told(&long, ""), Some(Reply::Refused(kept)));
    let held = told(r#"{"held":"00ff"}"#, "");
    assert_eq!(held, Some(Reply::Held("00ff".into())));
    for (source, body, written) in [("6", "source123456", true), ("null", "123456", false)] {
        let Some(Reply::New {
            source,
            hash,
            prepared,
            sizes,
        }) = told(&made(source), body)
        else {
            panic!("{body}");
        };
        assert_eq!(source, written.then(|| b"source".to_vec()));
        assert_eq!((hash, prepared.shown), (sha256("source"), sha256("shown")));
        assert_eq!((prepared.source.width, prepared.source.height), (745, 1040));
        assert_eq!(prepared.sizes[5].height, 1341);
        assert_eq!(sizes.concat(), b"123456");
    }
    // Too few bytes or too many, and lines that say something else.
    for body in ["source12345", "source1234567"] {
        assert_eq!(told(&made("6"), body), None);
    }
    let short = made("null").replace("[96,134,1],", "");
    let unhashed = made("null").replace(&sha256("shown"), "shown");
    for line in ["", "{}", "[]", "picture", &short, &unhashed] {
        assert_eq!(told(line, "123456"), None, "{line}");
    }
    assert_eq!(reply(b"{}"), None);
}

#[test]
fn a_studio_is_only_made_of_settings_that_can_be_used() {
    let script = Script::new("settings", "");
    let here = "http://127.0.0.1:9";
    assert!(Studio::new(settings(here, &script)).is_some());
    let without = StudioSettings {
        stand_in: None,
        ..settings(here, &script)
    };
    assert!(Studio::new(without).is_some());
    for stand_in in [
        "http://example.com",
        "https://127.0.0.1",
        "http://user@localhost",
        "http://localhost/?a",
        "localhost",
    ] {
        let settings = StudioSettings {
            stand_in: Some(stand_in),
            ..settings(here, &script)
        };
        assert!(Studio::new(settings).is_none(), "{stand_in}");
    }
    for public_url in [
        "",
        "/pictures",
        "ftp://pictures.example",
        "https://a.example/?b",
    ] {
        let settings = StudioSettings {
            public_url,
            ..settings(here, &script)
        };
        assert!(Studio::new(settings).is_none(), "{public_url}");
    }
    let relative = StudioSettings {
        maker: "maker".into(),
        ..settings(here, &script)
    };
    assert!(Studio::new(relative).is_none());
}

#[tokio::test]
async fn only_an_address_of_the_provider_itself_is_asked_for() {
    let script = Script::new("addresses", "");
    let here = Here::new(|_| answer("200 OK", "text/plain", b"x"));
    let studio = studio(&here.base, &script);
    for way in [Way::Bounded, Way::Lorcana, Way::Tcgdex] {
        for (provider, address) in [
            ("tcgplayer", "https://tcgplayer-cdn.tcgplayer.com/1.jpg"),
            ("lorcast", "https://tcgplayer-cdn.tcgplayer.com/1.jpg"),
            ("lorcast", "https://cards.scryfall.io/1.png"),
            ("lorcast", "http://cards.lorcast.io/1.png"),
            ("lorcast", "https://user:word@cards.lorcast.io/1.png"),
            ("lorcast", "cards.lorcast.io/1.png"),
            ("lorcast", "file:///etc/hosts"),
        ] {
            let made = studio.make(&fetch(way, provider, address)).await;
            assert_eq!(made, Ok(None), "{way:?} {address}");
        }
    }
    assert!(here.lines().is_empty());
}

#[tokio::test]
async fn a_picture_is_followed_only_to_addresses_of_its_provider() {
    let script = Script::new("led", "exit 1");
    let moves = |to: &str| {
        let to = to.to_owned();
        Here::new(move |line| match line.contains("/1.png") {
            true => moved(302, &to),
            false => answer("200 OK", "image/png", b"picture"),
        })
    };
    let ask = async |here: &Here, way| {
        let studio = studio(&here.base, &script);
        let address = "https://images.scrydex.com/1.png";
        studio.make(&fetch(way, "scrydex", address)).await
    };
    let first = "GET /images.scrydex.com/1.png";
    for (to, then) in [
        ("2.png", "GET /images.scrydex.com/2.png"),
        ("//cdn.scrydex.com/2.png", "GET /cdn.scrydex.com/2.png"),
        (
            "https://cdn.scrydex.com/2.png",
            "GET /cdn.scrydex.com/2.png",
        ),
    ] {
        let here = moves(to);
        let made = ask(&here, Way::Lorcana).await;
        assert_eq!(made, Err(FAILED.into()), "{to}");
        assert_eq!(here.lines(), [first, then]);
    }
    for to in [
        "https://tcgplayer-cdn.tcgplayer.com/2.png",
        "//tcgplayer-cdn.tcgplayer.com/2.png",
        "http://cdn.scrydex.com/2.png",
        "https://synthetic.invalid/2.png",
        "https://[",
    ] {
        let here = moves(to);
        assert_eq!(ask(&here, Way::Lorcana).await, Ok(None), "{to}");
        assert_eq!(here.lines(), [first]);
    }
    // One that is asked within bounds is followed too, and says so where it is not.
    let here = moves("2.png");
    let made = ask(&here, Way::Bounded).await;
    assert_eq!(made, Err(FAILED.into()));
    assert_eq!(here.lines(), [first, "GET /images.scrydex.com/2.png"]);
    let agent = format!("user-agent: {}", AGENT.to_lowercase());
    for request in here.came.lock().unwrap().iter() {
        assert!(request.head.contains("accept: image/*"));
        assert!(request.head.contains(&agent));
    }
    for to in ["https://synthetic.invalid/2.png", "https://["] {
        let here = moves(to);
        let unmade = ask(&here, Way::Bounded).await.unwrap_err();
        assert_eq!(unmade.words, ASTRAY, "{to}");
        assert_eq!((unmade.cause, unmade.why), (None, Why::Redirected));
        assert_eq!(here.lines(), [first]);
    }
}

#[tokio::test]
async fn yugipedia_s_second_host_is_asked_only_once_the_first_one_leads_to_it() {
    let script = Script::new("yugipedia", "exit 1");
    let here = Here::new(|line| match line.contains("/ms.") {
        true => moved(
            301,
            &line["GET /ms".len()..].replacen('.', "https://img.", 1),
        ),
        false => answer("200 OK", "image/png", b"picture"),
    });
    let studio = studio(&here.base, &script);
    for provider in ["ygojson", "ygoprodeck"] {
        let address = "https://ms.yugipedia.com//1/10/Card.png";
        let made = studio.make(&fetch(Way::Bounded, provider, address)).await;
        assert_eq!(made, Err(FAILED.into()));
        let address = "https://img.yugipedia.com//1/10/Card.png";
        let made = studio.make(&fetch(Way::Bounded, provider, address)).await;
        assert_eq!(made, Ok(None));
    }
    let asked = ["ms", "img"].map(|host| format!("GET /{host}.yugipedia.com//1/10/Card.png"));
    assert_eq!(here.lines(), [asked.clone(), asked].concat());
}

#[tokio::test]
async fn an_answer_without_a_picture_fails_in_the_words_of_the_incumbent() {
    let script = Script::new("answers", "exit 1");
    let here = Here::new(|line| {
        let path = line.rsplit('/').next().unwrap_or_default();
        match path {
            "404" => answer("404 Not Found", "", b""),
            code if code.parse::<u16>().is_ok_and(|code| code != 204) => {
                answer(&format!("{code} Refused"), "", b"")
            }
            "204" => b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".to_vec(),
            "text" => answer("200 OK", "text/html; charset=utf-8", b"<p>"),
            "untyped" => answer("200 OK", "", b"picture"),
            "png" => answer("200 OK", "Image/PNG; a=b", b"picture"),
            "large" => b"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 10485761\r\nConnection: close\r\n\r\nx".to_vec(),
            "endless" => [
                &b"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nConnection: close\r\n\r\n"[..],
                &vec![0; LARGEST + 1],
            ]
            .concat(),
            "cut" => b"HTTP/1.1 200 OK\r\nContent-Type: image/webp\r\nContent-Length: 9\r\nConnection: close\r\n\r\nx".to_vec(),
            "moved" => moved(307, "./png"),
            "nowhere" => moved(302, ""),
            _ => moved(301, "./round"),
        }
    });
    let studio = studio(&here.base, &script);
    let lorcana = "Lorcana image asset";
    let tcgdex = "TCGdex asset";
    let at = "https://images.scrydex.com";
    for (way, path, words) in [
        (Way::Bounded, "404", "not-found".to_owned()),
        (Way::Bounded, "503", "response-invalid".into()),
        (Way::Bounded, "204", "response-invalid".into()),
        (
            Way::Bounded,
            "text",
            "Catalog promotion image response must be an image.".into(),
        ),
        (
            Way::Bounded,
            "untyped",
            "Catalog promotion image response must be an image.".into(),
        ),
        (Way::Bounded, "large", "response-too-large".into()),
        (Way::Bounded, "endless", "response-too-large".into()),
        (Way::Bounded, "cut", "transport-failed".into()),
        (Way::Bounded, "moved", FAILED.into()),
        (Way::Bounded, "nowhere", INVALID.into()),
        (Way::Bounded, "round", ASTRAY.into()),
        (Way::Bounded, "png", FAILED.into()),
        (
            Way::Lorcana,
            "404",
            format!("{lorcana} request failed with 404 for {at}/404."),
        ),
        (
            Way::Lorcana,
            "text",
            format!("{lorcana} response must be an image for {at}/text."),
        ),
        (
            Way::Lorcana,
            "untyped",
            format!("{lorcana} response must be an image for {at}/untyped."),
        ),
        (Way::Lorcana, "cut", "terminated".into()),
        (Way::Lorcana, "endless", "response-too-large".into()),
        (Way::Lorcana, "png", FAILED.into()),
        (Way::Lorcana, "moved", FAILED.into()),
        (
            Way::Lorcana,
            "nowhere",
            format!("{lorcana} request failed with 302 for {at}/nowhere."),
        ),
        (
            Way::Lorcana,
            "round",
            "A picture address redirected too many times.".into(),
        ),
        (
            Way::Tcgdex,
            "503",
            format!("{tcgdex} request failed with 503 for {at}/503."),
        ),
        (
            Way::Tcgdex,
            "png",
            format!("TCGdex high quality asset must be image/webp for {at}/png."),
        ),
        (Way::Tcgdex, "untyped", FAILED.into()),
    ] {
        let address = format!("{at}/{path}");
        let made = studio.make(&fetch(way, "scrydex", &address)).await;
        let unmade = made.unwrap_err();
        assert_eq!(unmade.words, words, "{way:?} {path}");
        let cause = match (way, path) {
            (Way::Tcgdex, "503") => Some(Cause::Passing),
            (Way::Tcgdex, "png") => Some(Cause::Invalid),
            _ => None,
        };
        assert_eq!(unmade.cause, cause, "{way:?} {path}");
        let why = match (way, path) {
            (Way::Bounded, "404") => Why::Absent,
            (Way::Bounded, "503") => Why::Answered(503),
            (Way::Bounded, "204") => Why::Answered(204),
            (Way::Bounded, "nowhere") => Why::Answered(302),
            (Way::Bounded, "large" | "endless") => Why::TooLarge,
            (Way::Bounded, "cut") | (Way::Tcgdex, "503") => Why::Unreached,
            (Way::Bounded, "round") => Why::Redirected,
            (Way::Tcgdex, "png") => Why::Answered(200),
            _ => Why::Unmade,
        };
        assert_eq!(unmade.why, why, "{way:?} {path}");
    }
    let rounds = here.lines();
    let rounds = rounds.iter().filter(|line| line.ends_with("/round"));
    assert_eq!(rounds.count(), 2 * (REDIRECTS + 1));
    let came = here.came.lock().unwrap();
    let agent = format!("user-agent: {}", AGENT.to_lowercase());
    assert!(came.iter().all(|request| request.head.contains(&agent)));
}

#[tokio::test]
async fn only_tcgdex_is_asked_again_or_known_to_have_no_picture() {
    let script = Script::new("causes", "exit 1");
    let here = Here::new(|line| {
        let path = line.rsplit('/').next().unwrap_or_default();
        match path {
            "dropped" => Vec::new(),
            "cut" => b"HTTP/1.1 200 OK\r\nContent-Type: image/webp\r\nContent-Length: 9\r\nConnection: close\r\n\r\nx".to_vec(),
            "large" => b"HTTP/1.1 200 OK\r\nContent-Type: image/webp\r\nContent-Length: 10485761\r\nConnection: close\r\n\r\nx".to_vec(),
            "round" => moved(301, "./round"),
            "webp" => answer("200 OK", "image/webp", b"picture"),
            "page" => answer("200 OK", "text/html", b"<p>"),
            code => answer(&format!("{code} Refused"), "", b""),
        }
    });
    let studio = studio(&here.base, &script);
    let at = "https://assets.tcgdex.net";
    for (path, cause, why) in [
        ("404", Some(Cause::NotFound), Why::Absent),
        ("408", Some(Cause::Passing), Why::Unreached),
        ("429", Some(Cause::Passing), Why::Unreached),
        ("500", Some(Cause::Passing), Why::Unreached),
        ("503", Some(Cause::Passing), Why::Unreached),
        ("dropped", Some(Cause::Passing), Why::Unreached),
        ("cut", Some(Cause::Passing), Why::Unreached),
        ("400", Some(Cause::Invalid), Why::Answered(400)),
        ("403", Some(Cause::Invalid), Why::Answered(403)),
        ("410", Some(Cause::Invalid), Why::Answered(410)),
        ("page", Some(Cause::Invalid), Why::Answered(200)),
        ("large", None, Why::TooLarge),
        ("round", None, Why::Unmade),
        ("webp", None, Why::Unmade),
    ] {
        let order = fetch(Way::Tcgdex, "tcgdex", &format!("{at}/{path}"));
        let unmade = studio.make(&order).await.unwrap_err();
        assert_eq!((unmade.cause, unmade.why), (cause, why), "{path}");
        let order = fetch(
            Way::Lorcana,
            "scrydex",
            &format!("https://images.scrydex.com/{path}"),
        );
        let unmade = studio.make(&order).await.unwrap_err();
        let told = (unmade.cause, unmade.why);
        assert_eq!(told, (None, Why::Unmade), "{path}");
    }
}

#[tokio::test]
async fn what_pokemon_tcg_data_does_not_send_is_no_picture() {
    let script = Script::new("gone", "cat > /dev/null\necho '{\"error\":\"Unread.\"}'\n");
    let here = Here::new(|line| {
        let path = line.rsplit('/').next().unwrap_or_default();
        match path {
            "dropped" => Vec::new(),
            "large" => b"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 10485761\r\nConnection: close\r\n\r\nx".to_vec(),
            "late" => {
                thread::sleep(Duration::from_millis(600));
                answer("200 OK", "image/png", b"picture")
            }
            "round" => moved(301, "./round"),
            "webp" => answer("200 OK", "image/webp", b"picture"),
            "png" => answer("200 OK", "image/png", b"<p>"),
            "untyped" => answer("200 OK", "", b"<p>"),
            code => answer(&format!("{code} Refused"), "", b""),
        }
    });
    let mut studio = studio(&here.base, &script);
    studio.patience = Duration::from_millis(400);
    let at = "https://images.pokemontcg.io";
    let unread = |path| format!("Pokemon TCG Data picture cannot be read for {at}/{path}.");
    let refused = |path| format!("TCGdex asset request failed with {path} for {at}/{path}.");
    for (path, words) in [
        ("404", refused("404")),
        ("429", refused("429")),
        ("503", refused("503")),
        ("dropped", UNREACHED.to_owned()),
        ("large", ENDLESS.into()),
        ("late", ABORTED.into()),
        (
            "webp",
            format!("TCGdex high quality asset must be image/png for {at}/webp."),
        ),
        ("png", unread("png")),
        ("untyped", unread("untyped")),
    ] {
        let order = fetch(Way::PokemonTcgData, "tcgdex", &format!("{at}/{path}"));
        let unmade = studio.make(&order).await.unwrap_err();
        let told = (unmade.words, unmade.cause);
        assert_eq!(told, (words, Some(Cause::Invalid)), "{path}");
        let why = match path {
            "webp" => Why::Answered(200),
            "large" => Why::TooLarge,
            status => status.parse().map_or(Why::NoPicture, Why::Answered),
        };
        assert_eq!(unmade.why, why, "{path}");
    }
    let order = fetch(Way::PokemonTcgData, "tcgdex", &format!("{at}/round"));
    assert_eq!(studio.make(&order).await.unwrap_err().cause, None);
}

#[tokio::test]
async fn scrydex_may_lack_a_prints_picture_and_may_only_be_busy() {
    let script = Script::new("print", "cat > /dev/null\necho '{\"error\":\"Unread.\"}'\n");
    let here = Here::new(|line| match line.rsplit('/').nth(1).unwrap_or_default() {
        "webp" => answer("200 OK", "image/webp", b"picture"),
        "png" => answer("200 OK", "image/png", b"<p>"),
        "back" => answer("200 OK", "image/png", b"back"),
        code => answer(&format!("{code} Refused"), "", b""),
    });
    let mut studio = studio(&here.base, &script);
    studio.card_back = sha256("back");
    for (file, cause, why) in [
        ("404", Cause::NotFound, Why::Absent),
        ("403", Cause::Invalid, Why::Answered(403)),
        ("429", Cause::Passing, Why::Unreached),
        ("503", Cause::Passing, Why::Unreached),
        ("webp", Cause::Invalid, Why::Answered(200)),
        ("png", Cause::Invalid, Why::NoPicture),
        ("back", Cause::NotFound, Why::Absent),
    ] {
        let address = pictures::of_print(file);
        let order = fetch(Way::Scrydex, "tcgdex", &address);
        let unmade = studio.make(&order).await.unwrap_err();
        assert_eq!((unmade.cause, unmade.why), (Some(cause), why), "{file}");
        if file == "png" {
            let words = format!("Scrydex picture cannot be read for {address}.");
            assert_eq!(unmade.words, words);
        }
    }
}

#[tokio::test]
async fn a_picture_has_one_limit_for_all_it_leads_to() {
    let script = Script::new("patient", "exit 1");
    let here = Here::new(|line| {
        thread::sleep(Duration::from_millis(200));
        match line.ends_with("/last") {
            true => answer("200 OK", "image/webp", b"picture"),
            false if line.contains("/ms.") => moved(301, "https://img.yugipedia.com/last"),
            false => moved(302, "./last"),
        }
    });
    let mut studio = studio(&here.base, &script);
    let scrydex = "https://images.scrydex.com/first";
    for (way, provider, address, words, cause, why) in [
        (
            Way::Tcgdex,
            "tcgdex",
            "https://assets.tcgdex.net/first",
            ABORTED,
            Some(Cause::Passing),
            Why::Unreached,
        ),
        (Way::Lorcana, "scrydex", scrydex, ABORTED, None, Why::Unmade),
        (Way::Bounded, "ygojson", YUGIPEDIA, LATE, None, Why::Late),
    ] {
        let order = fetch(way, provider, address);
        studio.patience = DEADLINE;
        assert_eq!(studio.make(&order).await, Err(FAILED.into()));
        // Each of the two answers alone would be in time.
        studio.patience = Duration::from_millis(300);
        let unmade = studio.make(&order).await.unwrap_err();
        assert_eq!((unmade.words.as_str(), unmade.cause), (words, cause));
        assert_eq!(unmade.why, why);
    }
}

#[tokio::test]
async fn a_picture_is_kept_under_its_names_and_told_as_the_catalog_says_it() {
    let line = made("6");
    let script = Script::new(
        "kept",
        &format!("cat > /dev/null\necho '{line}'\nprintf source123456\n"),
    );
    // No upload is answered before all of them are here.
    let together = Barrier::new(1 + SIZES.len());
    let here = Here::new(move |line| match line.starts_with("GET /cards.") {
        true => answer("200 OK", "image/png", b"picture"),
        false => {
            together.wait();
            answer("200 OK", "", b"")
        }
    });
    let studio = studio(&here.base, &script);
    let set = studio
        .make(&fetch(Way::Bounded, "scryfall", CARD))
        .await
        .unwrap()
        .unwrap();
    let (source, shown) = (&sha256("source")[..12], &sha256("shown")[..12]);
    let folder = "catalog/items/cat_1/product-image";
    let first = format!("{folder}/source-{source}.webp");
    let mut names = vec![first.clone()];
    for (role, density, width, _) in SIZES {
        names.push(format!(
            "{folder}/{role}-{width}w-{density}x-{source}-card-shape-v1-{shown}.webp"
        ));
    }
    let came = here.came.lock().unwrap();
    assert_eq!(came[0].line, "GET /cards.scryfall.io/png/1.png");
    // They come in any order.
    assert_eq!(came.len(), 1 + names.len());
    let bodies = names.iter().map(|name| {
        let line = format!("PUT /fixture-bucket/{name}");
        let put = came.iter().find(|put| put.line == line);
        put.map(|put| put.body.as_slice())
    });
    let bodies: Vec<_> = bodies.map(Option::unwrap_or_default).collect();
    assert_eq!(bodies, [&b"source"[..], b"1", b"2", b"3", b"4", b"5", b"6"]);
    for line in [
        "content-type: image/webp",
        "cache-control: public, max-age=31536000, immutable",
        "x-amz-acl: public-read",
    ] {
        assert!(
            came[1..].iter().all(|put| put.head.contains(line)),
            "{line}"
        );
    }
    assert_eq!(set["sourceHash"], sha256("source"));
    assert_eq!(set["source"]["byteSize"], 6);
    assert_eq!(set["source"]["storageKey"], first);
    let url = format!("https://pictures.example/{first}");
    assert_eq!(set["source"]["publicUrl"], url);
    assert_eq!(set["variants"][5]["height"], 1341);
}

#[tokio::test]
async fn the_first_upload_to_fail_fails_its_picture_once_all_have_ended() {
    const LATER: Duration = Duration::from_millis(300);
    let line = made("6");
    let script = Script::new(
        "unkept",
        &format!("cat > /dev/null\necho '{line}'\nprintf source123456\n"),
    );
    let together = Barrier::new(1 + SIZES.len());
    let here = Here::new(move |line| {
        if line.starts_with("GET") {
            return answer("200 OK", "image/png", b"picture");
        }
        together.wait();
        if line.contains("-960w-") {
            return answer("403 Forbidden", "", b"");
        }
        thread::sleep(LATER);
        match line.contains("/source-") {
            true => answer("400 Bad Request", "", b""),
            false => answer("200 OK", "", b""),
        }
    });
    let began = std::time::Instant::now();
    let studio = studio(&here.base, &script);
    let made = studio.make(&fetch(Way::Bounded, "scryfall", CARD)).await;
    let words = "Catalog asset storage failed (access-denied).";
    assert_eq!(made, Err(words.into()));
    assert!(began.elapsed() >= LATER);
    assert_eq!(here.lines().len(), 2 + SIZES.len());
}

#[tokio::test]
async fn a_picture_its_item_has_is_not_kept_again() {
    let script = Script::new(
        "held",
        "read asked\ncat > /dev/null\ncase $asked in *'\"held\":[\"00ff\"]'*) echo '{\"held\":\"00ff\"}';; esac\n",
    );
    let here = Here::new(|_| answer("200 OK", "image/png", b"picture"));
    let studio = studio(&here.base, &script);
    let known = json!({ "sourceHash": "00ff", "kind": "product-image" });
    let lorcana = "https://images.scrydex.com/1.png";
    for (way, provider, address) in [
        (Way::Bounded, "scryfall", CARD),
        (Way::Lorcana, "scrydex", lorcana),
    ] {
        let mut order = fetch(way, provider, address);
        if let Order::Fetch { held, .. } = &mut order {
            held.push(known.clone());
        }
        assert_eq!(studio.make(&order).await, Ok(Some(known.clone())));
    }
    assert_eq!(here.lines().len(), 2);
}

#[tokio::test]
async fn a_kept_source_is_cut_again_only_if_it_is_the_one_it_was() {
    let line = made("null");
    let script = Script::new(
        "again",
        &format!("cat > /dev/null\necho '{line}'\nprintf 123456\n"),
    );
    let here = Here::new(|line| match line {
        line if line.starts_with("PUT") => answer("200 OK", "", b""),
        line if line.contains("gone") => answer("404 Not Found", "", b""),
        line if line.contains("denied") => answer("403 Forbidden", "", b""),
        _ => answer("200 OK", "image/webp", b"source"),
    });
    let studio = studio(&here.base, &script);
    let order = |folder: &str, hash: String| Order::Recut {
        item: "cat_1".into(),
        current: json!({
            "sourceHash": hash,
            "source": { "storageKey": format!("{folder}/source-1.webp") },
            "variants": [],
            "kept": true,
        }),
        corner: Some(0.5),
    };
    for (folder, hash, words) in [
        (
            "gone",
            "source",
            "Product asset source image is not in storage.",
        ),
        (
            "denied",
            "source",
            "Catalog asset storage failed (access-denied).",
        ),
        (
            "other",
            "other",
            "Stored product asset source does not match its source hash.",
        ),
    ] {
        let made = studio.make(&order(folder, sha256(hash))).await;
        assert_eq!(made, Err(words.into()), "{folder}");
    }
    assert!(here.lines().iter().all(|line| line.starts_with("GET")));
    let set = studio.make(&order("own", sha256("source"))).await;
    let set = set.unwrap().unwrap();
    assert_eq!(set["kept"], true);
    assert_eq!(set["source"], json!({ "storageKey": "own/source-1.webp" }));
    let names: Vec<_> = list(&set, "variants")
        .iter()
        .filter_map(|size| text(size, "storageKey"))
        .collect();
    assert_eq!(names.len(), SIZES.len());
    assert!(names.iter().all(|name| name.starts_with("own/")));
    let puts = here.lines();
    assert_eq!(
        puts.iter().filter(|line| line.starts_with("PUT")).count(),
        6
    );
}

/// The orders are for two lanes, which share what the host was set up with.
#[tokio::test]
async fn two_lanes_make_one_picture_at_a_time() {
    let line = made("null");
    let script = Script::new(
        "turns",
        &format!(
            "cat > /dev/null\nmkdir \"$0.turn\" || exit 1\nsleep 0.3\nrmdir \"$0.turn\"\necho '{line}'\nprintf 123456\n"
        ),
    );
    // Both pictures are here before either is made, so only the makers wait for each other.
    let together = Barrier::new(2);
    let here = Here::new(move |line| match line.starts_with("GET") {
        true => {
            together.wait();
            answer("200 OK", "image/png", b"picture")
        }
        false => answer("200 OK", "", b""),
    });
    let studio = studio(&here.base, &script);
    let order = fetch(Way::Bounded, "scryfall", CARD);
    let (one, other) = tokio::join!(studio.make(&order), studio.make(&order));
    assert!(one.unwrap().is_some());
    assert!(other.unwrap().is_some());
}

#[tokio::test]
async fn a_maker_that_breaks_or_hangs_costs_only_its_picture() {
    let here = Here::new(|_| answer("200 OK", "image/png", b"picture"));
    let order = fetch(Way::Bounded, "scryfall", CARD);
    for (name, text) in [
        ("killed", "kill -9 $$\n"),
        ("silent", "cat > /dev/null\n"),
        ("refusing", "exec 0<&-\nexit 3\n"),
        ("talking", "cat > /dev/null\nhead -c 40000000 /dev/zero\n"),
    ] {
        let script = Script::new(name, text);
        let made = studio(&here.base, &script).make(&order).await;
        assert_eq!(made, Err(FAILED.into()), "{name}");
    }
    let script = Script::new("hanging", "cat > /dev/null\nexec sleep 30\n");
    let studio = Studio {
        limit: Duration::from_millis(500),
        ..studio(&here.base, &script)
    };
    let began = std::time::Instant::now();
    let made = studio.make(&order).await;
    assert_eq!(made, Err("deadline-exceeded".into()));
    assert!(began.elapsed() < Duration::from_secs(5));
    // The next one has its turn all the same.
    assert_eq!(studio.turn.available_permits(), 1);
}
