//! The requests of a live sync, and the sign-in they need.
use crate::{Account, Answer, Ask};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use reqwest::{Client, RequestBuilder, StatusCode, Url, header::CONTENT_TYPE, redirect::Policy};
use ring::{
    rand::SystemRandom,
    signature::{RSA_PKCS1_SHA256, RsaKeyPair},
};
use serde_json::{Value, json};
use std::{
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub(crate) const LIVE: &str = "https://merchantapi.googleapis.com";
pub(crate) const SIGN_IN: &str = "https://oauth2.googleapis.com/token";
pub(crate) const SCOPE: &str = "https://www.googleapis.com/auth/content";

/// The longest one request may take, connecting and reading its reply included.
pub(crate) const LIMIT: Duration = Duration::from_secs(10);
pub(crate) const ATTEMPTS: u32 = 3;
/// The wait before the second attempt, and twice that before the third.
pub(crate) const WAIT: Duration = Duration::from_millis(250);
/// The refusals the same request may get past when it is sent again.
pub(crate) const PASSING: [u16; 8] = [408, 409, 425, 429, 500, 502, 503, 504];

/// Far above any product Google describes.
pub(crate) const LARGEST_REPLY: usize = 1 << 20;

/// How long a token lasts when the reply does not say, and how much of that is left when
/// it is used for the last time. In seconds.
const LASTS: u64 = 60 * 60;
const MARGIN: u64 = 5 * 60;

/// What a patch changes.
const CHANGED: [&str; 2] = ["productAttributes.price", "productAttributes.availability"];

/// Google as one service account reaches it.
pub(crate) struct Google {
    pub http: Client,
    pub base: String,
    pub email: String,
    /// The private key, in PKCS#8 without its PEM lines.
    pub key: Vec<u8>,
    /// The endpoint that gives tokens, as the credential writes it.
    pub sign_in: String,
    /// The last token, and until when it is used.
    pub token: Mutex<Option<(String, Instant)>>,
}

struct Reply {
    status: StatusCode,
    request_id: Option<String>,
    body: Value,
}

impl Google {
    pub fn new(credential: &str, base: Option<&str>) -> Option<Self> {
        let credential: Value = serde_json::from_str(credential).ok()?;
        let field = |name| text(credential.get(name)).map(str::trim);
        let key = pkcs8(field("private_key")?)?;
        RsaKeyPair::from_pkcs8(&key).ok()?;
        let email = field("client_email")?;
        let sign_in = field("token_uri").unwrap_or(SIGN_IN);
        let base = base.unwrap_or(LIVE).trim_end_matches('/');
        if !reachable(sign_in) || !reachable(base) {
            return None;
        }
        Some(Self {
            http: client()?,
            base: base.to_owned(),
            email: email.to_owned(),
            key,
            sign_in: sign_in.to_owned(),
            token: Mutex::new(None),
        })
    }

    /// `sendJsonRequest`.
    pub async fn ask(&self, account: &Account, ask: Ask<'_>, body: Option<Value>) -> Answer {
        let token = match self.token().await {
            Ok(token) => token,
            Err(reason) => return Answer::Exception(reason),
        };
        let url = self.url(account, ask, &account.account, &account.data_source);
        let mut request = json!({
            "method": ask.method().as_str(),
            "operation": ask.operation(),
            "url": self.url(account, ask, "[account]", "[data-source]"),
        });
        if let Ask::Patch(..) = ask {
            request["updateMask"] = json!(CHANGED);
        }
        let mut attempt = 1;
        loop {
            let mut call = self
                .http
                .request(ask.method(), &url)
                .bearer_auth(&token)
                .header(CONTENT_TYPE, "application/json");
            if let Some(body) = &body {
                call = call.body(body.to_string());
            }
            let reply = match read(call).await {
                Ok(reply) => reply,
                Err(reason) => return Answer::Exception(reason.to_owned()),
            };
            if reply.status.is_success() {
                let done = success(account, ask, request, attempt, &reply.body);
                return Answer::Success(done);
            }
            if reply.status == StatusCode::UNAUTHORIZED {
                *self.kept() = None;
            }
            let passing = PASSING.contains(&reply.status.as_u16());
            if !passing || attempt == ATTEMPTS {
                return Answer::Failure(json!({
                    "status": if passing { "transient-failure" } else { "permanent-failure" },
                    "operation": ask.operation(),
                    "request": request,
                    "attempts": attempt,
                    "error": refusal(account, &reply, passing),
                }));
            }
            tokio::time::sleep(WAIT * attempt).await;
            attempt += 1;
        }
    }

    /// The question's address, with these names for the account and the data source.
    fn url(&self, account: &Account, ask: Ask<'_>, name: &str, source: &str) -> String {
        let id = |offer: &str| {
            let id = format!("{}~{}~{offer}", account.language, account.feed_label);
            URL_SAFE_NO_PAD.encode(id)
        };
        let resource = match ask {
            Ask::Insert(_) => "productInputs:insert".to_owned(),
            Ask::Patch(offer, _) | Ask::Delete(offer) => format!("productInputs/{}", id(offer)),
            Ask::Status(offer) => format!("products/{}", id(offer)),
        };
        let mut url = format!("{}/products/v1/accounts/{name}/{resource}", self.base);
        if let Ask::Status(_) = ask {
            return url;
        }
        let changed = match ask {
            Ask::Patch(..) => format!("updateMask={}&", CHANGED.join("%2C")),
            _ => String::new(),
        };
        // A query escapes the brackets that a path keeps.
        let source = format!("accounts%2F{name}%2FdataSources%2F{source}")
            .replace('[', "%5B")
            .replace(']', "%5D");
        url.push_str(&format!("?{changed}dataSource={source}"));
        url
    }

    fn kept(&self) -> MutexGuard<'_, Option<(String, Instant)>> {
        self.token.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// `createGoogleMerchantServiceAccountAccessTokenProvider`'s token.
    async fn token(&self) -> Result<String, String> {
        let known = self.kept().clone();
        if let Some((token, _)) = known.filter(|(_, until)| *until > Instant::now()) {
            return Ok(token);
        }
        let signed = self.assertion();
        let signed = signed.ok_or("Google Merchant credential cannot sign.")?;
        let (token, used_for) = self.exchange(&signed).await?;
        let until = Instant::now().checked_add(used_for);
        *self.kept() = until.map(|until| (token.clone(), until));
        Ok(token)
    }

    /// Trades an assertion for a token, and says how long that is used.
    pub async fn exchange(&self, assertion: &str) -> Result<(String, Duration), String> {
        let call = self
            .http
            .post(&self.sign_in)
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(format!(
                "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion={assertion}"
            ));
        let reply = read(call).await?;
        if !reply.status.is_success() {
            // Only the code: the rest may quote the assertion.
            let code = text(reply.body.get("error"))
                .filter(|code| code.len() <= 64)
                .filter(|code| code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
                .unwrap_or("token_request_failed");
            return Err(format!(
                "Google Merchant credential exchange failed: {code}"
            ));
        }
        let token = reply.body.get("access_token").and_then(Value::as_str);
        let token = token
            .filter(|token| !token.is_empty())
            .ok_or("Google Merchant credential exchange did not return an access token.")?;
        let lasts = match reply.body.get("expires_in") {
            None | Some(Value::Null) => LASTS,
            Some(seconds) => seconds.as_u64().unwrap_or_default(),
        };
        let used_for = lasts.saturating_sub(MARGIN);
        Ok((token.to_owned(), Duration::from_secs(used_for)))
    }

    /// `createServiceAccountJwt`.
    fn assertion(&self) -> Option<String> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
        let part = |value: Value| URL_SAFE_NO_PAD.encode(value.to_string());
        let header = part(json!({ "alg": "RS256", "typ": "JWT" }));
        let claims = part(json!({
            "iss": self.email,
            "scope": SCOPE,
            "aud": self.sign_in,
            "exp": now + 3600,
            "iat": now,
        }));
        let unsigned = format!("{header}.{claims}");
        let key = RsaKeyPair::from_pkcs8(&self.key).ok()?;
        let mut signature = vec![0; key.public().modulus_len()];
        let random = SystemRandom::new();
        key.sign(
            &RSA_PKCS1_SHA256,
            &random,
            unsigned.as_bytes(),
            &mut signature,
        )
        .ok()?;
        let signature = URL_SAFE_NO_PAD.encode(signature);
        Some(format!("{unsigned}.{signature}"))
    }
}

/// A connection is used again only within seconds. Google closes one that is left for
/// longer, and a change that fails for that is not sent again before the next sync.
pub(crate) fn client() -> Option<Client> {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(LIMIT)
        .pool_max_idle_per_host(1)
        .pool_idle_timeout(Duration::from_secs(2))
        .build()
        .ok()
}

/// Sends a request and reads its reply, whatever its status. The reasons are the messages
/// of the errors Node's `fetch` throws.
async fn read(call: RequestBuilder) -> Result<Reply, &'static str> {
    let mut reply = call.send().await.map_err(|_| "fetch failed")?;
    let status = reply.status();
    let request_id = ["x-request-id", "x-google-request-id"]
        .iter()
        .find_map(|name| reply.headers().get(*name))
        .map(|id| String::from_utf8_lossy(id.as_bytes()).into_owned());
    let mut bytes = Vec::new();
    while let Some(part) = reply.chunk().await.map_err(|_| "terminated")? {
        if bytes.len() + part.len() > LARGEST_REPLY {
            return Err("Google Merchant reply is too large.");
        }
        bytes.extend_from_slice(&part);
    }
    let text = String::from_utf8_lossy(&bytes);
    let body = serde_json::from_str(&text).unwrap_or_else(|_| match text.trim() {
        "" => json!({}),
        _ => json!({ "message": text }),
    });
    Ok(Reply {
        status,
        request_id,
        body,
    })
}

