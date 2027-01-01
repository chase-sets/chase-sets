//! What the native hosts do to an S3 bucket. They keep private objects, read them again, delete
//! them and check that they are gone, as `private-object-store.ts` does, and they keep public
//! objects and read them again, as `index.ts` does. A fault never carries a key, a credential or what the
//! provider said.
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, Utc};
use hmac::{Hmac, KeyInit, Mac};
use md5::Md5;
use reqwest::{Client, Method, Response, Url, redirect::Policy};
use sha2::{Digest, Sha256};
use std::{future::Future, time::Duration};

#[cfg(test)]
mod tests;
mod xml;

const NAMESPACE: &str = "http://s3.amazonaws.com/doc/2006-03-01/";
const DELETE: &str = "delete=";

/// One request, connecting and reading its reply included. Half of `LIMIT`, so that one
/// without an answer is made again.
const REQUEST: Duration = Duration::from_secs(5);
/// The longest any call may take, every attempt included.
pub const LIMIT: Duration = Duration::from_secs(10);
/// The same two for a `patient` bucket, which takes as long as the incumbent lets a private object take.
const PATIENT_REQUEST: Duration = Duration::from_secs(14);
pub const PATIENT_LIMIT: Duration = Duration::from_secs(30);
/// `PRIVATE_OBJECT_CACHE_CONTROL`
const UNCACHED: &str = "private, no-store";
const ATTEMPTS: u32 = 3;
/// Before the second attempt, and twice as long before the third.
const PAUSE: Duration = Duration::from_millis(250);

/// `MAX_PRIVATE_DELETE_KEYS`
const MOST_KEYS: usize = 1000;
/// `MAX_KEY_BYTES`
const LONGEST_KEY: usize = 1024;
/// Far above what a report on the few keys of one call takes.
const LARGEST_REPLY: usize = 1 << 16;

/// Why it is not known that every key is gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// No answer in time.
    Deadline,
    /// No connection, or it ended before the whole answer came.
    Transport,
    Denied,
    Throttled,
    /// Any other refusal.
    Provider,
    /// The bucket took the request, and its answer does not say what became of
    /// every key. Also a key this crate does not send.
    Invalid,
}

impl Fault {
    /// The incumbent's `PrivateObjectFailureCode`, safe to store and to log.
    pub fn code(self) -> &'static str {
        match self {
            Self::Deadline => "deadline-exceeded",
            Self::Transport => "transport-failed",
            Self::Denied => "access-denied",
            Self::Throttled => "throttled",
            Self::Provider => "provider-error",
            Self::Invalid => "invalid-response",
        }
    }
}

/// The host's settings for the bucket. Both credentials are required: none are
/// looked for elsewhere.
#[derive(Clone, Copy)]
pub struct Settings<'a> {
    pub bucket: &'a str,
    pub region: &'a str,
    /// Without one, the region's own at AWS.
    pub endpoint: Option<&'a str>,
    pub access_key_id: &'a str,
    pub secret_access_key: &'a str,
    /// Names the bucket in the path rather than in the host.
    pub path_style: bool,
}

pub struct Bucket {
    client: Client,
    origin: Url,
    /// `origin`'s host and port, as a request names them.
    host: String,
    /// Before a key's slash: empty when the host names the bucket.
    path: String,
    region: String,
    key_id: String,
    secret: String,
    request: Duration,
    limit: Duration,
    pause: Duration,
}

/// An object that anyone may read.
#[derive(Debug, Clone, Copy)]
pub struct Public<'a> {
    pub key: &'a str,
    pub bytes: &'a [u8],
    pub content_type: &'a str,
    pub cache_control: &'a str,
}

/// An object that only whoever holds the bucket's credentials may read.
#[derive(Debug, Clone, Copy)]
pub struct Private<'a> {
    pub key: &'a str,
    pub bytes: &'a [u8],
    pub content_type: &'a str,
}

/// What a bucket keeps under a key.
#[derive(Debug, PartialEq, Eq)]
pub struct Object {
    /// None where the bucket names none that is text.
    pub content_type: Option<String>,
    /// None for more bytes than were asked for.
    pub bytes: Option<Vec<u8>>,
}

