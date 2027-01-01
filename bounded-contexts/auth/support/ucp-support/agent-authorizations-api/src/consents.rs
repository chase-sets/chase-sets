//! How a person lets an agent act for them. The agent's platform sends them to `GET /authorize`, the
//! page of the marketplace shows what `GET /consent` tells, and what they decide there comes to
//! `POST /authorize`, which sends them back to the platform.

use crate::{
    AgentAuthorizations, Fields,
    clients::{self, BY_CODE, Client, Found, asked_scopes, is_trusted, text},
    form,
    grants::{column, now_ms},
    hashed, opaque, refused,
};
use chase_sets_api_mounts::{
    Acting, Answer, Call, Caller, Failed, origin,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, create_id};
use chase_sets_projection_runner::{js, time};
use http::{HeaderName, HeaderValue, StatusCode, header};
use serde_json::{Value, json};
use url::{Url, form_urlencoded};

const KEEP: &str = "INSERT INTO identity_ucp_oauth_consent_requests (
        token_hash, session_id, user_id, account_id, client_id, redirect_uri, scopes, state,
        code_challenge, code_challenge_method, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, 'S256', $10::timestamptz)";
pub const HELD: &str = "SELECT * FROM identity_ucp_oauth_consent_requests
     WHERE token_hash = $1 AND session_id = $2 AND user_id = $3 AND account_id = $4
       AND consumed_at IS NULL AND expires_at > now()";
pub const USE: &str = "UPDATE identity_ucp_oauth_consent_requests SET consumed_at = now()
       WHERE token_hash = $1 AND session_id = $2 AND user_id = $3 AND account_id = $4
         AND consumed_at IS NULL AND expires_at > now()
       RETURNING *";
pub const MEMBERSHIPS: &str =
    "SELECT accounts.account_id AS \"accountId\", accounts.display_name AS \"accountName\"
       FROM auth_identity_user_memberships AS memberships
       JOIN auth_identity_accounts AS accounts ON accounts.account_id = memberships.account_id
       WHERE memberships.user_id = $1 AND memberships.status = 'active' AND accounts.status = 'active'
       ORDER BY accounts.display_name, accounts.account_id";
pub const KEEP_CODE: &str = "INSERT INTO identity_ucp_oauth_authorization_codes (
         code_id, code_hash, client_id, platform_profile_url, redirect_uri, user_id, account_id, scopes,
         state, code_challenge, code_challenge_method, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12::timestamptz)";
pub const ENDED: &str = "SELECT 1 FROM auth_first_contact_proofs
     WHERE user_id = $1 AND ended_earlier AND ($2::timestamptz IS NULL OR proven_at >= $2::timestamptz)";

const MINUTE_MS: i64 = 60 * 1000;
/// How long a person has to decide.
const DECIDING_MS: i64 = 10 * MINUTE_MS;
/// How long ago an operator may have signed in who lets an agent operate the platform.
const RECENT_MINUTES: f64 = 10.0;
/// `OPERATOR_GRANT_TTL_MS`
pub const OPERATING_MS: i64 = 7 * 24 * 60 * MINUTE_MS;
/// `AGENT_OAUTH_OPERATOR_SCOPES`, which a client need not have registered.
pub const OPERATING: [&str; 2] = ["operations:read", "operations:write"];

const NOT_SCOPES: &str = "Requested scopes are not supported.";
const NOT_ASKED_RIGHT: &str =
    "response_type=code, client_id, trusted redirect_uri, and PKCE S256 are required.";
const NO_CLIENT: &str = "client_id must identify a registered public OAuth client or a trusted Client ID Metadata Document.";
const NOT_ITS_REDIRECT: &str = "redirect_uri is not registered for this client.";
const NOT_ITS_SCOPES: &str = "Requested scopes exceed the registered client metadata.";
const NOT_THEIRS: &str = "Requested scopes cannot be authorized.";

fn bad(error: &str, why: &str) -> Answer {
    refused(StatusCode::BAD_REQUEST, error, why)
}

/// A refusal without a word on why.
fn only(status: StatusCode, error: &str) -> Answer {
    Answer::new(status, json!({ "error": error }))
}