/// `stringOrNull`: a text that is not blank.
fn text(value: Option<&Value>) -> Option<&str> {
    value?.as_str().filter(|text| !text.trim().is_empty())
}

/// `successResult`.
fn success(account: &Account, ask: Ask<'_>, request: Value, attempts: u32, reply: &Value) -> Value {
    let name = |field| text(reply.get(field)).map(|name| account.hide(name));
    let asked_status = matches!(ask, Ask::Status(_));
    let (input, mut product) = (name("name"), name("product"));
    if asked_status {
        product = product.or_else(|| input.clone());
    }
    let mut result = json!({
        "status": "success",
        "operation": ask.operation(),
        "request": request,
        "attempts": attempts,
        "productInputName": input,
        "productName": product,
    });
    if asked_status {
        // `productDiagnosticsFromResponse`.
        let status = reply.get("productStatus");
        let list = |field| status?.get(field)?.as_array();
        let issues = list("itemLevelIssues").into_iter().flatten().map(issue);
        result["diagnostics"] = json!({
            "productName": product.unwrap_or_default(),
            "destinationStatuses": list("destinationStatuses").unwrap_or(&Vec::new()),
            "issues": issues.collect::<Vec<_>>(),
        });
    }
    result
}

/// `productIssueFromResponse`.
fn issue(issue: &Value) -> Value {
    let field = |name| text(issue.get(name));
    let countries = issue.get("applicableCountries").and_then(Value::as_array);
    let countries = countries.into_iter().flatten().filter_map(Value::as_str);
    json!({
        "code": field("code"),
        "severity": field("severity"),
        "resolution": field("resolution"),
        "attribute": field("attribute"),
        "reportingContext": field("reportingContext"),
        "description": field("description"),
        "detail": field("detail"),
        "documentation": field("documentation"),
        "applicableCountries": countries.collect::<Vec<_>>(),
    })
}

