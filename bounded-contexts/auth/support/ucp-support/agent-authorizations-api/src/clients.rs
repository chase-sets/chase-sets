//! The programs of agent platforms: one registers itself, or keeps a document about itself at the
//! address that is its id (`parseClientRegistrationMetadata` and `resolveOAuthClientMetadata`).

use crate::{AgentAuthorizations, Fields, grants, refused, webhooks};
use chase_sets_api_mounts::{
    Answer, Call, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_auth_webhook_dispatch_runner::send::Sender;
use chase_sets_event_store::{Param, Pool, Type, create_id};
use chase_sets_projection_runner::{js, time};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    sync::{Semaphore, SemaphorePermit},
    time as clock,
};
use url::Url;

pub const REGISTERED: &str =
    "SELECT client_id, client_name, client_uri, platform_profile_url, redirect_uris, scopes,
            grant_types, response_types, token_endpoint_auth_method
     FROM identity_ucp_oauth_clients
     WHERE client_id = $1
     LIMIT 1";
const REGISTER: &str = "INSERT INTO identity_ucp_oauth_clients (
         client_id, client_name, client_uri, platform_profile_url, redirect_uris, scopes, grant_types,
         response_types, token_endpoint_auth_method, client_id_issued_at, webhook_callback_url,
         webhook_signing_secret, webhook_signing_secret_created_at
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, 'none', $9::timestamptz, $10, $11,
         CASE WHEN $11::text IS NULL THEN NULL ELSE $9::timestamptz END)";

/// `MAX_CLIENT_METADATA_URL_LENGTH`, `MAX_CLIENT_NAME_LENGTH` and `MAX_REDIRECT_URIS`.
pub const LONGEST_ADDRESS: usize = 2048;
pub const LONGEST_NAME: usize = 120;
pub const MOST_REDIRECTS: usize = 10;
/// `CIMD_FETCH_DEADLINE_MS` and `CIMD_RESPONSE_MAX_BYTES`.
pub const DOCUMENT_LIMIT: Duration = Duration::from_secs(5);
pub const LONGEST_DOCUMENT: usize = 32_768;
/// `CIMD_MAX_CONCURRENT_FETCHES`: how many documents are asked for at a time.
pub const DOCUMENTS: usize = 16;
pub const MANY_DOCUMENTS: &str =
    "Too many OAuth clients are being checked right now. Please retry in a few seconds.";
/// Whom an authorization is for, and how a token is got.
pub const BY_CODE: &str = "authorization_code";
pub const BY_REFRESH: &str = "refresh_token";

const CONFIDENTIAL: &str =
    "Confidential client credentials are not supported for agent-platform clients.";
const NOT_PUBLIC: &str = "Only public clients using token_endpoint_auth_method=none are supported.";
const GRANTS: &str = "Only authorization_code and refresh_token grants are supported.";
const NEEDS_CODE: &str = "authorization_code is required.";
const RESPONSES: &str = "Only response_type code is supported.";
const NO_REDIRECT: &str = "At least one redirect_uri is required.";
const MANY_REDIRECTS: &str = "No more than 10 redirect_uris are supported.";
const LONG_REDIRECTS: &str = "redirect_uris are too long.";
const UNTRUSTED_REDIRECTS: &str = "redirect_uris must be HTTPS URLs or localhost HTTP URLs.";
const FRAGMENTS: &str = "redirect_uris must not include fragments.";
const SCOPES: &str = "scope contains unsupported OAuth scopes.";
const LONG_NAME: &str = "client_name is too long.";
const NO_PROFILE: &str = "A trusted platform_profile_url or client_uri is required.";
const LONG_ADDRESSES: &str = "Client metadata URLs are too long.";
const UNTRUSTED_URI: &str = "client_uri must be an HTTPS URL or localhost HTTP URL.";

