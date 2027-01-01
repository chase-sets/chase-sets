//! An email sent through Amazon SES, as `createSesTransactionalEmailGateway` sends
//! it. An error never carries an address, the message or a credential.
use chrono::{DateTime, Utc};
use hmac::{Hmac, KeyInit, Mac};
use reqwest::{Client, Url, header::CONTENT_TYPE, redirect::Policy};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fmt,
    sync::OnceLock,
    time::{Duration, Instant},
};

#[cfg(test)]
mod tests;

const PATH: &str = "/v2/email/outbound-emails";
const TYPE: &str = "application/json";
/// The headers a request signs, which are all it needs.
const SIGNED: &str = "content-type;host;x-amz-date";

/// One request, connecting and reading its reply included.
const REQUEST: Duration = Duration::from_secs(10);
/// No request starts later than this after the first.
const RETRY: Duration = Duration::from_secs(10);
/// The longest a send may take.
pub const LIMIT: Duration = Duration::from_secs(20);
const ATTEMPTS: u32 = 3;

/// Far above the message id a reply carries.
const LARGEST_REPLY: usize = 1 << 16;

/// What became of an email SES did not say it took. Its text is short and safe to
/// store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// No connection, so nothing was sent.
    Unreachable,
    /// The request went out and no whole reply came: SES may have taken it.
    NoReply,
    /// SES answered with this status and, when it named one, this error type.
    Refused(u16, Option<String>),
    /// SES took the email and did not name it.
    Unreadable,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unreachable => f.write_str("ses-unreachable"),
            Self::NoReply => f.write_str("ses-no-reply"),
            Self::Refused(status, None) => write!(f, "ses-refused-{status}"),
            Self::Refused(status, Some(kind)) => write!(f, "ses-refused-{status}-{kind}"),
            Self::Unreadable => f.write_str("ses-unreadable"),
        }
    }
}

/// The worker's `SES_*` settings, all of them required.
#[derive(Clone, Copy)]
pub struct Settings<'a> {
    pub region: &'a str,
    pub access_key_id: &'a str,
    pub secret_access_key: &'a str,
    pub from_email: &'a str,
    pub configuration_set: &'a str,
    pub source_arn: &'a str,
}

/// An email with its template already rendered.
#[derive(Clone, Copy)]
pub struct Email<'a> {
    pub to: &'a [String],
    pub cc: &'a [String],
    pub bcc: &'a [String],
    pub subject: &'a str,
    pub html: &'a str,
    pub text: &'a str,
    pub message_type: &'a str,
    pub template_id: &'a str,
    /// As JavaScript writes the number.
    pub template_version: &'a str,
    pub criticality: &'a str,
    pub idempotency_key: &'a str,
    pub correlation_id: &'a str,
    /// Where a mail program can stop this kind of email with one POST.
    pub unsubscribe_url: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sent {
    pub message_id: String,
    pub attempts: u32,
}

/// One SES account in one region.
pub struct Ses {
    client: Client,
    url: Url,
    host: String,
    region: String,
    key_id: String,
    secret: String,
    from: String,
    configuration_set: String,
    source_arn: String,
}

impl Ses {
    /// None for a setting that cannot be sent, or a base other than an HTTPS
    /// origin. Plain HTTP is taken from this machine only, for a stand-in. Without
    /// a base it is the region's own endpoint.
    pub fn new(settings: Settings<'_>, base: Option<&str>) -> Option<Self> {
        let Settings {
            region,
            access_key_id,
            secret_access_key,
            from_email,
            configuration_set,
            source_arn,
        } = settings;
        let label = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
        let from_email = from_email.trim();
        if region.is_empty()
            || !region.bytes().all(label)
            || [
                access_key_id,
                secret_access_key,
                configuration_set,
                source_arn,
            ]
            .iter()
            .any(|text| text.is_empty() || !text.bytes().all(|b| b.is_ascii_graphic()))
            || !from_email.contains('@')
            || from_email.contains(char::is_control)
        {
            return None;
        }
        let own = format!("https://email.{region}.amazonaws.com");
        let url = origin(base.unwrap_or(&own))?.join(PATH).ok()?;
        let host = match url.port() {
            Some(port) => format!("{}:{port}", url.host_str()?),
            None => url.host_str()?.to_owned(),
        };
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(REQUEST)
            .pool_max_idle_per_host(0)
            .build()
            .ok()?;
        Some(Self {
            client,
            url,
            host,
            region: region.to_owned(),
            key_id: access_key_id.to_owned(),
            secret: secret_access_key.to_owned(),
            from: if from_email.contains('<') && from_email.contains('>') {
                from_email.to_owned()
            } else {
                format!("Chase Sets <{from_email}>")
            },
            configuration_set: configuration_set.to_owned(),
            source_arn: source_arn.to_owned(),
        })
    }

    /// Sends one email, trying again only when SES could not be reached or answered
    /// that it was busy or failed. The incumbent also tries again after any other
    /// error, which can send an email twice. Its reader can stop an email with an
    /// unsubscribe link at any time, so that one gets a single request and its sender
    /// asks again before the next.
    pub async fn send(&self, email: &Email<'_>) -> Result<Sent, Error> {
        let body = self.body(email).to_string();
        let most = if email.unsubscribe_url.is_some() {
            1
        } else {
            ATTEMPTS
        };
        let started = Instant::now();
        let mut attempts = 1;
        loop {
            let error = match self.ask(&body).await {
                Ok(message_id) => {
                    return Ok(Sent {
                        message_id,
                        attempts,
                    });
                }
                Err(error) => error,
            };
            let pause = Duration::from_millis(250) * attempts;
            let again = match error {
                Error::Unreachable => true,
                Error::Refused(status, _) => status == 429 || status >= 500,
                Error::NoReply | Error::Unreadable => false,
            };
            if !again || attempts == most || started.elapsed() + pause >= RETRY {
                return Err(error);
            }
            tokio::time::sleep(pause).await;
            attempts += 1;
        }
    }

