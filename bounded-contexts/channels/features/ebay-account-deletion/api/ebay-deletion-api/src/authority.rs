//! The keys eBay signs its notices with, asked for at eBay with the deployment's own application
//! (`createEbayDeletionKeyAuthority`).

use crate::{
    names::Names,
    notice::{self, Text},
    settings::Application,
    signature::{Digest, is_ecdsa, unwrapped},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chase_sets_api_mounts::coerce::encode_uri_component;
use chase_sets_projection_runner::js;
use p256::{ecdsa::VerifyingKey, pkcs8::DecodePublicKey};
use reqwest::{Client, RequestBuilder, StatusCode, header, redirect::Policy};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};
use tokio::{
    sync::{OnceCell, watch},
    time::timeout,
};
use zeroize::Zeroizing;

/// The longest one request to eBay may take, its answer included, and the most bytes that may have.
pub const LONGEST: Duration = Duration::from_secs(5);
const LARGEST: usize = 64 * 1024;
/// How many keys are kept, and for how long each is used.
const KEPT: usize = 128;
const KEPT_FOR: Duration = Duration::from_secs(60 * 60);
/// For how long eBay is not asked again for a key it does not have.
const REFUSED_FOR: Duration = Duration::from_secs(10 * 60);
/// How often eBay is asked in a minute: for each known key, and for all others together. As often the names that are
/// kept are read, until that succeeds.
const TIMES: u32 = 5;
const MINUTE: Duration = Duration::from_secs(60);
/// An access token is not used in its last five minutes.
const MARGIN: u64 = 300;
/// No token of eBay's lasts longer than this is counted.
const LASTS_AT_MOST: u64 = 7 * 24 * 60 * 60;

const TOKENS: &str = "/identity/v1/oauth2/token";
const WANTED: &str =
    "grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope";
const KEYS: &str = "/commerce/notification/v1/public_key/";

/// How far asking eBay got for one notice: `ProviderKeyAuthorityOutcome`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Outcome {
    /// Also where another notice had asked already.
    #[default]
    NotAttempted,
    Unavailable,
    Refused,
    /// eBay was asked too often in this minute.
    Limited,
    Succeeded,
}

