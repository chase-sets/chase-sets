//! What the native jobs ask eBay: tokens of its identity service, as
//! `createEbayOAuthProvider` asks it, and what a seller has there.
use crate::{Environment, Invalid, Refresh, TokenSet};
use chase_sets_projection_runner::js;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::{Client, Method, StatusCode, Url, header, redirect::Policy};
use serde_json::Value;
use std::{
    fmt,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{Instant, timeout_at};
use zeroize::Zeroizing;

/// The longest a revocation may take with all its tries, as the incumbent allows it.
pub const REVOCATION: Duration = Duration::from_secs(10);
const TRIES: u32 = 3;
/// The longest a refresh may take, as the incumbent allows it.
pub const REFRESHING: Duration = Duration::from_secs(20);
/// The most bytes an answer may take, where no more is allowed (`readEbayProviderJson`).
pub const ANSWER: usize = 65536;
/// The longest a call may take with its answer, and the most bytes that may have
/// (`callMs` and `maximumBytes` of `ebay-publication/api/provider.ts`).
pub const CALLING: Duration = Duration::from_secs(15);
pub(crate) const CALLED: usize = 256 * 1024;
/// The most bytes an answer about listings may have (`postEbayJson`).
const LISTED: usize = 1024 * 1024;
/// The most of what eBay says that a seller is shown, in UTF-16 units.
const SAID: usize = 500;
/// What `encodeURIComponent` escapes.
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// A text as one part of an address (`encodeURIComponent`).
pub fn component(text: &str) -> String {
    utf8_percent_encode(text, COMPONENT).to_string()
}

/// The deployment's application at one of eBay's two environments.
pub struct Ebay {
    environment: Environment,
    client_id: String,
    client_secret: Zeroizing<String>,
    base: String,
    /// Where the Listing API is.
    listings: String,
    client: Client,
}

impl Ebay {
    /// `parseEbayOAuthConfiguration`. None where eBay is not set up. Real accounts
    /// that are turned on without usable values are an error instead.
    pub fn read(
        environment: Environment,
        client_id: Option<&str>,
        client_secret: Option<&str>,
        ru_name: Option<&str>,
        production_enabled: bool,
    ) -> Result<Option<Self>, Invalid> {
        let production = environment == Environment::Production;
        if production && !production_enabled {
            return Ok(None);
        }
        let usable = |value: Option<&str>| {
            value.is_some_and(|value| {
                !js::trim(value).is_empty()
                    && js::length(value) <= 2048
                    && !value.contains(['\r', '\n', '\0'])
            })
        };
        // eBay marks each secret with its environment.
        let elsewhere = if production { "SBX-" } else { "PRD-" };
        match (client_id, client_secret) {
            (Some(id), Some(secret))
                if [client_id, client_secret, ru_name].into_iter().all(usable)
                    && !secret.starts_with(elsewhere) =>
            {
                Self::new(environment, id, secret).map(Some).ok_or(Invalid)
            }
            _ if production => Err(Invalid),
            _ => Ok(None),
        }
    }

    fn new(environment: Environment, client_id: &str, client_secret: &str) -> Option<Self> {
        let (base, listings) = match environment {
            Environment::Sandbox => (
                "https://api.sandbox.ebay.com",
                "https://graphqlapi.sandbox.ebay.com",
            ),
            Environment::Production => ("https://api.ebay.com", "https://graphqlapi.ebay.com"),
        };
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .pool_max_idle_per_host(0)
            .build()
            .ok()?;
        Some(Self {
            environment,
            client_id: client_id.to_owned(),
            client_secret: Zeroizing::new(client_secret.to_owned()),
            base: base.to_owned(),
            listings: listings.to_owned(),
            client,
        })
    }

    /// The same application asking a stand-in, which must be on this machine.
    pub fn at(mut self, base: &str) -> Option<Self> {
        let port = Url::parse(base).ok()?.port()?;
        self.base = format!("http://127.0.0.1:{port}");
        self.listings.clone_from(&self.base);
        (base == self.base).then_some(self)
    }

    pub fn environment(&self) -> Environment {
        self.environment
    }

    /// Asks eBay, once, for tokens to go on with (`refresh`). None when there is no
    /// refresh token to ask with, and for any answer but one that can be used. eBay may
    /// have given tokens all the same, where its answer never came.
    pub async fn refresh(&self, tokens: &TokenSet) -> Option<TokenSet> {
        let Refresh::Present { token, .. } = &tokens.refresh else {
            return None;
        };
        let fields = [("grant_type", "refresh_token"), ("refresh_token", token)];
        let ask = async {
            let reply = Reply(self.post("", &fields).await.ok()?);
            if !reply.ok() {
                return None;
            }
            reply.body(ANSWER).await
        };
        let body = tokio::time::timeout(REFRESHING, ask).await.ok()??;
        let since = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
        tokens.renewed(&body, i64::try_from(since.as_millis()).ok()?)
    }

    /// Asks eBay, once, for what `path` names, as the seller whose access token this
    /// is. None for no answer. The caller bounds the time it may take, with that of
    /// reading the answer.
    pub async fn get(&self, path: &str, access_token: &str) -> Option<Reply> {
        let request = self
            .client
            .get(format!("{}{path}", self.base))
            .bearer_auth(access_token)
            .header(header::ACCEPT_LANGUAGE, "en-US")
            .header(header::CONTENT_LANGUAGE, "en-US");
        request.send().await.ok().map(Reply)
    }

    /// Asks eBay's order service, once, as the seller whose access token this is: for what
    /// `path` names, or to take `body`, which is JSON. None for no answer. The caller bounds
    /// the time it may take, with that of reading the answer.
    pub async fn order(
        &self,
        path: &str,
        access_token: &str,
        body: Option<String>,
    ) -> Option<Reply> {
        let address = format!("{}{path}", self.base);
        let request = match body {
            None => self.client.get(address),
            Some(body) => self
                .client
                .post(address)
                .header(header::CONTENT_TYPE, "application/json")
                .body(body),
        };
        let request = request
            .bearer_auth(access_token)
            .header(header::ACCEPT, "application/json");
        request.send().await.ok().map(Reply)
    }

    /// Asks eBay, once, about listings that its Inventory API does not show, as the seller
    /// whose access token this is (`postEbayJson`). `body` is JSON. The status comes with
    /// the answer, so that a refusal is told from what cannot be relied on. None for no
    /// answer, for a token eBay does not take, and for what is not JSON. The caller bounds
    /// the time it may take.
    pub async fn listings(
        &self,
        what: Listings,
        access_token: &str,
        body: String,
    ) -> Option<(u16, Value)> {
        let request = match what {
            Listings::Search => self
                .client
                .post(format!("{}/graphql", self.listings))
                .header("X-EBAY-C-MARKETPLACE-ID", "EBAY_US"),
            Listings::Move => self
                .client
                .post(format!("{}/sell/inventory/v1/bulk_migrate_listing", self.base)),
        };
        let request = request
            .bearer_auth(access_token)
            .header(header::ACCEPT, "application/json")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT_LANGUAGE, "en-US")
            .header(header::CONTENT_LANGUAGE, "en-US")
            .body(body);
        let reply = Reply(request.send().await.ok()?);
        let status = reply.status();
        if reply.elsewhere() || status == 401 {
            return None;
        }
        Some((status, reply.json(LISTED).await?))
    }

    /// Calls eBay, once, as the seller whose access token this is (`call` of
    /// `ebay-publication/api/provider.ts`). `path` is all that follows the host. None
    /// for no answer: whether eBay did what it was asked is not known then, and the
    /// caller has to look before it asks again.
    pub async fn send(&self, call: Call, path: &str, access_token: &str) -> Option<Answered> {
        self.send_within(CALLING, call, path, access_token).await
    }

    pub(crate) async fn send_within(
        &self,
        longest: Duration,
        call: Call,
        path: &str,
        access_token: &str,
    ) -> Option<Answered> {
        let until = Instant::now() + longest;
        let (method, body) = match call {
            Call::Get => (Method::GET, None),
            Call::Put(body) => (Method::PUT, Some(body)),
            Call::Post(body) => (Method::POST, body),
        };
        let stores = method == Method::PUT;
        let request = self
            .client
            .request(method.clone(), format!("{}{path}", self.base))
            .bearer_auth(access_token)
            .header(header::ACCEPT, "application/json");
        let request = match body {
            Some(body) => request
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_LANGUAGE, "en-US")
                .body(body),
            // As fetch sends it. The client leaves it out.
            None if method == Method::POST => request.header(header::CONTENT_LENGTH, 0),
            None => request,
        };
        let reply = Reply(timeout_at(until, request.send()).await.ok()?.ok()?);
        if reply.elsewhere() {
            return None;
        }
        let (status, ok) = (reply.status(), reply.ok());
        // eBay answers a stored item or offer without a body.
        if stores && ok {
            return Some(Answered::bare(status));
        }
        match timeout_at(until, reply.json(CALLED)).await.ok().flatten() {
            Some(answer) => Some(Answered::read(status, answer)),
            None if ok => None,
            None => Some(Answered::bare(status)),
        }
    }

    /// Asks eBay to revoke a grant (`revokeCurrentGrant`). No answer of eBay's
    /// proves that the grant is gone, so none is returned.
    pub async fn revoke(&self, refresh_token: &str) {
        let ask = async {
            for _ in 0..TRIES {
                let fields = [
                    ("token", refresh_token),
                    ("token_type_hint", "refresh_token"),
                ];
                match self.post("/revoke", &fields).await {
                    Ok(reply) if again(reply.status()) => {}
                    _ => break,
                }
            }
        };
        let _ = tokio::time::timeout(REVOCATION, ask).await;
    }

    async fn post(
        &self,
        action: &str,
        fields: &[(&str, &str)],
    ) -> Result<reqwest::Response, reqwest::Error> {
        let mut body = form_urlencoded::Serializer::new(String::new());
        body.extend_pairs(fields);
        self.client
            .post(format!("{}/identity/v1/oauth2/token{action}", self.base))
            .basic_auth(&self.client_id, Some(self.client_secret.as_str()))
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body.finish())
            .send()
            .await
    }
}