/// What a client says of itself.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Client {
    pub name: Option<String>,
    pub uri: Option<String>,
    pub profile: String,
    pub redirects: Vec<String>,
    pub scopes: Vec<String>,
    pub grants: Vec<String>,
    pub responses: Vec<String>,
}

/// `readString`
pub fn text<'a>(of: &'a Fields, field: &str) -> Option<&'a str> {
    let text = js::trim(of.get(field)?.as_str()?);
    (!text.is_empty()).then_some(text)
}

/// `normalizeStringArray`. None for what is no list.
fn texts(listed: Option<&Value>) -> Option<Vec<String>> {
    let texts = listed?.as_array()?.iter().filter_map(Value::as_str);
    let mut texts: Vec<String> = texts.map(|text| js::trim(text).to_owned()).collect();
    texts.retain(|text| !text.is_empty());
    js::sort(&mut texts);
    texts.dedup();
    Some(texts)
}

/// `isLocalHost`
fn is_local(host: &str) -> bool {
    let host = host.to_lowercase();
    host == "localhost" || host == "127.0.0.1" || host.ends_with(".localhost")
}

/// `isTrustedHttpUrl`
pub fn is_trusted(address: &str) -> bool {
    Url::parse(address).is_ok_and(|url| {
        url.scheme() == "https" || (url.scheme() == "http" && url.host_str().is_some_and(is_local))
    })
}

/// `normalizeRequestedScopes`. None where one of them is no scope.
pub fn asked_scopes(asked: Option<&str>) -> Option<Vec<&'static str>> {
    let asked = asked.unwrap_or_default().split(js::is_whitespace);
    let asked: Vec<&str> = asked.filter(|scope| !scope.is_empty()).collect();
    if asked.is_empty() {
        return Some(vec!["catalog:read", "dev.ucp.shopping.order:read"]);
    }
    let is_known = |scope: &&str| grants::SCOPES.contains(scope);
    let are_known = asked.iter().all(is_known);
    let is_asked = |scope: &&str| asked.contains(scope);
    are_known.then(|| grants::SCOPES.into_iter().filter(is_asked).collect())
}

/// `parseClientRegistrationMetadata`. Only one that registers itself may leave its own addresses out: it is
/// known by the origin of its first redirect then.
pub fn read(sent: &Fields, registers: bool) -> Result<Client, &'static str> {
    let has_keys = sent.get("jwks").is_some_and(Value::is_object);
    if text(sent, "client_secret").is_some() || text(sent, "jwks_uri").is_some() || has_keys {
        return Err(CONFIDENTIAL);
    }
    if text(sent, "token_endpoint_auth_method").is_some_and(|method| method != "none") {
        return Err(NOT_PUBLIC);
    }
    let known = || vec![BY_CODE.to_owned(), BY_REFRESH.to_owned()];
    let grants = texts(sent.get("grant_types")).unwrap_or_else(known);
    if grants.iter().any(|it| it != BY_CODE && it != BY_REFRESH) {
        return Err(GRANTS);
    }
    if !grants.iter().any(|it| it == BY_CODE) {
        return Err(NEEDS_CODE);
    }
    let responses = texts(sent.get("response_types")).unwrap_or_else(|| vec!["code".into()]);
    if responses != ["code"] {
        return Err(RESPONSES);
    }
    let redirects = texts(sent.get("redirect_uris")).unwrap_or_default();
    let Some(first) = redirects.first() else {
        return Err(NO_REDIRECT);
    };
    if redirects.len() > MOST_REDIRECTS {
        return Err(MANY_REDIRECTS);
    }
    let is_long = |address: &str| js::length(address) > LONGEST_ADDRESS;
    if redirects.iter().any(|address| is_long(address)) {
        return Err(LONG_REDIRECTS);
    }
    if !redirects.iter().all(|address| is_trusted(address)) {
        return Err(UNTRUSTED_REDIRECTS);
    }
    let parsed = redirects.iter().map(|address| Url::parse(address));
    let mut fragments = parsed.filter_map(|url| Some(!url.ok()?.fragment()?.is_empty()));
    if fragments.any(|has_one| has_one) {
        return Err(FRAGMENTS);
    }
    let scopes = asked_scopes(sent.get("scope").and_then(Value::as_str)).ok_or(SCOPES)?;

    let uri = text(sent, "client_uri");
    let leaves_out = !sent.contains_key("platform_profile_url") && !sent.contains_key("client_uri");
    let origin = (registers && leaves_out).then(|| Url::parse(first).ok());
    let origin = origin
        .flatten()
        .map(|url| url.origin().ascii_serialization());
    let profile = text(sent, "platform_profile_url").or(uri);
    let profile = profile.or(origin.as_deref());
    let name = text(sent, "client_name");
    if name.is_some_and(|name| js::length(name) > LONGEST_NAME) {
        return Err(LONG_NAME);
    }
    let profile = profile.filter(|address| is_trusted(address));
    let profile = profile.ok_or(NO_PROFILE)?.to_owned();
    if is_long(&profile) || uri.is_some_and(is_long) {
        return Err(LONG_ADDRESSES);
    }
    if uri.is_some_and(|uri| !is_trusted(uri)) {
        return Err(UNTRUSTED_URI);
    }
    Ok(Client {
        name: name.map(str::to_owned),
        uri: uri.map(str::to_owned),
        profile,
        scopes: scopes.into_iter().map(str::to_owned).collect(),
        redirects,
        grants,
        responses,
    })
}

