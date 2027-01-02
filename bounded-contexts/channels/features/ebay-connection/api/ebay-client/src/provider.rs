//! What the native jobs ask eBay: tokens of its identity service, as
//! `createEbayOAuthProvider` asks it, and what a seller has there.
use crate::{
    Environment, Invalid, Refresh, TokenSet,
    credential::{member, members},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_projection_runner::js;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::{Client, Method, StatusCode, Url, header, redirect::Policy};
use ring::rand::{SystemRandom, generate};
use serde_json::Value;
use std::{
    fmt,
    future::Future,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{Instant, timeout_at};
use zeroize::Zeroizing;

/// The longest a revocation may take with all its tries, as the incumbent allows it.
pub const REVOCATION: Duration = Duration::from_secs(10);
const TRIES: u32 = 3;
/// The longest a refresh may take, as the incumbent allows it.
pub const REFRESHING: Duration = Duration::from_secs(20);
/// The longest eBay may take to say who signed in and to give tokens for them.
pub const SIGNING_IN: Duration = Duration::from_secs(20);
/// The most bytes an eBay user's id may take.
const USER: usize = 1024;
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
/// Where eBay's Sell Feed API has its tasks.
const TASKS: &str = "/sell/feed/v1/task";
/// The language every call as a seller names (`ebayFetch`). The Inventory API refuses one
/// it does not know, and may refuse a call that names none.
const LANGUAGE: &str = "en-US";
/// What parts a form. No document a caller hands over may have it.
const BOUNDARY: &str = "----chase-sets-form-7c1b5a90e4d24f0f";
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
    /// Where it says who a token is for.
    identity: String,
    /// Where a seller signs in. Only their browser goes there.
    consent: &'static str,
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
        let [base, listings, identity, consent] = match environment {
            Environment::Sandbox => [
                "https://api.sandbox.ebay.com",
                "https://graphqlapi.sandbox.ebay.com",
                "https://apiz.sandbox.ebay.com",
                "https://auth.sandbox.ebay.com",
            ],
            Environment::Production => [
                "https://api.ebay.com",
                "https://graphqlapi.ebay.com",
                "https://apiz.ebay.com",
                "https://auth.ebay.com",
            ],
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
            identity: identity.to_owned(),
            consent,
            client,
        })
    }

    /// The same application asking a stand-in, which must be on this machine.
    pub fn at(mut self, base: &str) -> Option<Self> {
        let port = Url::parse(base).ok()?.port()?;
        self.base = format!("http://127.0.0.1:{port}");
        self.listings.clone_from(&self.base);
        self.identity.clone_from(&self.base);
        (base == self.base).then_some(self)
    }

    pub fn environment(&self) -> Environment {
        self.environment
    }

    /// Where a seller allows at eBay what `scopes` name. eBay sends them back to what it
    /// knows as `ru_name`, with `state`.
    pub fn consent(&self, ru_name: &str, scopes: &[&str], state: &str) -> String {
        let mut asked = form_urlencoded::Serializer::new(String::new());
        asked
            .append_pair("client_id", &self.client_id)
            .append_pair("redirect_uri", ru_name)
            .append_pair("response_type", "code")
            .append_pair("scope", &scopes.join(" "))
            .append_pair("state", state);
        format!("{}/oauth2/authorize?{}", self.consent, asked.finish())
    }

    /// Asks eBay, once each, for the tokens of a seller who came back with `code`
    /// (`exchange`), and then for their user's id there (`identity`). eBay takes a code
    /// once, so tokens whose answer never came are lost.
    pub async fn sign_in(
        &self,
        code: &str,
        ru_name: &str,
    ) -> Result<(TokenSet, Zeroizing<String>), Unanswered> {
        let until = Instant::now() + SIGNING_IN;
        let fields = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", ru_name),
        ];
        let body = told(until, self.post("", &fields)).await?;
        let since = SystemTime::now().duration_since(UNIX_EPOCH);
        let now = since.ok().and_then(|it| i64::try_from(it.as_millis()).ok());
        let tokens = now.and_then(|now| TokenSet::first(&body, now));
        let tokens = tokens.ok_or(Unanswered::Invalid)?;
        let request = self
            .client
            .get(format!("{}/commerce/identity/v1/user/", self.identity))
            .bearer_auth(tokens.access_token.as_str());
        let body = told(until, request.send()).await?;
        let user = user(&body).ok_or(Unanswered::Invalid)?;
        Ok((tokens, user))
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
            reply.body(ANSWER).await.ok()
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
            .header(header::ACCEPT_LANGUAGE, LANGUAGE)
            .header(header::CONTENT_LANGUAGE, LANGUAGE);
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
            .header(header::ACCEPT, "application/json")
            .header(header::ACCEPT_LANGUAGE, LANGUAGE);
        request.send().await.ok().map(Reply)
    }

    /// Asks eBay, once, to keep or turn on the location `path` names, as the seller whose access token
    /// this is (`writeEbayLocation`). The status it answers with, or None for no answer. Neither says that
    /// the location is there, which only eBay's own list does. The caller bounds the time it may take.
    pub async fn keep_location(
        &self,
        path: &str,
        access_token: &str,
        body: Option<String>,
    ) -> Option<u16> {
        let request = self
            .client
            .post(format!("{}{path}", self.base))
            .bearer_auth(access_token)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT_LANGUAGE, LANGUAGE)
            .header(header::CONTENT_LANGUAGE, LANGUAGE);
        let request = match body {
            Some(body) => request.body(body),
            // As fetch sends it. The client leaves it out.
            None => request.header(header::CONTENT_LENGTH, 0),
        };
        let reply = Reply(request.send().await.ok()?);
        (!reply.elsewhere()).then(|| reply.status())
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
            Listings::Move => self.client.post(format!(
                "{}/sell/inventory/v1/bulk_migrate_listing",
                self.base
            )),
        };
        let request = request
            .bearer_auth(access_token)
            .header(header::ACCEPT, "application/json")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT_LANGUAGE, LANGUAGE)
            .header(header::CONTENT_LANGUAGE, LANGUAGE)
            .body(body);
        let reply = Reply(request.send().await.ok()?);
        let status = reply.status();
        if reply.elsewhere() || status == 401 {
            return None;
        }
        // eBay's request limit counts whatever comes with it.
        if what == Listings::Move && status == 429 {
            return Some((status, Value::Null));
        }
        Some((status, reply.json(LISTED).await?))
    }

    /// Asks eBay's Sell Feed API, once, as the seller whose access token this is
    /// (`ebay-listing-labels/api/feed.ts`). None for no answer: whether eBay took what it
    /// was handed is not known then. The caller bounds the time it may take, with that of
    /// reading the answer.
    pub async fn feed(&self, step: Feed<'_>, access_token: &str) -> Option<Reply> {
        let tasks = format!("{}{TASKS}", self.base);
        let task = |id: &str| format!("{tasks}/{}", component(id));
        let json = "application/json";
        let request = match step {
            Feed::Create(body) => self
                .client
                .post(&tasks)
                .header(header::ACCEPT, json)
                .header(header::CONTENT_TYPE, json)
                .header("X-EBAY-C-MARKETPLACE-ID", "EBAY_US")
                .body(body.to_owned()),
            Feed::Upload { id, name, document } => {
                let kind = format!("multipart/form-data; boundary={BOUNDARY}");
                self.client
                    .post(format!("{}/upload_file", task(id)))
                    .header(header::ACCEPT, json)
                    .header(header::CONTENT_TYPE, kind)
                    .body(form(name, document)?)
            }
            Feed::Status(id) => self.client.get(task(id)).header(header::ACCEPT, json),
            Feed::Answers(id) => self
                .client
                .get(format!("{}/download_result_file", task(id))),
        };
        let request = request
            .bearer_auth(access_token)
            .header(header::ACCEPT_LANGUAGE, LANGUAGE);
        request.send().await.ok().map(Reply)
    }

    /// Calls eBay, once, as the seller whose access token this is (`call` of
    /// `ebay-publication/api/provider.ts`). `path` is all that follows the host. None
    /// for no answer: whether eBay did what it was asked is not known then, and the
    /// caller has to look before it asks again.
    pub async fn send(&self, call: Call, path: &str, access_token: &str) -> Option<Answered> {
        self.ask(call, path, access_token).await.ok()
    }

    /// `send`, which also tells no answer from a success that cannot be read. That one leaves
    /// as open what eBay did, and its status is the error.
    pub async fn ask(
        &self,
        call: Call,
        path: &str,
        access_token: &str,
    ) -> Result<Answered, Option<u16>> {
        self.ask_within(CALLING, call, path, access_token).await
    }

    pub(crate) async fn ask_within(
        &self,
        longest: Duration,
        call: Call,
        path: &str,
        access_token: &str,
    ) -> Result<Answered, Option<u16>> {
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
            .header(header::ACCEPT, "application/json")
            .header(header::ACCEPT_LANGUAGE, LANGUAGE);
        let request = match body {
            Some(body) => request
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_LANGUAGE, LANGUAGE)
                .body(body),
            // As fetch sends it. The client leaves it out.
            None if method == Method::POST => request.header(header::CONTENT_LENGTH, 0),
            None => request,
        };
        let Ok(Ok(sent)) = timeout_at(until, request.send()).await else {
            return Err(None);
        };
        let reply = Reply(sent);
        if reply.elsewhere() {
            return Err(None);
        }
        let (status, ok) = (reply.status(), reply.ok());
        // eBay answers a stored item or offer without a body.
        if stores && ok {
            return Ok(Answered::bare(status));
        }
        match timeout_at(until, reply.json(CALLED)).await.ok().flatten() {
            Some(answer) => Ok(Answered::read(status, answer)),
            None if ok => Err(Some(status)),
            None => Ok(Answered::bare(status)),
        }
    }

    /// Asks eBay to revoke a grant (`sendRevocation`). The last status it answered with, or None
    /// without one. None of them proves that the grant is gone.
    pub async fn revoke(&self, refresh_token: &str) -> Option<u16> {
        let ask = async {
            let mut status = None;
            for _ in 0..TRIES {
                let fields = [
                    ("token", refresh_token),
                    ("token_type_hint", "refresh_token"),
                ];
                let reply = self.post("/revoke", &fields).await.ok()?;
                status = Some(reply.status().as_u16());
                if !again(reply.status()) {
                    break;
                }
            }
            status
        };
        tokio::time::timeout(REVOCATION, ask).await.ok().flatten()
    }

    async fn post(
        &self,
        action: &str,
        fields: &[(&str, &str)],
    ) -> Result<reqwest::Response, reqwest::Error> {
        // The writer may not be held while eBay is waited for.
        let body = form_urlencoded::Serializer::new(String::new())
            .extend_pairs(fields)
            .finish();
        self.client
            .post(format!("{}/identity/v1/oauth2/token{action}", self.base))
            .basic_auth(&self.client_id, Some(self.client_secret.as_str()))
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body)
            .send()
            .await
    }
}