/// What `Ebay::listings` asks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Listings {
    /// For the seller's live listings, whatever made them.
    Search,
    /// To move listings into the Inventory API, which cannot be undone.
    Move,
}

/// What `Ebay::send` asks. A body is JSON text and not a `Value`, which would write its
/// members in another order.
pub enum Call {
    Get,
    /// Stores something, for which eBay answers nothing.
    Put(String),
    /// Some things are done without a body, like publishing an offer.
    Post(Option<String>),
}

/// What eBay answered to a call. Printed, it says nothing in eBay's words.
pub struct Answered {
    pub status: u16,
    /// `error_ids` of its own `errors`, which a success can have too. Empty where the
    /// answer cannot be read.
    pub ids: Vec<i64>,
    /// What a success says. Null after a `Put`, and for a refusal.
    pub body: Value,
    said: Option<String>,
}

impl Answered {
    fn bare(status: u16) -> Self {
        Self {
            status,
            ids: Vec::new(),
            body: Value::Null,
            said: None,
        }
    }

    /// An answer as `Ebay::send` gives it, which a stand-in for eBay can give too.
    pub fn read(status: u16, answer: Value) -> Self {
        let mut answered = Self::bare(status);
        let errors = &answer["errors"];
        answered.ids = error_ids(errors);
        if answered.ok() {
            answered.body = answer;
        } else {
            answered.said = explanation(errors);
        }
        answered
    }