/// One that registers itself. Its secret for webhooks is told here and never again.
pub async fn register(of: &AgentAuthorizations, call: Call) -> Result<Answer, Failed> {
    let whom = call.address();
    if let Some(refused) = of.limits.register.refuses(&of.auth, &whom).await? {
        return Ok(refused);
    }
    let invalid = |why| {
        Ok(refused(
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
            why,
        ))
    };
    let kind = call.header("content-type").unwrap_or_default();
    if !kind.contains("application/json") {
        return Ok(refused(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "OAuth client registration requires application/json metadata.",
        ));
    }
    let sent = match crate::object(call.body).await {
        Ok(Some(sent)) => sent,
        Ok(None) => return invalid("Client metadata is required."),
        Err(unread) => return Ok(unread),
    };
    let client = match read(&sent, true) {
        Ok(client) => client,
        Err(why) => return invalid(why),
    };
    let webhook = match webhooks::registered(&sent) {
        Ok(webhook) => webhook,
        Err(why) => return invalid(why),
    };

    let id = create_id("ocl");
    let now = grants::now_ms();
    let issued = time::iso(now).ok_or_else(rows::unread)?;
    let secret = webhook.map(|_| webhooks::secret()).transpose()?;
    let lists = [
        &client.redirects,
        &client.scopes,
        &client.grants,
        &client.responses,
    ];
    let [redirects, scopes, grants, responses] = lists.map(|list| js::stringify(&json!(list)));
    let params: [Param<'_>; 11] = [
        (&id, Type::TEXT),
        (&client.name, Type::TEXT),
        (&client.uri, Type::TEXT),
        (&client.profile, Type::TEXT),
        (&redirects, Type::TEXT),
        (&scopes, Type::TEXT),
        (&grants, Type::TEXT),
        (&responses, Type::TEXT),
        (&issued, Type::TEXT),
        (&webhook, Type::TEXT),
        (&secret, Type::TEXT),
    ];
    of.auth.session().await?.execute(REGISTER, &params).await?;

    let mut told = Fields::new();
    told.insert("client_id".into(), id.into());
    told.insert("client_id_issued_at".into(), now.div_euclid(1000).into());
    for (field, value) in [("client_name", client.name), ("client_uri", client.uri)] {
        if let Some(value) = value {
            told.insert(field.into(), value.into());
        }
    }
    told.insert("platform_profile_url".into(), client.profile.into());
    told.insert("redirect_uris".into(), client.redirects.into());
    told.insert("scope".into(), client.scopes.join(" ").into());
    told.insert("grant_types".into(), client.grants.into());
    told.insert("response_types".into(), client.responses.into());
    told.insert("token_endpoint_auth_method".into(), "none".into());
    if let Some((address, secret)) = webhook.zip(secret) {
        told.insert("webhook".into(), webhooks::set_up(address, &secret));
    }
    Ok(Answer::new(StatusCode::CREATED, Value::Object(told)))
}