/// Sends the caller on, as Hono's `c.redirect` does. An address that was parsed or encoded is ASCII.
fn sent_to(place: &str) -> Result<Answer, Failed> {
    let place = HeaderValue::from_str(place);
    let place = place.map_err(|_| Failed("a redirect no header can carry".into()))?;
    let mut answer = Answer::text(StatusCode::FOUND, "");
    answer.headers.push((header::LOCATION, place));
    Ok(answer)
}

/// What is between a person and an agent is kept by nobody on the way.
fn private(mut answer: Answer) -> Answer {
    let kept: [(HeaderName, &str); 2] = [
        (header::CACHE_CONTROL, "no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
    ];
    let kept = kept.map(|(name, value)| (name, HeaderValue::from_static(value)));
    answer.headers.extend(kept);
    answer
}

/// Texts as `URLSearchParams` writes them.
fn query<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut query = form_urlencoded::Serializer::new(String::new());
    query.extend_pairs(pairs).finish()
}

/// `isPkceChallenge`
pub fn is_challenge(text: &str) -> bool {
    let is_plain = |byte: u8| byte.is_ascii_alphanumeric() || b"._~-".contains(&byte);
    (43..=128).contains(&text.len()) && text.bytes().all(is_plain)
}

pub fn operates(scopes: &[impl AsRef<str>]) -> bool {
    scopes.iter().any(|it| OPERATING.contains(&it.as_ref()))
}

/// Whether a client said it asks for all of these. Those of an operator it need not say.
fn covers(client: &Client, scopes: &[impl AsRef<str>]) -> bool {
    let mut others = scopes.iter().map(AsRef::as_ref);
    others.all(|it| OPERATING.contains(&it) || client.scopes.iter().any(|own| own == it))
}

fn takes_codes(client: &Client) -> bool {
    let has = |list: &[String], it: &str| list.iter().any(|one| one == it);
    has(&client.responses, "code") && has(&client.grants, BY_CODE)
}

/// Who decides, with their session.
struct Person {
    who: Caller,
    acting: Acting,
    session: String,
}

impl Person {
    /// `isInteractiveSessionActor`
    fn of(who: Option<Caller>, acting: Option<Acting>) -> Option<Self> {
        let (who, acting) = who.zip(acting)?;
        let session = acting.session_id.clone()?;
        Some(Self {
            who,
            acting,
            session,
        })
    }

    /// `resolveOperatorAuthority`. Where it cannot be told they have none.
    async fn is_operator(&self, identity: &Pool) -> bool {
        let told =
            chase_sets_identity_api::operates(identity, &self.who, &self.acting.membership_id);
        told.await.unwrap_or(false)
    }

    fn signed_in_lately(&self) -> bool {
        self.acting.signed_in_within(RECENT_MINUTES, now_ms())
    }

    /// The consent they were asked for with this token, or none that is theirs, open and in time.
    async fn asked(&self, auth: &Pool, sql: &str, hash: &str) -> Result<Option<Consent>, Failed> {
        let binds = [
            Bind::Text(hash),
            Bind::Text(&self.session),
            Bind::Text(&self.who.user_id),
            Bind::Text(&self.who.account_id),
        ];
        let held = rows::all(auth, sql, &binds).await?;
        held.into_iter().next().map(Consent::of).transpose()
    }
}

/// A row of `identity_ucp_oauth_consent_requests`.
struct Consent {
    row: Fields,
    scopes: Vec<String>,
}

impl Consent {
    fn of(row: Fields) -> Result<Self, Failed> {
        let scopes = serde_json::from_value(row["scopes"].clone());
        let scopes = scopes.map_err(|_| rows::unread())?;
        Ok(Self { row, scopes })
    }

    fn text(&self, column_: &str) -> Result<&str, Failed> {
        column(&self.row, column_)
    }

    /// `resolveConsentClient`: as it is now.
    async fn client(&self, clients: &clients::Clients) -> Result<Found, Failed> {
        let redirect = self.text("redirect_uri")?;
        let found = clients.find(self.text("client_id")?).await?;
        let fits = |client: &Client| {
            let is_its_own = client.redirects.iter().any(|own| own == redirect);
            takes_codes(client) && is_its_own && covers(client, &self.scopes)
        };
        Ok(match found {
            Found::Client(client) if !fits(&client) => Found::Nobody,
            found => found,
        })
    }