impl Outcome {
    pub fn name(self) -> &'static str {
        match self {
            Self::NotAttempted => "not-attempted",
            Self::Unavailable => "unavailable",
            Self::Refused => "refused",
            Self::Limited => "limited",
            Self::Succeeded => "succeeded",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Asked {
    pub token: Outcome,
    pub key: Outcome,
}

#[derive(Clone)]
pub enum Authority {
    Known {
        key: VerifyingKey,
        digest: Digest,
    },
    /// eBay gave a key that only the TypeScript API checks a signature with.
    Foreign,
}

#[derive(Clone, Copy)]
enum Fault {
    /// eBay answered that it will not, with this status.
    Refused(u16),
    Unavailable,
}

impl Fault {
    fn outcome(self) -> Outcome {
        match self {
            Self::Refused(_) => Outcome::Refused,
            Self::Unavailable => Outcome::Unavailable,
        }
    }
}

/// What came of asking for a key, for everybody who waits for it. None while eBay is asked.
type Told = Option<(Option<Authority>, Asked)>;

struct Key {
    id: String,
    authority: Authority,
    since: Instant,
    /// Whether this host kept its name since eBay gave it, or is about to.
    is_named: bool,
}

/// What is counted for a minute.
#[derive(Eq, Hash, PartialEq)]
enum Counted {
    Known(String),
    /// All names that are not known, together.
    Others,
    /// Reading the names that are kept.
    Names,
}

/// What eBay said of its keys, and how often it was asked.
#[derive(Default)]
struct Book {
    /// The newest last. The name of one that is too old to be used is still known.
    keys: VecDeque<Key>,
    /// The names that were kept before this host started. They are known as well.
    earlier: HashSet<String>,
    /// Whether those were read, for everybody who waits for it. None where nobody does and they were not.
    reading: Option<Arc<OnceCell<bool>>>,
    /// The names eBay has no key for, and since when. The newest last.
    refused: VecDeque<(String, Instant)>,
    /// When a minute began and how often this was done in it.
    minutes: HashMap<Counted, (Instant, u32)>,
    /// The keys eBay is being asked for, by their names.
    asking: HashMap<String, watch::Receiver<Told>>,
}

enum Next {
    Use(Authority),
    Wait(watch::Receiver<Told>),
    /// eBay is not asked now.
    Stop(Outcome),
    /// This is counted already.
    Ask {
        is_known: bool,
    },
}

impl Book {
    fn next(&mut self, id: &str, now: Instant) -> Next {
        let key = self.keys.iter().find(|key| key.id == id);
        if let Some(key) = key.filter(|key| now - key.since < KEPT_FOR) {
            return Next::Use(key.authority.clone());
        }
        let is_known = key.is_some() || self.earlier.contains(id);
        if let Some(running) = self.asking.get(id) {
            return Next::Wait(running.clone());
        }
        let mut refused = self.refused.iter();
        if refused.any(|(name, since)| name == id && now - *since < REFUSED_FOR) {
            return Next::Stop(Outcome::Refused);
        }
        let what = match is_known {
            true => Counted::Known(id.to_owned()),
            false => Counted::Others,
        };
        match self.counts(what, now) {
            true => Next::Ask { is_known },
            false => Next::Stop(Outcome::Limited),
        }
    }

    /// Whether this may be done once more in its minute. It is counted then.
    fn counts(&mut self, what: Counted, now: Instant) -> bool {
        self.minutes.retain(|_, (since, _)| now - *since < MINUTE);
        let (_, times) = self.minutes.entry(what).or_insert((now, 0));
        let is_left = *times < TIMES;
        *times += u32::from(is_left);
        is_left
    }

    /// Where a notice with this key has to wait for the names that are kept, what it waits for.
    fn reading(&mut self, id: &str, now: Instant) -> Option<Arc<OnceCell<bool>>> {
        if self.keys.iter().any(|key| key.id == id) {
            return None;
        }
        if self.reading.is_none() && self.counts(Counted::Names, now) {
            self.reading = Some(Arc::default());
        }
        self.reading.clone()
    }

    fn key(&mut self, id: &str) -> Option<&mut Key> {
        self.keys.iter_mut().find(|key| key.id == id)
    }

    fn keep(&mut self, id: &str, authority: Authority, now: Instant) {
        self.keys.retain(|key| key.id != id);
        if self.keys.len() >= KEPT {
            self.keys.pop_front();
        }
        self.keys.push_back(Key {
            id: id.to_owned(),
            authority,
            since: now,
            is_named: false,
        });
    }

    fn refuse(&mut self, id: &str, now: Instant) {
        self.keys.retain(|key| key.id != id);
        self.earlier.remove(id);
        self.refused.retain(|(name, _)| name != id);
        if self.refused.len() >= KEPT {
            self.refused.pop_front();
        }
        self.refused.push_back((id.to_owned(), now));
    }
}

type Token = Arc<Zeroizing<String>>;

pub struct Keys {
    client: Client,
    application: Application,
    names: Option<Names>,
    token: Mutex<Option<(Token, Instant)>>,
    /// The one request for a token there is at a time. All that wait for it are told the same.
    minting: Mutex<Arc<OnceCell<Result<Token, Fault>>>>,
    book: Mutex<Book>,
}

fn locked<T>(what: &Mutex<T>) -> MutexGuard<'_, T> {
    what.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Keys {
    /// # Panics
    /// Where no HTTPS client can be made, which does not depend on what this is given.
    pub fn new(application: Application, names: Option<Names>) -> Self {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .pool_max_idle_per_host(0)
            .build();
        Self {
            client: client.expect("an HTTPS client with the roots it is built with"),
            application,
            names,
            token: Mutex::default(),
            minting: Mutex::default(),
            book: Mutex::default(),
        }
    }

    /// The key eBay knows by this name. None where eBay did not give it, or is not asked now.
    ///
    /// What has begun goes on without the one who asked, so that its answer is kept for the next.
    pub async fn of(self: &Arc<Self>, id: &str, asked: &mut Asked) -> Option<Authority> {
        self.read_names(id).await;
        let (running, is_own) = {
            let mut book = locked(&self.book);
            match book.next(id, Instant::now()) {
                Next::Use(authority) => return Some(authority),
                Next::Wait(running) => (running, false),
                Next::Stop(outcome) => {
                    asked.key = outcome;
                    return None;
                }
                Next::Ask { is_known } => (self.begun(&mut book, id, is_known), true),
            }
        };
        let (authority, by_it) = told(running).await?;
        if is_own {
            *asked = by_it;
        }
        authority
    }

    /// Learns what was known before this host started, once. Where that cannot be read, the host knows no name, as at
    /// its very first start.
    async fn read_names(&self, id: &str) {
        let Some(names) = &self.names else {
            return;
        };
        let Some(reading) = locked(&self.book).reading(id, Instant::now()) else {
            return;
        };
        let read = async {
            let names = names.read().await;
            let is_read = names.is_some();
            locked(&self.book)
                .earlier
                .extend(names.into_iter().flatten());
            is_read
        };
        if !*reading.get_or_init(|| read).await {
            // Whoever comes now reads anew.
            let mut book = locked(&self.book);
            if book
                .reading
                .as_ref()
                .is_some_and(|it| Arc::ptr_eq(it, &reading))
            {
                book.reading = None;
            }
        }
    }

    /// Keeps the name of a key once a notice it signed is kept, and again each time eBay has given it anew. A notice
    /// counts without that too.
    pub async fn keep_name(&self, id: &str) {
        let Some(names) = &self.names else {
            return;
        };
        match locked(&self.book).key(id) {
            Some(key) if !key.is_named => key.is_named = true,
            _ => return,
        }
        let mut naming = Naming {
            book: &self.book,
            id,
            is_kept: false,
        };
        naming.is_kept = names.keep(id).await;
    }

    fn begun(self: &Arc<Self>, book: &mut Book, id: &str, is_known: bool) -> watch::Receiver<Told> {
        let (tell, running) = watch::channel(None);
        book.asking.insert(id.to_owned(), running.clone());
        let begun = Begun {
            keys: self.clone(),
            id: id.to_owned(),
        };
        tokio::spawn(async move {
            let mut asked = Asked::default();
            let authority = begun.keys.fetched(&begun.id, is_known, &mut asked).await;
            drop(begun);
            tell.send_replace(Some((authority, asked)));
        });
        running
    }

    async fn fetched(&self, id: &str, is_known: bool, asked: &mut Asked) -> Option<Authority> {
        let token = self.token(&mut asked.token).await?;
        let address = format!(
            "{}{KEYS}{}",
            self.application.base,
            encode_uri_component(id)
        );
        let answer = ask(self.client.get(address).bearer_auth(token.as_str())).await;
        let authority = answer.and_then(|answer| read(&answer).ok_or(Fault::Unavailable));
        asked.key = authority
            .as_ref()
            .map_or_else(|fault| fault.outcome(), |_| Outcome::Succeeded);
        let mut book = locked(&self.book);
        match &authority {
            Ok(authority) => book.keep(id, authority.clone(), Instant::now()),
            // eBay has no key of this name.
            Err(Fault::Refused(404)) => book.refuse(id, Instant::now()),
            // eBay cannot read the name. It can read that of a key it gave before.
            Err(Fault::Refused(400)) if !is_known => book.refuse(id, Instant::now()),
            Err(_) => {}
        }
        authority.ok()
    }

    async fn token(&self, asked: &mut Outcome) -> Option<Token> {
        if let Some(token) = self.kept() {
            return Some(token);
        }
        let minting = locked(&self.minting).clone();
        let mint = async {
            if let Some(token) = self.kept() {
                return Ok(token);
            }
            let minted = self.minted().await;
            *asked = minted
                .as_ref()
                .map_or_else(|fault| fault.outcome(), |_| Outcome::Succeeded);
            minted
        };
        let minted = minting.get_or_init(|| mint).await.clone();
        // Whoever comes now asks anew.
        let mut now = locked(&self.minting);
        if Arc::ptr_eq(&now, &minting) {
            *now = Arc::default();
        }
        minted.ok()
    }

    fn kept(&self) -> Option<Token> {
        let token = locked(&self.token);
        let fresh = token.as_ref().filter(|(_, until)| *until > Instant::now());
        fresh.map(|(token, _)| token.clone())
    }

    async fn minted(&self) -> Result<Token, Fault> {
        let Application {
            id, secret, base, ..
        } = &self.application;
        let pair = Zeroizing::new(format!("{id}:{}", secret.as_str()));
        let request = self
            .client
            .post(format!("{base}{TOKENS}"))
            .header(
                header::AUTHORIZATION,
                format!("Basic {}", STANDARD.encode(pair.as_bytes())),
            )
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(WANTED);
        let answer = ask(request).await?;
        let (token, lasts) = token_of(&answer).ok_or(Fault::Unavailable)?;
        let token = Arc::new(token);
        let until = Instant::now() + Duration::from_secs(lasts.saturating_sub(MARGIN));
        *locked(&self.token) = Some((token.clone(), until));
        Ok(token)
    }
}

/// A name that is being kept. Unless that succeeds, the next notice tries again.
struct Naming<'a> {
    book: &'a Mutex<Book>,
    id: &'a str,
    is_kept: bool,
}

impl Drop for Naming<'_> {
    fn drop(&mut self) {
        if let Some(key) = locked(self.book).key(self.id) {
            key.is_named = self.is_kept;
        }
    }
}