/// What is behind the id of a client.
pub enum Found {
    Client(Client),
    Nobody,
    /// So many documents are read right now that this one was not asked for.
    Busy,
}

/// `clientDocumentsBusy`
pub fn busy() -> Answer {
    let status = StatusCode::SERVICE_UNAVAILABLE;
    let mut answer = refused(status, "temporarily_unavailable", MANY_DOCUMENTS);
    let wait = HeaderValue::from(DOCUMENT_LIMIT.as_secs());
    answer.headers.push((header::RETRY_AFTER, wait));
    answer
}

/// A place to read a document in, for whoever has waited longest. None is one that waited in vain.
pub async fn place(places: &Semaphore) -> Option<SemaphorePermit<'_>> {
    let place = clock::timeout(DOCUMENT_LIMIT, places.acquire()).await;
    place.ok()?.ok()
}

/// Where clients are found.
pub struct Clients {
    auth: Pool,
    /// None where this machine has no way to make a secure connection. No document is read then.
    sender: Option<Sender>,
    places: Semaphore,
}

impl Clients {
    pub fn new(auth: Pool) -> Self {
        Self {
            auth,
            sender: Sender::new(),
            places: Semaphore::new(DOCUMENTS),
        }
    }

    /// `resolveOAuthClientMetadata`. No connection is held while a document is read.
    pub async fn find(&self, id: &str) -> Result<Found, Failed> {
        let held = rows::all(&self.auth, REGISTERED, &[Bind::Text(id)]).await?;
        let held = held.first();
        if let Some(held) = held.filter(|held| held["token_endpoint_auth_method"] == "none") {
            return registered(held).map(Found::Client);
        }
        if !is_document(id) {
            return Ok(Found::Nobody);
        }
        let Some(_place) = place(&self.places).await else {
            return Ok(Found::Busy);
        };
        Ok(self.document(id).await.map_or(Found::Nobody, Found::Client))
    }

    /// `readClientIdMetadataDocument`. Whatever is wrong with it, there is no client then.
    async fn document(&self, id: &str) -> Option<Client> {
        let sender = self.sender.as_ref()?;
        let read = sender.read(id, DOCUMENT_LIMIT, LONGEST_DOCUMENT).await;
        described(id, &read?)
    }
}

fn registered(held: &Fields) -> Result<Client, Failed> {
    let said = |field: &str| held[field].as_str().map(str::to_owned);
    let list = |field: &str| texts(held.get(field)).unwrap_or_default();
    Ok(Client {
        name: said("client_name"),
        uri: said("client_uri"),
        profile: said("platform_profile_url").ok_or_else(rows::unread)?,
        redirects: list("redirect_uris"),
        scopes: list("scopes"),
        grants: list("grant_types"),
        responses: list("response_types"),
    })
}

/// `isClientIdMetadataUrl`
pub fn is_document(id: &str) -> bool {
    id.len() <= LONGEST_ADDRESS
        && Url::parse(id)
            .is_ok_and(|url| url.scheme() == "https" && !url.host_str().is_some_and(is_local))
}

/// The client a document describes. It may leave its id out, and may not name another.
pub fn described(id: &str, document: &[u8]) -> Option<Client> {
    let document = coerce::parse(document)?;
    let document = document.as_object()?;
    let client = read(document, false).ok()?;
    let is_own = text(document, "client_id").is_none_or(|named| named == id);
    is_own.then_some(client)
}
