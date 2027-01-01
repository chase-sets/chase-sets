//! The keys eBay signs its notices with, asked for at eBay with the deployment's own application
//! (`createEbayDeletionKeyAuthority`).

use crate::{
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
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};
use tokio::{
    sync::{OnceCell, OwnedSemaphorePermit, Semaphore, watch},
    time::timeout,
};
use zeroize::Zeroizing;

/// The longest one request to eBay may take, its answer included, and the most bytes that may have.
const LONGEST: Duration = Duration::from_secs(5);
const LARGEST: usize = 64 * 1024;
/// For how many keys eBay is asked at once, and how long another waits for its turn.
const PLACES: usize = 8;
const WAIT: Duration = Duration::from_secs(5);
/// How many keys are kept, and for how long.
const KEPT: usize = 128;
const KEPT_FOR: Duration = Duration::from_secs(60 * 60);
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
    Succeeded,
}

impl Outcome {
    pub fn name(self) -> &'static str {
        match self {
            Self::NotAttempted => "not-attempted",
            Self::Unavailable => "unavailable",
            Self::Refused => "refused",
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
    /// eBay answered that it will not.
    Refused,
    Unavailable,
}

impl Fault {
    fn outcome(self) -> Outcome {
        match self {
            Self::Refused => Outcome::Refused,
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
}

type Token = Arc<Zeroizing<String>>;

pub struct Keys {
    client: Client,
    application: Application,
    places: Arc<Semaphore>,
    token: Mutex<Option<(Token, Instant)>>,
    /// The one request for a token there is at a time. All that wait for it are told the same.
    minting: Mutex<Arc<OnceCell<Result<Token, Fault>>>>,
    /// The newest last.
    keys: Mutex<VecDeque<Key>>,
    /// The keys eBay is being asked for, by their names.
    asking: Mutex<HashMap<String, watch::Receiver<Told>>>,
}

fn locked<T>(what: &Mutex<T>) -> MutexGuard<'_, T> {
    what.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Keys {
    /// # Panics
    /// Where no HTTPS client can be made, which does not depend on what this is given.
    pub fn new(application: Application) -> Self {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .pool_max_idle_per_host(0)
            .build();
        Self {
            client: client.expect("an HTTPS client with the roots it is built with"),
            application,
            places: Arc::new(Semaphore::new(PLACES)),
            token: Mutex::default(),
            minting: Mutex::default(),
            keys: Mutex::default(),
            asking: Mutex::default(),
        }
    }

    /// The key eBay knows by this name. None where eBay did not give it, which is not kept.
    ///
    /// What has begun goes on without the one who asked, so that its answer is kept for the next.
    pub async fn of(self: &Arc<Self>, id: &str, asked: &mut Asked) -> Option<Authority> {
        if let Some(known) = self.known(id) {
            return Some(known);
        }
        let running = locked(&self.asking).get(id).cloned();
        if let Some(running) = running {
            return told(running).await?.0;
        }
        let place = timeout(WAIT, self.places.clone().acquire_owned()).await;
        let (running, is_own) = self.begun(id, place.ok().and_then(Result::ok))?;
        let (authority, by_it) = told(running).await?;
        if is_own {
            *asked = by_it;
        }
        authority
    }

    /// The request for this key, and whether it began only now. None without a place for it.
    fn begun(
        self: &Arc<Self>,
        id: &str,
        place: Option<OwnedSemaphorePermit>,
    ) -> Option<(watch::Receiver<Told>, bool)> {
        let mut asking = locked(&self.asking);
        // Another may have got it, or begun, while this one waited.
        if let Some(known) = self.known(id) {
            return Some((
                watch::channel(Some((Some(known), Asked::default()))).1,
                false,
            ));
        }
        if let Some(running) = asking.get(id) {
            return Some((running.clone(), false));
        }
        let place = place?;
        let (tell, running) = watch::channel(None);
        asking.insert(id.to_owned(), running.clone());
        let begun = Begun {
            keys: self.clone(),
            id: id.to_owned(),
        };
        tokio::spawn(async move {
            let mut asked = Asked::default();
            let authority = begun.keys.fetched(&begun.id, &mut asked).await;
            drop((begun, place));
            tell.send_replace(Some((authority, asked)));
        });
        Some((running, true))
    }

    fn known(&self, id: &str) -> Option<Authority> {
        let mut keys = locked(&self.keys);
        keys.retain(|key| key.since.elapsed() < KEPT_FOR);
        let known = keys.iter().find(|key| key.id == id);
        known.map(|key| key.authority.clone())
    }

    fn keep(&self, id: &str, authority: Authority) {
        let mut keys = locked(&self.keys);
        keys.retain(|key| key.id != id);
        if keys.len() >= KEPT {
            keys.pop_front();
        }
        keys.push_back(Key {
            id: id.to_owned(),
            authority,
            since: Instant::now(),
        });
    }

    async fn fetched(&self, id: &str, asked: &mut Asked) -> Option<Authority> {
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
        let authority = authority.ok()?;
        self.keep(id, authority.clone());
        Some(authority)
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
        let Application { id, secret, base } = &self.application;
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

/// A key eBay is asked for. However that ends, the next may ask again.
struct Begun {
    keys: Arc<Keys>,
    id: String,
}

impl Drop for Begun {
    fn drop(&mut self) {
        locked(&self.keys.asking).remove(&self.id);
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
        return Err(Fault::Refused);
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
            base,
        };
        (Arc::new(Keys::new(application)), tokens, keys)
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
        assert!(locked(&ebay.asking).is_empty());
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
        while !locked(&ebay.asking).is_empty() {
            tokio::time::sleep(short).await;
        }
        assert!(ebay.known("m").is_some());
        assert_eq!(counts(), (1, 3));
        assert_eq!(ebay.places.available_permits(), PLACES);
    }

    #[tokio::test]
    async fn one_that_leaves_before_its_turn_has_asked_nothing() {
        let (ebay, tokens, keys) = ebay(200, 200).await;
        let places = ebay.places.clone().acquire_many_owned(PLACES as u32);
        let places = places.await.unwrap();
        let short = Duration::from_millis(5);
        let mut asked = [Asked::default(); 2];
        let [left, stays] = &mut asked;
        let (gone, told, ()) = tokio::join!(
            timeout(short, ebay.of("k", left)),
            ebay.of("l", stays),
            async {
                tokio::time::sleep(4 * short).await;
                drop(places);
            }
        );
        assert!(gone.is_err() && told.is_some());
        assert_eq!(asked[1].key, Outcome::Succeeded);
        assert_eq!(tokens.load(Ordering::SeqCst), 1);
        assert_eq!(keys.load(Ordering::SeqCst), 1);
        assert!(ebay.known("k").is_none() && locked(&ebay.asking).is_empty());
    }

    #[tokio::test]
    async fn a_failure_is_told_and_not_kept() {
        use Outcome::{NotAttempted, Refused, Succeeded, Unavailable};
        for (token, key, told) in [
            (403, 200, (Refused, NotAttempted)),
            (302, 200, (Unavailable, NotAttempted)),
            (200, 404, (Succeeded, Refused)),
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
                let of_keys = if token == 200 { turn } else { 0 };
                assert_eq!(keys.load(Ordering::SeqCst), of_keys);
                let of_tokens = if token == 200 { 1 } else { turn };
                assert_eq!(tokens.load(Ordering::SeqCst), of_tokens);
            }
        }
    }

    #[tokio::test]
    async fn the_newest_keys_are_kept() {
        let (ebay, ..) = ebay(200, 200).await;
        for number in 0..=KEPT {
            ebay.keep(&number.to_string(), Authority::Foreign);
        }
        assert!(ebay.known("0").is_none());
        assert!(ebay.known("1").is_some() && ebay.known(&KEPT.to_string()).is_some());
    }
}