    async fn ask(&self, body: &str) -> Result<String, Error> {
        let at = Utc::now();
        let mut reply = self
            .client
            .post(self.url.clone())
            .header(CONTENT_TYPE, TYPE)
            .header("X-Amz-Date", stamp(at))
            .header("Authorization", self.authorization(at, body))
            .body(body.to_owned())
            .send()
            .await
            .map_err(|error| {
                if error.is_connect() {
                    Error::Unreachable
                } else {
                    Error::NoReply
                }
            })?;
        if !reply.status().is_success() {
            let kind = reply
                .headers()
                .get("x-amzn-errortype")
                .and_then(|value| value.to_str().ok())
                .and_then(error_type);
            return Err(Error::Refused(reply.status().as_u16(), kind));
        }
        let mut read = Vec::new();
        while let Some(part) = reply.chunk().await.map_err(|_| Error::NoReply)? {
            if read.len() + part.len() > LARGEST_REPLY {
                return Err(Error::Unreadable);
            }
            read.extend_from_slice(&part);
        }
        serde_json::from_slice::<Value>(&read)
            .ok()
            .and_then(|reply| reply.get("MessageId")?.as_str().map(str::to_owned))
            .filter(|id| !id.is_empty())
            .ok_or(Error::Unreadable)
    }

    fn authorization(&self, at: DateTime<Utc>, body: &str) -> String {
        let headers = [
            ("content-type", TYPE),
            ("host", &self.host),
            ("x-amz-date", &stamp(at)),
        ];
        let scope = format!("{}/{}/ses/aws4_request", at.format("%Y%m%d"), self.region);
        let signature = signature(&self.secret, at, &scope, PATH, &headers, body);
        format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={SIGNED}, Signature={signature}",
            self.key_id
        )
    }

    fn body(&self, email: &Email<'_>) -> Value {
        let text = |data: &str| json!({ "Data": data, "Charset": "UTF-8" });
        let pair = |name: &str, value: &str| json!({ "Name": name, "Value": value });
        let mut destination = json!({ "ToAddresses": email.to });
        for (name, addresses) in [("CcAddresses", email.cc), ("BccAddresses", email.bcc)] {
            if !addresses.is_empty() {
                destination[name] = json!(addresses);
            }
        }
        let mut headers = vec![
            pair("X-ChaseSets-Message-Type", email.message_type),
            pair("X-ChaseSets-Template-Id", email.template_id),
            pair("X-ChaseSets-Template-Version", email.template_version),
            pair("X-ChaseSets-Idempotency-Key", email.idempotency_key),
            pair("X-ChaseSets-Correlation-Id", email.correlation_id),
        ];
        // One-click unsubscribe (RFC 8058).
        if let Some(url) = email.unsubscribe_url {
            headers.push(pair("List-Unsubscribe", &format!("<{url}>")));
            headers.push(pair("List-Unsubscribe-Post", "List-Unsubscribe=One-Click"));
        }
        json!({
            "FromEmailAddress": self.from,
            "Destination": destination,
            "Content": { "Simple": {
                "Subject": text(email.subject),
                "Body": { "Html": text(email.html), "Text": text(email.text) },
                "Headers": headers,
            } },
            "EmailTags": [
                pair("message_type", email.message_type),
                pair("template_id", email.template_id),
                pair("criticality", email.criticality),
            ],
            "ConfigurationSetName": self.configuration_set,
            "FromEmailAddressIdentityArn": self.source_arn,
        })
    }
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

/// The type at the start of `MessageRejected:http://...`, if it is a plain name.
fn error_type(header: &str) -> Option<String> {
    let kind = header.split(':').next()?;
    (!kind.is_empty() && kind.len() <= 64 && kind.bytes().all(|b| b.is_ascii_alphanumeric()))
        .then(|| kind.to_owned())
}

fn stamp(at: DateTime<Utc>) -> String {
    at.format("%Y%m%dT%H%M%SZ").to_string()
}

/// AWS Signature Version 4 of a POST without a query. `headers` are in order, by
/// lower-case name; `scope` is `<day>/<region>/<service>/aws4_request`.
fn signature(
    secret: &str,
    at: DateTime<Utc>,
    scope: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> String {
    let lines: String = headers
        .iter()
        .map(|(name, value)| format!("{name}:{value}\n"))
        .collect();
    let names: Vec<&str> = headers.iter().map(|(name, _)| *name).collect();
    let digest = |text: &str| hex(&Sha256::digest(text.as_bytes()));
    let request = format!(
        "POST\n{path}\n\n{lines}\n{}\n{}",
        names.join(";"),
        digest(body)
    );
    let text = format!(
        "AWS4-HMAC-SHA256\n{}\n{scope}\n{}",
        stamp(at),
        digest(&request)
    );
    let key = scope
        .split('/')
        .fold(format!("AWS4{secret}").into_bytes(), |key, part| {
            keyed(&key, part)
        });
    hex(&keyed(&key, &text))
}

fn keyed(key: &[u8], text: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("a key of any length");
    mac.update(text.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

static KEPT: OnceLock<Ses> = OnceLock::new();

/// Set once by the host, before the first pass that needs it. False if it was
/// already set.
pub fn keep(ses: Ses) -> bool {
    KEPT.set(ses).is_ok()
}

/// The account the host named, if any.
pub fn kept() -> Option<&'static Ses> {
    KEPT.get()
}