/// One request, but for what every request has.
#[derive(Default)]
struct Asked<'a> {
    method: Method,
    key: &'a str,
    query: &'a str,
    /// In order, by lower-case name.
    headers: &'a [(&'a str, &'a str)],
    body: &'a [u8],
}

/// What is left of an answer once it is read.
struct Answer {
    status: u16,
    /// None for a body that is not one whole document, and for one not read.
    document: Option<xml::Element>,
}

struct Miss {
    fault: Fault,
    /// Whether the same request may do better a moment later.
    passing: bool,
}

impl Miss {
    fn lasting(fault: Fault) -> Self {
        Self {
            fault,
            passing: false,
        }
    }
}

impl From<reqwest::Error> for Miss {
    fn from(error: reqwest::Error) -> Self {
        Self {
            fault: if error.is_timeout() {
                Fault::Deadline
            } else {
                Fault::Transport
            },
            passing: true,
        }
    }
}

impl Answer {
    fn taken(&self) -> bool {
        (200..300).contains(&self.status)
    }

    fn error(&self) -> Option<&xml::Element> {
        self.document.as_ref().filter(|root| root.name == "Error")
    }

    fn code(&self) -> Option<&str> {
        self.error()?.only("Code")
    }

    /// Why this is not the answer that was asked for.
    fn miss(&self) -> Miss {
        if self.taken() && self.error().is_none() {
            return Miss::lasting(Fault::Invalid);
        }
        Miss {
            fault: refusal(self.status, self.code()),
            passing: self.taken()
                || matches!(self.status, 429 | 500 | 502 | 503 | 504)
                || self.code() == Some("RequestTimeout"),
        }
    }
}

/// `joinPublicUrl` of `index.ts`: where anyone reads the object `key` of a bucket whose objects are
/// read under `base`.
pub fn address(base: &str, key: &str) -> String {
    let mut url = format!("{}/", base.trim_end_matches('/'));
    for byte in key.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' => url.push(byte.into()),
            // What `encodeURIComponent` leaves as it is, and what parts a key.
            b'/' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                url.push(byte.into());
            }
            _ => url.push_str(&format!("%{byte:02X}")),
        }
    }
    url
}

/// `providerFailureCode`
fn refusal(status: u16, code: Option<&str>) -> Fault {
    match (status, code) {
        (403, _) | (_, Some("AccessDenied")) => Fault::Denied,
        (429 | 503, _) | (_, Some("SlowDown" | "ServiceUnavailable")) => Fault::Throttled,
        _ => Fault::Provider,
    }
}