    /// `Response.ok`
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// Why eBay refused, in its own words. They are the seller's to read and may name
    /// what they sell, so they belong in no log and no error.
    pub fn explanation(&self) -> Option<&str> {
        self.said.as_deref()
    }
}

impl fmt::Debug for Answered {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Answered")
            .field("status", &self.status)
            .field("ids", &self.ids)
            .finish_non_exhaustive()
    }
}

/// eBay's own numbers for what `errors` lists. An answer can also have such a list for
/// each part of what was asked.
pub fn error_ids(errors: &Value) -> Vec<i64> {
    let errors = errors.as_array().into_iter().flatten();
    errors
        .filter_map(|error| error["errorId"].as_f64())
        .filter(|id| id.fract() == 0.0)
        .map(|id| id as i64)
        .collect()
}

/// `explanation`. One cut within a character ends in U+FFFD, as the incumbent's does
/// once it is stored.
fn explanation(errors: &Value) -> Option<String> {
    let first = errors.as_array()?.first()?;
    let text = |name: &str| first[name].as_str().filter(|text| !text.is_empty());
    let said = text("longMessage").or_else(|| text("message"))?;
    let units: Vec<u16> = said.encode_utf16().take(SAID).collect();
    Some(String::from_utf16_lossy(&units))
}

/// An answer of eBay's that is not read yet.
pub struct Reply(reqwest::Response);

impl Reply {
    pub fn status(&self) -> u16 {
        self.0.status().as_u16()
    }

    /// `Response.ok`
    pub fn ok(&self) -> bool {
        self.0.status().is_success()
    }

    /// Whether it points elsewhere, which is no answer: a token is never sent where eBay
    /// points.
    pub fn elsewhere(&self) -> bool {
        matches!(self.status(), 301 | 302 | 303 | 307 | 308)
    }

    /// The document it holds, whatever its status. None for one of more bytes than
    /// `most`, and for what is not JSON.
    pub async fn json(self, most: usize) -> Option<Value> {
        let body = self.body(most).await?;
        serde_json::from_str(&String::from_utf8_lossy(&body)).ok()
    }

    async fn body(mut self, most: usize) -> Option<Zeroizing<Vec<u8>>> {
        let mut body = Zeroizing::new(Vec::new());
        while let Some(chunk) = self.0.chunk().await.ok()? {
            if body.len() + chunk.len() > most {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        Some(body)
    }
}

fn again(status: StatusCode) -> bool {
    status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error()
}