    /// `consentAuthorizePath`: where they were asked, to be asked again.
    fn path(&self) -> Result<String, Failed> {
        let scopes = self.scopes.join(" ");
        let mut asked = vec![
            ("response_type", "code"),
            ("client_id", self.text("client_id")?),
            ("redirect_uri", self.text("redirect_uri")?),
            ("scope", &scopes),
            ("code_challenge", self.text("code_challenge")?),
            ("code_challenge_method", self.text("code_challenge_method")?),
        ];
        asked.extend(self.row["state"].as_str().map(|state| ("state", state)));
        Ok(format!("{}?{}", crate::AUTHORIZE, query(asked)))
    }
}

/// `signInLocation`: the way back is a path, because sign-in only returns to its own site.
fn sign_in(site: Option<&str>, origin: &str, back: &str) -> Result<Answer, Failed> {
    let site = site.filter(|site| *site != origin).unwrap_or_default();
    sent_to(&format!("{site}/sign-in?{}", query([("returnTo", back)])))
}

/// The marketplace's own address, if the settings name one: `marketplaceOrigin`.
pub fn site(setting: Option<&str>) -> Option<String> {
    let url = Url::parse(js::trim(setting?)).ok()?;
    let address = url.as_str();
    is_trusted(address).then(|| url.origin().ascii_serialization())
}

/// `GET /authorize`: keeps what an agent asks for and sends the person to decide.
pub async fn ask(
    of: &AgentAuthorizations,
    call: Call,
    acting: Option<Acting>,
) -> Result<Answer, Failed> {
    let Some(origin) = origin::of(|name| call.header(name), of.trusts_forwarded) else {
        return Ok(Answer::relayed());
    };
    if let Some(refused) = of
        .limits
        .authorize
        .refuses(&of.auth, &call.address())
        .await?
    {
        return Ok(refused);
    }
    let sent = asked(call.query.raw());
    let sent = |name: &str| sent.iter().find(|(own, _)| own == name).map(|(_, it)| it);
    let trimmed = |name: &str| sent(name).map(|it| js::trim(it));
    let redirect = trimmed("redirect_uri").unwrap_or_default();
    let id = trimmed("client_id").unwrap_or_default();
    let state = trimmed("state");
    let challenge = trimmed("code_challenge").unwrap_or_default();

    let Some(scopes) = asked_scopes(sent("scope").map(String::as_str)) else {
        return Ok(bad("invalid_scope", NOT_SCOPES));
    };
    let is_whole = trimmed("response_type") == Some("code")
        && !id.is_empty()
        && is_trusted(redirect)
        && trimmed("code_challenge_method") == Some("S256")
        && is_challenge(challenge);
    if !is_whole {
        return Ok(bad("invalid_request", NOT_ASKED_RIGHT));
    }
    let client = match of.clients.find(id).await? {
        Found::Client(client) => client,
        Found::Nobody => return Ok(bad("invalid_client", NO_CLIENT)),
        Found::Busy => return Ok(clients::busy()),
    };
    if !takes_codes(&client) {
        return Ok(only(StatusCode::BAD_REQUEST, "unauthorized_client"));
    }
    if !client.redirects.iter().any(|own| own == redirect) {
        return Ok(bad("invalid_request", NOT_ITS_REDIRECT));
    }
    if !covers(&client, &scopes) {
        return Ok(bad("invalid_scope", NOT_ITS_SCOPES));
    }

    let back = || sign_in(of.site.as_deref(), &origin, &back_to(call.query.raw()));
    let Some(person) = Person::of(call.caller, acting) else {
        return back().map(private);
    };
    if operates(&scopes) {
        if !person.is_operator(&of.identity).await {
            return Ok(private(bad("invalid_scope", NOT_THEIRS)));
        }
        if !person.signed_in_lately() {
            return back().map(private);
        }
    }

    let token = opaque("ucp_consent")?;
    let expires = time::iso(now_ms() + DECIDING_MS).ok_or_else(rows::unread)?;
    let (hash, asked_for) = (hashed(&token), json!(scopes).to_string());
    let binds = [
        Bind::Text(&hash),
        Bind::Text(&person.session),
        Bind::Text(&person.who.user_id),
        Bind::Text(&person.who.account_id),
        Bind::Text(id),
        Bind::Text(redirect),
        Bind::Text(&asked_for),
        Bind::Maybe(state),
        Bind::Text(challenge),
        Bind::Text(&expires),
    ];
    rows::all(&of.auth, KEEP, &binds).await?;
    let page = query([("consent_token", token.as_str())]);
    sent_to(&format!("/account/agents/consent?{page}")).map(private)
}