/// A key eBay is asked for. However that ends, the next may ask again.
struct Begun {
    keys: Arc<Keys>,
    id: String,
}

impl Drop for Begun {
    fn drop(&mut self) {
        locked(&self.keys.book).asking.remove(&self.id);
    }
}

async fn told(mut running: watch::Receiver<Told>) -> Told {
    running.wait_for(Option::is_some).await.ok()?.clone()
}

/// eBay's answer, which is JSON.
async fn ask(request: RequestBuilder) -> Result<Value, Fault> {
    let request = request.header(header::ACCEPT_LANGUAGE, "en-US");
    let answered = async {
        let mut answer = request.send().await.map_err(|_| Fault::Unavailable)?;
        let status = answer.status();
        // `redirect: "error"`
        let is_elsewhere = matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308);
        let mut body = Vec::new();
        while let Some(part) = answer.chunk().await.map_err(|_| Fault::Unavailable)? {
            if body.len() + part.len() > LARGEST {
                return Err(Fault::Unavailable);
            }
            body.extend_from_slice(&part);
        }
        if is_elsewhere {
            return Err(Fault::Unavailable);
        }
        Ok((status, body))
    };
    let (status, body): (StatusCode, _) = timeout(LONGEST, answered)
        .await
        .map_err(|_| Fault::Unavailable)??;
    if !status.is_success() {
        return Err(Fault::Refused(status.as_u16()));
    }
    match notice::parse(&body) {
        Text::Json(answer) => Ok(answer),
        _ => Err(Fault::Unavailable),
    }
}