impl Bucket {
    /// None for a setting that cannot be used, or an endpoint other than an HTTPS
    /// origin. Plain HTTP is taken to this machine only, for a stand-in.
    ///
    /// A bucket with a dot in its name is refused: no certificate covers its host.
    pub fn new(settings: Settings<'_>) -> Option<Self> {
        let Settings {
            bucket,
            region,
            endpoint,
            access_key_id,
            secret_access_key,
            path_style,
        } = settings;
        let label = |text: &str| {
            let edge = |b: Option<u8>| b.is_some_and(|b| b != b'-');
            edge(text.bytes().next())
                && edge(text.bytes().last())
                && text
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        };
        let credential =
            |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_graphic());
        if !label(bucket)
            || !(3..=63).contains(&bucket.len())
            || !label(region)
            || !credential(access_key_id)
            || !credential(secret_access_key)
        {
            return None;
        }
        let own = format!("https://s3.{region}.amazonaws.com");
        let mut origin = origin(endpoint.unwrap_or(&own))?;
        let in_host = origin
            .domain()
            .filter(|domain| !path_style && *domain != "localhost")
            .map(|domain| format!("{bucket}.{domain}"));
        let path = match in_host {
            Some(host) => {
                origin.set_host(Some(&host)).ok()?;
                String::new()
            }
            None => format!("/{bucket}"),
        };
        let host = match origin.port() {
            Some(port) => format!("{}:{port}", origin.host_str()?),
            None => origin.host_str()?.to_owned(),
        };
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .pool_max_idle_per_host(0)
            .build()
            .ok()?;
        Some(Self {
            client,
            origin,
            host,
            path,
            region: region.to_owned(),
            key_id: access_key_id.to_owned(),
            secret: secret_access_key.to_owned(),
            request: REQUEST,
            limit: LIMIT,
            pause: PAUSE,
        })
    }

    /// The same bucket for a caller who cannot ask again: every call may take longer.
    pub fn patient(self) -> Self {
        Self {
            request: PATIENT_REQUEST,
            limit: PATIENT_LIMIT,
            ..self
        }
    }

    /// Asks the bucket to delete every key. Ok once it reports each of them
    /// deleted or not there; that is its word, which `absent` checks. After a
    /// fault some may be gone. Safe to repeat.
    pub async fn delete(&self, keys: &[String]) -> Result<(), Fault> {
        sendable(keys)?;
        let objects: String = keys
            .iter()
            .map(|key| format!("<Object><Key>{key}</Key></Object>"))
            .collect();
        let body = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Delete xmlns=\"{NAMESPACE}\">{objects}<Quiet>false</Quiet></Delete>"
        );
        let ask = || async {
            let md5 = STANDARD.encode(Md5::digest(&body));
            let asked = Asked {
                method: Method::POST,
                query: DELETE,
                headers: &[("content-md5", &md5), ("content-type", "application/xml")],
                body: body.as_bytes(),
                ..Asked::default()
            };
            let answer = document(self.send(&asked).await?).await?;
            match &answer.document {
                Some(report) if answer.taken() && report.name == "DeleteResult" => {
                    reported(report, keys).map_err(Miss::lasting)
                }
                _ => Err(answer.miss()),
            }
        };
        within(self.limit, self.tried(ask)).await
    }

    /// Whether the bucket says of every key, one after another, that there is no
    /// such key. False once one of them is still there.
    pub async fn absent(&self, keys: &[String]) -> Result<bool, Fault> {
        sendable(keys)?;
        let all = async {
            for key in keys {
                let ask = || async {
                    let reply = self
                        .send(&Asked {
                            key,
                            ..Asked::default()
                        })
                        .await?;
                    let answer = read(reply).await?;
                    match answer.code() {
                        _ if answer.taken() => Ok(false),
                        // Any other 404 may be about the bucket, or not from it.
                        Some("NoSuchKey") if answer.status == 404 => Ok(true),
                        _ => Err(answer.miss()),
                    }
                };
                if !self.tried(ask).await? {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        within(self.limit, all).await
    }

    /// Keeps the object in place of any other of its key. Safe to repeat.
    pub async fn put(&self, object: Public<'_>) -> Result<(), Fault> {
        let headers = [
            ("cache-control", object.cache_control),
            ("content-type", object.content_type),
            ("x-amz-acl", "public-read"),
        ];
        self.kept(object.key, object.bytes, &headers).await
    }

    /// The same with a private object. After `Fault::Deadline`, `Fault::Transport` and `Fault::Invalid`
    /// it may be there all the same.
    pub async fn put_private(&self, object: Private<'_>) -> Result<(), Fault> {
        let headers = [
            ("cache-control", UNCACHED),
            ("content-type", object.content_type),
        ];
        self.kept(object.key, object.bytes, &headers).await
    }

    async fn kept(&self, key: &str, body: &[u8], headers: &[(&str, &str)]) -> Result<(), Fault> {
        sendable(&[key.to_owned()])?;
        let ask = || async {
            let asked = Asked {
                method: Method::PUT,
                key,
                headers,
                body,
                ..Asked::default()
            };
            let answer = read(self.send(&asked).await?).await?;
            answer.taken().then_some(()).ok_or_else(|| answer.miss())
        };
        within(self.limit, self.tried(ask)).await
    }

    /// The object of this key, or None where there is none. One of more than `most` bytes is
    /// `Fault::Invalid`.
    pub async fn get(&self, key: &str, most: usize) -> Result<Option<Vec<u8>>, Fault> {
        match self.object(key, most).await? {
            Some(object) => object.bytes.map(Some).ok_or(Fault::Invalid),
            None => Ok(None),
        }
    }

    /// The same with the type it was kept with. Of an object of more than `most` bytes the rest is not
    /// read.
    pub async fn object(&self, key: &str, most: usize) -> Result<Option<Object>, Fault> {
        self.found(key, most, |_| true).await
    }

    /// The same of a private object, which is not there only where the bucket says that there is no such
    /// key. Any other 404 may be about the bucket, or not from it.
    pub async fn private_object(&self, key: &str, most: usize) -> Result<Option<Object>, Fault> {
        let is_missing = |answer: &Answer| answer.code() == Some("NoSuchKey");
        self.found(key, most, is_missing).await
    }

    async fn found(
        &self,
        key: &str,
        most: usize,
        is_missing: impl Fn(&Answer) -> bool,
    ) -> Result<Option<Object>, Fault> {
        sendable(&[key.to_owned()])?;
        let ask = || async {
            let mut reply = self
                .send(&Asked {
                    key,
                    ..Asked::default()
                })
                .await?;
            if !reply.status().is_success() {
                let answer = document(reply).await?;
                return match answer.status {
                    404 if is_missing(&answer) => Ok(None),
                    _ => Err(answer.miss()),
                };
            }
            let content_type = reply.headers().get("content-type");
            let content_type = content_type.and_then(|name| name.to_str().ok());
            let content_type = content_type.map(str::to_owned);
            let object = |bytes| {
                Ok(Some(Object {
                    content_type,
                    bytes,
                }))
            };
            let length = usize::try_from(reply.content_length().unwrap_or_default());
            let Some(length) = length.ok().filter(|length| *length <= most) else {
                return object(None);
            };
            let mut bytes = Vec::with_capacity(length);
            while let Some(part) = reply.chunk().await? {
                if bytes.len() + part.len() > most {
                    return object(None);
                }
                bytes.extend_from_slice(&part);
            }
            object(Some(bytes))
        };
        within(self.limit, self.tried(ask)).await
    }

    /// Asks again, a little later each time, while what went wrong may pass.
    async fn tried<T, Reply>(&self, ask: impl Fn() -> Reply) -> Result<T, Fault>
    where
        // Not `AsyncFn`: its futures can't be shown to be `Send`, which an API's answer has to be.
        Reply: Future<Output = Result<T, Miss>>,
    {
        let mut pause = self.pause;
        for _ in 1..ATTEMPTS {
            match ask().await {
                Err(miss) if miss.passing => tokio::time::sleep(pause).await,
                done => return done.map_err(|miss| miss.fault),
            }
            pause *= 2;
        }
        ask().await.map_err(|miss| miss.fault)
    }

    /// One signed request. What it is answered is not read yet.
    async fn send(&self, asked: &Asked<'_>) -> Result<Response, Miss> {
        let at = Utc::now();
        let stamp = stamp(at);
        let payload = hex(&Sha256::digest(asked.body));
        let path = format!("{}/{}", self.path, asked.key);
        let mut url = self.origin.clone();
        url.set_path(&path);
        if !asked.query.is_empty() {
            url.set_query(Some(asked.query));
        }
        let mut headers = asked.headers.to_vec();
        headers.extend([
            ("host", self.host.as_str()),
            ("x-amz-content-sha256", &payload),
            ("x-amz-date", &stamp),
        ]);
        headers.sort_unstable();
        let signed = Signed {
            method: asked.method.as_str(),
            path: &path,
            query: asked.query,
            headers: &headers,
            payload: &payload,
        };
        let authorization = signed.authorization(at, &self.region, &self.key_id, &self.secret);
        let mut request = self.client.request(asked.method.clone(), url);
        request = request.timeout(self.request);
        for (name, value) in headers {
            // The client writes the host itself.
            if name != "host" {
                request = request.header(name, value);
            }
        }
        if asked.method != Method::GET {
            request = request.body(asked.body.to_vec());
        }
        let request = request.header("authorization", authorization);
        Ok(request.send().await?)
    }
}

/// An answer whose body only a refusal has to say something in.
async fn read(reply: Response) -> Result<Answer, Miss> {
    if reply.status().is_success() {
        return Ok(Answer {
            status: reply.status().as_u16(),
            document: None,
        });
    }
    document(reply).await
}

async fn document(mut reply: Response) -> Result<Answer, Miss> {
    let status = reply.status().as_u16();
    let mut read = Vec::new();
    while let Some(part) = reply.chunk().await? {
        if read.len() + part.len() > LARGEST_REPLY {
            return Err(Miss::lasting(Fault::Invalid));
        }
        read.extend_from_slice(&part);
    }
    Ok(Answer {
        status,
        document: std::str::from_utf8(&read).ok().and_then(xml::parse),
    })
}

/// Every key needs exactly one report, so a second one can neither hide a
/// refusal nor stand in for another key's.
fn reported(report: &xml::Element, keys: &[String]) -> Result<(), Fault> {
    for key in keys {
        let mut said = report.children.iter().filter(|entry| {
            matches!(entry.name.as_str(), "Deleted" | "Error") && entry.only("Key") == Some(key)
        });
        match (said.next(), said.next()) {
            (Some(entry), None) if entry.name == "Deleted" => {}
            (Some(entry), None) => match entry.only("Code") {
                Some("NoSuchKey") => {}
                code => return Err(refusal(0, code)),
            },
            _ => return Err(Fault::Invalid),
        }
    }
    Ok(())
}

/// Whether these are keys as this crate sends them: distinct relative paths that
/// need no escape in a URL or in XML.
fn sendable(keys: &[String]) -> Result<(), Fault> {
    let plain = |key: &String| {
        key.len() <= LONGEST_KEY
            && key.split('/').all(|part| {
                !matches!(part, "" | "." | "..")
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
            })
    };
    let distinct = keys
        .iter()
        .enumerate()
        .all(|(at, key)| !keys[..at].contains(key));
    if (1..=MOST_KEYS).contains(&keys.len()) && keys.iter().all(plain) && distinct {
        Ok(())
    } else {
        Err(Fault::Invalid)
    }
}

async fn within<T>(
    limit: Duration,
    work: impl Future<Output = Result<T, Fault>>,
) -> Result<T, Fault> {
    tokio::time::timeout(limit, work)
        .await
        .unwrap_or(Err(Fault::Deadline))
}

fn origin(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok()?;
    let here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    let bare = url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none();
    (bare && (url.scheme() == "https" || (url.scheme() == "http" && here))).then_some(url)
}

fn stamp(at: DateTime<Utc>) -> String {
    at.format("%Y%m%dT%H%M%SZ").to_string()
}

/// What AWS Signature Version 4 covers of a request to S3. `path` and `query`
/// are as sent, and `headers` are in order, by lower-case name.
struct Signed<'a> {
    method: &'a str,
    path: &'a str,
    query: &'a str,
    headers: &'a [(&'a str, &'a str)],
    /// The body's SHA-256.
    payload: &'a str,
}

impl Signed<'_> {
    fn authorization(&self, at: DateTime<Utc>, region: &str, key_id: &str, secret: &str) -> String {
        let lines: String = self
            .headers
            .iter()
            .map(|(name, value)| format!("{name}:{value}\n"))
            .collect();
        let names: Vec<&str> = self.headers.iter().map(|(name, _)| *name).collect();
        let names = names.join(";");
        let request = format!(
            "{}\n{}\n{}\n{lines}\n{names}\n{}",
            self.method, self.path, self.query, self.payload
        );
        let scope = format!("{}/{region}/s3/aws4_request", at.format("%Y%m%d"));
        let text = format!(
            "AWS4-HMAC-SHA256\n{}\n{scope}\n{}",
            stamp(at),
            hex(&Sha256::digest(request))
        );
        let key = scope
            .split('/')
            .fold(format!("AWS4{secret}").into_bytes(), |key, part| {
                keyed(&key, part)
            });
        let signature = hex(&keyed(&key, &text));
        format!(
            "AWS4-HMAC-SHA256 Credential={key_id}/{scope}, SignedHeaders={names}, Signature={signature}"
        )
    }
}

fn keyed(key: &[u8], text: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("a key of any length");
    mac.update(text.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