/// The query as `new URL(c.req.url).searchParams` has it.
fn asked(raw: &str) -> Vec<(String, String)> {
    form_urlencoded::parse(raw.as_bytes())
        .into_owned()
        .collect()
}

/// The path and the query of this request, as a parsed address writes them.
pub fn back_to(raw: &str) -> String {
    let url = Url::parse(&format!("http://localhost{}?{raw}", crate::AUTHORIZE));
    let query = url.as_ref().ok().and_then(Url::query).unwrap_or_default();
    if query.is_empty() {
        crate::AUTHORIZE.into()
    } else {
        format!("{}?{query}", crate::AUTHORIZE)
    }
}

/// `GET /consent`: what the page shows.
pub async fn told(
    of: &AgentAuthorizations,
    call: Call,
    acting: Option<Acting>,
) -> Result<Answer, Failed> {
    let invalid = |error| Ok(private(only(StatusCode::BAD_REQUEST, error)));
    let signed_out = || Ok(private(only(StatusCode::UNAUTHORIZED, "login_required")));
    let Some(person) = Person::of(call.caller, acting) else {
        return signed_out();
    };
    let whom = format!("user:{}", person.who.user_id);
    if let Some(refused) = of.limits.consent.refuses(&of.auth, &whom).await? {
        return Ok(refused);
    }
    let token = call.query.get("consent_token").unwrap_or_default();
    let consent = match token {
        "" => None,
        token => person.asked(&of.auth, HELD, &hashed(token)).await?,
    };
    let Some(consent) = consent else {
        return invalid("invalid_request");
    };
    let client = match consent.client(&of.clients).await? {
        Found::Client(client) => client,
        Found::Nobody => return invalid("invalid_request"),
        Found::Busy => return Ok(private(clients::busy())),
    };
    let is_operating = operates(&consent.scopes);
    if is_operating {
        if !person.is_operator(&of.identity).await {
            return invalid("invalid_scope");
        }
        if !person.signed_in_lately() {
            return signed_out();
        }
    }
    let account = &person.who.account_id;
    let memberships = [Bind::Text(&person.who.user_id)];
    let memberships = rows::all(&of.auth, MEMBERSHIPS, &memberships).await?;
    let mut theirs = memberships.iter();
    let name = theirs.find(|it| it["accountId"] == **account);
    let redirect = Url::parse(consent.text("redirect_uri")?).map_err(|_| rows::unread())?;
    let ends = is_operating.then(|| time::iso(now_ms() + OPERATING_MS));
    let client_name = client.name.as_deref();
    let consent = json!({
        "clientName": client_name.map_or_else(|| consent.text("client_id"), Ok)?,
        "redirectOrigin": redirect.origin().ascii_serialization(),
        "sessionId": person.session,
        "accountId": account,
        "accountName": name.map_or_else(|| json!(account), |it| it["accountName"].clone()),
        "scopes": consent.scopes,
        "operatorGrantExpiresAt": ends.flatten(),
        "authorizePath": consent.path()?,
    });
    Ok(private(Answer::ok(with_memberships(consent, memberships))))
}

/// The accounts come before the last field, as the TypeScript API writes them.
fn with_memberships(mut consent: Value, memberships: Vec<Fields>) -> Value {
    if let Some(fields) = consent.as_object_mut()
        && let Some(path) = fields.remove("authorizePath")
    {
        fields.insert("memberships".into(), json!(memberships));
        fields.insert("authorizePath".into(), path);
    }
    json!({ "consent": consent })
}

/// `POST /authorize`: what the person decided. Each consent is decided once.
pub async fn decide(
    of: &AgentAuthorizations,
    call: Call,
    acting: Option<Acting>,
) -> Result<Answer, Failed> {
    if let Some(refused) = of
        .limits
        .authorize
        .refuses(&of.auth, &call.address())
        .await?
    {
        return Ok(refused);
    }
    decided(of, call, acting).await.map(private)
}