/// Why eBay gave nothing to go on with for a seller who signed in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unanswered {
    /// It gave no answer, or refused.
    Unavailable,
    /// Its answer broke off, or is not what it gives.
    Invalid,
}

impl Unanswered {
    /// As the seller is told.
    pub fn code(self) -> &'static str {
        match self {
            Self::Unavailable => "provider-unavailable",
            Self::Invalid => "invalid-provider-response",
        }
    }
}

/// What a sign-in is known by until its seller comes back (`createOAuthState`). None
/// without randomness.
pub fn sign_in_state() -> Option<String> {
    let bytes: [u8; 32] = generate(&SystemRandom::new()).ok()?.expose();
    Some(URL_SAFE_NO_PAD.encode(bytes))
}

/// The bytes eBay answers with by `until` (`readEbayProviderJson`).
async fn told(
    until: Instant,
    request: impl Future<Output = Result<reqwest::Response, reqwest::Error>>,
) -> Result<Zeroizing<Vec<u8>>, Unanswered> {
    let reply = timeout_at(until, request).await.ok().and_then(Result::ok);
    let reply = Reply(reply.ok_or(Unanswered::Unavailable)?);
    // These two never have anything to read.
    if !reply.ok() || matches!(reply.status(), 204 | 205) {
        return Err(Unanswered::Unavailable);
    }
    let body = timeout_at(until, reply.body(ANSWER)).await;
    body.ok().and_then(Result::ok).ok_or(Unanswered::Invalid)
}