/// `parseGoogleMerchantError`, as `redactError` leaves it.
fn refusal(account: &Account, reply: &Reply, passing: bool) -> Value {
    let inner = reply.body.get("error");
    let inner = inner.filter(|inner| inner.is_object() || inner.is_array());
    let error = inner.unwrap_or(&reply.body);
    let status = reply.status.as_u16();
    let code = text(error.get("status")).or_else(|| text(error.get("code")));
    let code = code.map_or_else(|| format!("http_{status}"), plain_code);
    let reason = reply.status.canonical_reason().unwrap_or_default();
    let mut refusal = json!({
        "code": code,
        "message": account.hide(text(error.get("message")).unwrap_or(reason)),
        "httpStatus": status,
        "retryable": passing,
        "providerRequestId": reply.request_id,
    });
    if let Some(details) = error.get("details").filter(|details| details.is_array()) {
        refusal["details"] = account.hide_in(details);
    }
    refusal
}

/// `normalizeErrorCode`.
fn plain_code(code: &str) -> String {
    let code = code.to_lowercase();
    let parts = code.split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit());
    let parts: Vec<_> = parts.filter(|part| !part.is_empty()).collect();
    parts.join("_")
}

/// A PEM key's bytes. The credential may hold its line ends as the two characters `\n`.
pub(crate) fn pkcs8(pem: &str) -> Option<Vec<u8>> {
    let pem = pem.replace("\\n", "\n");
    let (_, key) = pem.split_once("-----BEGIN PRIVATE KEY-----")?;
    let (key, _) = key.split_once("-----END PRIVATE KEY-----")?;
    let key: String = key.split_whitespace().collect();
    STANDARD.decode(key).ok()
}

/// Whether a token or a key's signature may go to this address.
pub(crate) fn reachable(text: &str) -> bool {
    Url::parse(text).is_ok_and(|url| {
        let here = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && (url.scheme() == "https" || (url.scheme() == "http" && here))
    })
}