fn token_of(answer: &Value) -> Option<(Zeroizing<String>, u64)> {
    let token = answer["access_token"].as_str()?;
    let lasts = answer["expires_in"].as_f64()?;
    let is_token = !token.is_empty() && token.bytes().all(|it| it.is_ascii_graphic());
    let is_time = lasts.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&lasts);
    let lasts = (lasts as u64).min(LASTS_AT_MOST);
    (is_token && is_time).then(|| (Zeroizing::new(token.to_owned()), lasts))
}

/// A key as eBay writes it, or None for none that could be one.
fn read(answer: &Value) -> Option<Authority> {
    let digest = Digest::named(&answer["digest"])?;
    let key = answer["key"]
        .as_str()
        .filter(|_| is_ecdsa(&answer["algorithm"]))?;
    let key = key.replace("-----BEGIN PUBLIC KEY-----", "");
    let key = key.replace("-----END PUBLIC KEY-----", "");
    let key = unwrapped(&key.replace(js::is_whitespace, ""))?;
    Some(match VerifyingKey::from_public_key_der(&key) {
        Ok(key) => Authority::Known { key, digest },
        Err(_) => Authority::Foreign,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signature;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    const EXAMPLE: &str = include_str!("../../../tests/sdk-signed-example.json");

    fn example() -> Value {
        serde_json::from_str(EXAMPLE).unwrap()
    }

    /// The notice eBay's own library comes with.
    #[test]
    fn a_notice_ebay_signed_is_by_its_key() {
        let example = example();
        let signature = signature::read(example["header"].as_str()).unwrap();
        assert_eq!(signature.kid, example["kid"]);
        let Some(Authority::Known { key, digest }) = read(&example["keyResponse"]) else {
            panic!("the key was not read");
        };
        assert_eq!(digest, Digest::Sha1);
        let signed = notice::rewritten(&example["message"]);
        let is_signed =
            |text: &str| signature::is_by(&key, digest, text.as_bytes(), &signature.bytes);
        assert!(is_signed(&signed));
        assert!(!is_signed(&format!("{signed} ")));
        assert!(!signature::is_by(
            &key,
            Digest::Sha256,
            signed.as_bytes(),
            &signature.bytes
        ));
        let mut more = signature.bytes.clone();
        more.push(0);
        assert!(!signature::is_by(&key, digest, signed.as_bytes(), &more));
    }

    #[test]
    fn what_is_no_key_is_not_kept() {
        let good = example()["keyResponse"].clone();
        for (member, value, is_key) in [
            ("algorithm", json!("ec"), true),
            ("algorithm", json!("RSA"), false),
            ("digest", json!("SHA512"), false),
            ("key", json!("bad"), false),
            ("key", json!(null), false),
            ("key", json!(""), false),
            // It is Base64, so the TypeScript API is asked what it is.
            ("key", json!("AAAA"), true),
        ] {
            let mut answer = good.clone();
            answer[member] = value;
            assert_eq!(read(&answer).is_some(), is_key, "{member}");
        }
        assert!(matches!(
            read(&json!({ "algorithm": "ECDSA", "digest": "SHA1", "key": "AAAA" })),
            Some(Authority::Foreign)
        ));
    }

    #[test]
    fn a_token_is_used_only_as_ebay_writes_one() {
        for (answer, lasts) in [
            (
                json!({ "access_token": "a", "expires_in": 7200 }),
                Some(7200),
            ),
            (
                json!({ "access_token": "a", "expires_in": 1e15 }),
                Some(LASTS_AT_MOST),
            ),
            (json!({ "access_token": "a", "expires_in": 0 }), None),
            (json!({ "access_token": "a", "expires_in": 1.5 }), None),
            (json!({ "access_token": "a", "expires_in": "7200" }), None),
            (json!({ "access_token": "a b", "expires_in": 7200 }), None),
            (json!({ "access_token": "", "expires_in": 7200 }), None),
            (json!(null), None),
        ] {
            assert_eq!(token_of(&answer).map(|(_, lasts)| lasts), lasts, "{answer}");
        }
    }

    /// An eBay that counts what it is asked and gives each answer after a moment.
    async fn ebay(token: u16, key: u16) -> (Arc<Keys>, Arc<AtomicUsize>, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tokens, keys) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let counted = (tokens.clone(), keys.clone());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let (tokens, keys) = counted.clone();
                tokio::spawn(async move {
                    let mut asked = Vec::new();
                    let mut part = [0; 1024];
                    while !String::from_utf8_lossy(&asked).contains("\r\n\r\n") {
                        let read = stream.read(&mut part).await.unwrap_or(0);
                        asked.extend_from_slice(&part[..read]);
                    }
                    let asked = String::from_utf8_lossy(&asked).to_ascii_lowercase();
                    assert!(asked.contains("accept-language: en-us"));
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let (status, body) = if asked.starts_with("post /identity/v1/oauth2/token ") {
                        tokens.fetch_add(1, Ordering::SeqCst);
                        assert!(asked.contains("authorization: basic yzpz"));
                        (token, json!({ "access_token": "t", "expires_in": 7200 }))
                    } else {
                        keys.fetch_add(1, Ordering::SeqCst);
                        assert!(asked.contains("authorization: bearer t"));
                        (key, example()["keyResponse"].clone())
                    };
                    let body = body.to_string();
                    let answer = format!(
                        "HTTP/1.1 {status} A\r\nlocation: /\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(answer.as_bytes()).await;
                });
            }
        });
        let application = Application {
            id: "c".into(),
            secret: Zeroizing::new("s".into()),
            environment: "sandbox",
            base,
        };
        (Arc::new(Keys::new(application, None)), tokens, keys)
    }

    #[tokio::test]
    async fn notices_that_come_together_ask_once() {
        let (ebay, tokens, keys) = ebay(200, 200).await;
        let mut asked = [Asked::default(); 4];
        let [a, b, c, d] = &mut asked;
        let all = tokio::join!(
            ebay.of("k", a),
            ebay.of("k", b),
            ebay.of("k", c),
            ebay.of("l", d)
        );
        assert!(all.0.is_some() && all.1.is_some() && all.2.is_some() && all.3.is_some());
        assert_eq!(
            (tokens.load(Ordering::SeqCst), keys.load(Ordering::SeqCst)),
            (1, 2)
        );
        let asked_for_keys = asked.iter().filter(|it| it.key == Outcome::Succeeded);
        assert_eq!(asked_for_keys.count(), 2);
        let mut later = Asked::default();
        assert!(ebay.of("k", &mut later).await.is_some());
        assert_eq!(later, Asked::default());
        assert!(locked(&ebay.book).asking.is_empty());
    }

    #[tokio::test]
    async fn a_request_that_has_begun_ends_without_its_asker() {
        let (ebay, tokens, keys) = ebay(200, 200).await;
        let short = Duration::from_millis(5);
        let counts = || (tokens.load(Ordering::SeqCst), keys.load(Ordering::SeqCst));
        // Each leaves before eBay has answered, and the next finds the request that runs.
        for _ in 0..3 {
            let asked = &mut Asked::default();
            assert!(timeout(short, ebay.of("k", asked)).await.is_err());
        }
        assert!(
            timeout(short, ebay.of("l", &mut Asked::default()))
                .await
                .is_err()
        );
        let mut asked = Asked::default();
        assert!(ebay.of("k", &mut asked).await.is_some());
        assert!(ebay.of("l", &mut asked).await.is_some());
        assert_eq!(asked, Asked::default());
        assert_eq!(counts(), (1, 2));
        // Nobody waits for this one at its end, and it is kept.
        assert!(timeout(short, ebay.of("m", &mut asked)).await.is_err());
        while !locked(&ebay.book).asking.is_empty() {
            tokio::time::sleep(short).await;
        }
        assert!(ebay.of("m", &mut asked).await.is_some());
        assert_eq!(counts(), (1, 3));
    }

    #[tokio::test]
    async fn a_failure_is_told_and_only_a_name_without_a_key_is_kept() {
        use Outcome::{NotAttempted, Refused, Succeeded, Unavailable};
        for (token, key, told) in [
            (403, 200, (Refused, NotAttempted)),
            (302, 200, (Unavailable, NotAttempted)),
            (200, 403, (Succeeded, Refused)),
            (200, 404, (Succeeded, Refused)),
            (200, 400, (Succeeded, Refused)),
            (200, 308, (Succeeded, Unavailable)),
        ] {
            let (ebay, tokens, keys) = ebay(token, key).await;
            for turn in 1..=2 {
                let mut asked = Asked::default();
                assert!(ebay.of("k", &mut asked).await.is_none());
                let again = if turn == 2 && token == 200 {
                    NotAttempted
                } else {
                    told.0
                };
                assert_eq!(
                    (asked.token, asked.key),
                    (again, told.1),
                    "{token} {key} {turn}"
                );
                let of_keys = match (token, key) {
                    (200, 400 | 404) => 1,
                    (200, _) => turn,
                    _ => 0,
                };
                assert_eq!(keys.load(Ordering::SeqCst), of_keys);
                let of_tokens = if token == 200 { 1 } else { turn };
                assert_eq!(tokens.load(Ordering::SeqCst), of_tokens);
            }
        }
    }

    #[tokio::test]
    async fn ebay_is_asked_for_a_few_names_in_a_minute() {
        let (ebay, tokens, keys) = ebay(200, 200).await;
        for name in ["a", "b", "c", "d", "e"] {
            assert!(ebay.of(name, &mut Asked::default()).await.is_some());
        }
        let mut asked = Asked::default();
        assert!(ebay.of("f", &mut asked).await.is_none());
        let limited = Asked {
            token: Outcome::NotAttempted,
            key: Outcome::Limited,
        };
        assert_eq!(asked, limited);
        assert!(ebay.of("a", &mut Asked::default()).await.is_some());
        assert_eq!(
            (tokens.load(Ordering::SeqCst), keys.load(Ordering::SeqCst)),
            (1, 5)
        );
    }

    /// What `next` says, in a word.
    fn next(book: &mut Book, id: &str, now: Instant) -> &'static str {
        match book.next(id, now) {
            Next::Use(_) => "use",
            Next::Wait(_) => "wait",
            Next::Stop(outcome) => outcome.name(),
            Next::Ask { is_known: true } => "ask again",
            Next::Ask { is_known: false } => "ask",
        }
    }

    #[test]
    fn each_known_name_is_counted_by_itself_and_the_others_together() {
        let mut book = Book::default();
        let start = Instant::now();
        let hour = start + KEPT_FOR;
        for id in ["a", "b"] {
            book.keep(id, Authority::Foreign, start);
            assert_eq!(next(&mut book, id, hour - Duration::from_nanos(1)), "use");
        }
        for number in 0..TIMES {
            assert_eq!(next(&mut book, "a", hour), "ask again");
            assert_eq!(next(&mut book, &format!("new-{number}"), hour), "ask");
        }
        let last = hour + MINUTE - Duration::from_nanos(1);
        for (id, said) in [("a", "limited"), ("new", "limited"), ("b", "ask again")] {
            assert_eq!(next(&mut book, id, last), said, "{id}");
        }
        // A minute goes by what was asked first in it, and what was not asked does not count.
        let later = hour + MINUTE;
        for (id, said) in [("a", "ask again"), ("new", "ask")] {
            assert_eq!(next(&mut book, id, later), said, "{id}");
        }
        assert_eq!(book.minutes.len(), 3);
        // One that runs is shared, whatever was counted.
        let running = watch::channel(None).1;
        book.asking.insert("new".into(), running);
        for _ in 0..2 * TIMES {
            assert_eq!(next(&mut book, "new", later), "wait");
        }
        assert_eq!(next(&mut book, "newer", later), "ask");
    }

    #[test]
    fn a_name_that_was_kept_before_is_known() {
        let mut book = Book::default();
        let now = Instant::now();
        book.earlier = ["a", "b"].map(str::to_owned).into();
        for number in 0..TIMES {
            assert_eq!(next(&mut book, &format!("new-{number}"), now), "ask");
            assert_eq!(next(&mut book, "a", now), "ask again");
        }
        for (id, said) in [("new", "limited"), ("a", "limited"), ("b", "ask again")] {
            assert_eq!(next(&mut book, id, now), said, "{id}");
        }
        // eBay no longer has it.
        book.refuse("b", now);
        assert_eq!(next(&mut book, "b", now), "refused");
        assert_eq!(next(&mut book, "b", now + REFUSED_FOR), "ask");
    }

    #[test]
    fn the_names_are_read_together_and_not_for_a_key_that_is_here() {
        let mut book = Book::default();
        let now = Instant::now();
        book.keep("a", Authority::Foreign, now);
        assert!(book.reading("a", now).is_none());
        let one = book.reading("b", now).unwrap();
        assert!(Arc::ptr_eq(&one, &book.reading("c", now).unwrap()));
        for _ in 1..TIMES {
            book.reading = None;
            assert!(book.reading("b", now).is_some());
        }
        book.reading = None;
        assert!(book.reading("b", now).is_none());
        assert!(book.reading("b", now + MINUTE).is_some());
    }

    #[test]
    fn a_name_that_was_not_kept_is_tried_again() {
        let book = Mutex::new(Book::default());
        locked(&book).keep("a", Authority::Foreign, Instant::now());
        for is_kept in [false, true] {
            locked(&book).key("a").unwrap().is_named = true;
            drop(Naming {
                book: &book,
                id: "a",
                is_kept,
            });
            assert_eq!(locked(&book).key("a").unwrap().is_named, is_kept);
        }
        // eBay gave it anew.
        locked(&book).keep("a", Authority::Foreign, Instant::now());
        assert!(!locked(&book).key("a").unwrap().is_named);
    }

    #[test]
    fn a_name_without_a_key_is_remembered_for_ten_minutes() {
        let mut book = Book::default();
        let start = Instant::now();
        book.keep("a", Authority::Foreign, start);
        book.refuse("a", start);
        for _ in 0..2 * TIMES {
            assert_eq!(next(&mut book, "a", start), "refused");
        }
        let end = start + REFUSED_FOR;
        assert_eq!(
            next(&mut book, "a", end - Duration::from_nanos(1)),
            "refused"
        );
        // It is no longer a known one.
        assert_eq!(next(&mut book, "a", end), "ask");
    }

    #[tokio::test]
    async fn a_name_ebay_cannot_read_is_remembered_unless_it_was_known() {
        for (status, is_known, said) in [
            (400, true, "ask again"),
            (400, false, "refused"),
            (404, true, "refused"),
            (404, false, "refused"),
            (403, false, "ask"),
        ] {
            let (ebay, ..) = ebay(200, status).await;
            if is_known {
                locked(&ebay.book).keep("k", Authority::Foreign, Instant::now());
            }
            let mut asked = Asked::default();
            assert!(ebay.fetched("k", is_known, &mut asked).await.is_none());
            assert_eq!(asked.key, Outcome::Refused);
            // The key is used for an hour. After that the name is known or not.
            let mut book = locked(&ebay.book);
            for key in &mut book.keys {
                key.since -= KEPT_FOR;
            }
            let found = next(&mut book, "k", Instant::now());
            assert_eq!(found, said, "{status} {is_known}");
        }
    }

    #[test]
    fn the_newest_names_are_kept() {
        let mut book = Book::default();
        let now = Instant::now();
        for number in 0..KEPT {
            book.keep(&format!("key {number}"), Authority::Foreign, now);
            book.refuse(&format!("none {number}"), now);
        }
        // Written again, a name is the newest.
        book.keep("key 0", Authority::Foreign, now);
        book.refuse("none 0", now);
        book.keep("key", Authority::Foreign, now);
        book.refuse("none", now);
        for (id, said) in [
            ("key 0", "use"),
            ("key 1", "ask"),
            ("key 2", "use"),
            ("key", "use"),
            ("none 0", "refused"),
            ("none 1", "ask"),
            ("none 2", "refused"),
            ("none", "refused"),
        ] {
            assert_eq!(next(&mut book, id, now), said, "{id}");
        }
        assert_eq!((book.keys.len(), book.refused.len()), (KEPT, KEPT));
    }
}