async fn decided(
    of: &AgentAuthorizations,
    mut call: Call,
    acting: Option<Acting>,
) -> Result<Answer, Failed> {
    let invalid = |error| Ok(only(StatusCode::BAD_REQUEST, error));
    let own = origin::of(|name| call.header(name), of.trusts_forwarded);
    let is_own = own.is_some() && call.header("origin") == own;
    if !is_own || call.header("sec-fetch-site").as_deref() == Some("cross-site") {
        return Ok(only(StatusCode::FORBIDDEN, "invalid_request"));
    }
    let signed_out = || Ok(only(StatusCode::UNAUTHORIZED, "login_required"));
    let Some(person) = Person::of(call.caller.take(), acting) else {
        return signed_out();
    };
    let sent = match form(call).await {
        Ok(sent) => sent,
        Err(unread) => return Ok(unread),
    };
    let is_approved = match text(&sent, "decision") {
        Some("approve") => true,
        Some("deny") => false,
        _ => return invalid("invalid_request"),
    };
    let Some(token) = text(&sent, "consent_token") else {
        return invalid("invalid_request");
    };
    let hash = hashed(token);
    let Some(consent) = person.asked(&of.auth, HELD, &hash).await? else {
        return invalid("invalid_request");
    };
    let client = match consent.client(&of.clients).await? {
        Found::Client(client) => client,
        Found::Nobody => return invalid("invalid_request"),
        Found::Busy => return Ok(clients::busy()),
    };
    if operates(&consent.scopes) {
        if !person.is_operator(&of.identity).await {
            return Ok(bad("invalid_scope", NOT_THEIRS));
        }
        if !person.signed_in_lately() {
            return sign_in(None, "", &consent.path()?);
        }
    }
    let lifetimes = of.lifetimes()?;
    // Whoever comes first decides. The other finds nothing to decide.
    let Some(bound) = person.asked(&of.auth, USE, &hash).await? else {
        return invalid("invalid_request");
    };
    let redirect = bound.text("redirect_uri")?;
    let state = bound.row["state"].as_str();
    if !is_approved {
        return sent_to(&answered(redirect, state, ("error", "access_denied"))?);
    }
    let code = opaque("ucp_code")?;
    let expires = time::iso(now_ms() + lifetimes.code_ms).ok_or_else(rows::unread)?;
    let (id, hash) = (create_id("cmd"), hashed(&code));
    let scopes = json!(bound.scopes).to_string();
    let binds = [
        Bind::Text(&id),
        Bind::Text(&hash),
        Bind::Text(bound.text("client_id")?),
        Bind::Text(&client.profile),
        Bind::Text(redirect),
        Bind::Text(bound.text("user_id")?),
        Bind::Text(bound.text("account_id")?),
        Bind::Text(&scopes),
        Bind::Maybe(state),
        Bind::Text(bound.text("code_challenge")?),
        Bind::Text(bound.text("code_challenge_method")?),
        Bind::Text(&expires),
    ];
    rows::all(&of.auth, KEEP_CODE, &binds).await?;
    // A first proof deletes the codes it finds. One recorded before this code was stored is found here.
    let since = person.acting.signed_in_at.as_deref();
    let ended = [Bind::Text(&person.who.user_id), Bind::Maybe(since)];
    if !rows::all(&of.auth, ENDED, &ended).await?.is_empty() {
        return signed_out();
    }
    sent_to(&answered(redirect, state, ("code", &code))?)
}

/// The platform's address with what came of it. A `code`, `error` or `state` it had is replaced.
pub fn answered(
    redirect: &str,
    state: Option<&str>,
    (outcome, value): (&str, &str),
) -> Result<String, Failed> {
    let mut url = Url::parse(redirect).map_err(|_| rows::unread())?;
    let mut fields: Vec<(String, String)> = url.query_pairs().into_owned().collect();
    fields.retain(|(name, _)| name != "code" && name != "error");
    if let Some(state) = state {
        // The first keeps its place, as `URLSearchParams.set` has it.
        let first = fields.iter().position(|(name, _)| name == "state");
        let place = first.unwrap_or(fields.len());
        fields.retain(|(name, _)| name != "state");
        fields.insert(place, ("state".into(), state.to_owned()));
    }
    fields.push((outcome.to_owned(), value.to_owned()));
    url.query_pairs_mut().clear().extend_pairs(fields);
    Ok(url.into())
}