/// The id in what eBay says of a user (`parseIdentity`). Nothing else of it is read.
fn user(answer: &[u8]) -> Option<Zeroizing<String>> {
    let answer = String::from_utf8_lossy(answer);
    let user_id: Zeroizing<String> = member(members(answer.as_bytes())?.remove("userId")?)?;
    let is_id = (1..=USER).contains(&user_id.len()) && !user_id.contains(|c| c < ' ');
    is_id.then_some(user_id)
}

/// What `Ebay::listings` asks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Listings {
    /// For the seller's live listings, whatever made them.
    Search,
    /// To move listings into the Inventory API, which cannot be undone.
    Move,
}

/// What `Ebay::feed` asks. A task takes one file, which eBay works through afterwards.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Feed<'a> {
    /// For a task as this JSON describes it. It does nothing until it has a file.
    Create(&'a str),
    /// To take an XML document of this name for a task, which starts eBay's work.
    Upload {
        id: &'a str,
        name: &'a str,
        document: &'a str,
    },
    /// Where a task stands.
    Status(&'a str),
    /// The file eBay answers a task's file with.
    Answers(&'a str),
}

/// A form with one part, the file `name`. None for a document that would end it early.
fn form(name: &str, document: &str) -> Option<String> {
    let whole = !name.contains(['"', '\r', '\n']) && !document.contains(BOUNDARY);
    whole.then(|| {
        format!(
            "--{BOUNDARY}\r\n\
             Content-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\n\
             Content-Type: application/xml\r\n\r\n\
             {document}\r\n--{BOUNDARY}--\r\n"
        )
    })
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
    errors: Value,
}

impl Answered {
    fn bare(status: u16) -> Self {
        Self {
            status,
            ids: Vec::new(),
            body: Value::Null,
            said: None,
            errors: Value::Null,
        }
    }

    /// An answer as `Ebay::send` gives it, which a stand-in for eBay can give too.
    pub fn read(status: u16, mut answer: Value) -> Self {
        let mut answered = Self::bare(status);
        let errors = &answer["errors"];
        answered.ids = error_ids(errors);
        if answered.ok() {
            answered.body = answer;
        } else {
            answered.said = explanation(errors);
            if let Some(errors) = answer.get_mut("errors") {
                answered.errors = errors.take();
            }
        }
        answered
    }

    /// `Response.ok`
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// Why eBay refused, in its own words. They are the seller's to read and may name
    /// what they sell, so they belong in no error, and in no log but the one `errors` is for.
    pub fn explanation(&self) -> Option<&str> {
        self.said.as_deref()
    }

    /// All that eBay lists as wrong in a refusal, in its own words. Only the log of refused
    /// changes to a listing takes them, which keeps them short.
    pub fn errors(&self) -> &Value {
        &self.errors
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

/// Why the bytes of an answer are not known.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unread {
    /// They are more than the caller takes.
    TooMany,
    /// They stopped coming.
    Broken,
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

    /// The address it names for what was made, which is never asked for as such.
    pub fn location(&self) -> Option<&str> {
        self.0.headers().get(header::LOCATION)?.to_str().ok()
    }

    /// The document it holds, whatever its status. None for one of more bytes than
    /// `most`, and for what is not JSON.
    pub async fn json(self, most: usize) -> Option<Value> {
        let body = self.body(most).await.ok()?;
        serde_json::from_str(&String::from_utf8_lossy(&body)).ok()
    }

    /// Its bytes, whatever its status.
    pub async fn body(mut self, most: usize) -> Result<Zeroizing<Vec<u8>>, Unread> {
        let mut body = Zeroizing::new(Vec::new());
        while let Some(chunk) = self.0.chunk().await.map_err(|_| Unread::Broken)? {
            if body.len() + chunk.len() > most {
                return Err(Unread::TooMany);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    }
}

fn again(status: StatusCode) -> bool {
    status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error()
}
