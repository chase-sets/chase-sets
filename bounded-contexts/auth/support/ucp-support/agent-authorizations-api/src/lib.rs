//! How an agent's platform registers and how a person links one of its agents to their account, what
//! they see and set of it afterwards, how that ends, and what a platform is told of a token. README.md lists the routes and the database access they need.

mod activity;
mod clients;
mod codes;
mod consents;
mod ending;
mod grants;
#[cfg(test)]
mod incumbent_tests;
mod limits;
#[cfg(test)]
mod oauth_tests;
mod revocation;
mod tokens;
mod webhooks;

use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Body, Call, Caller, Context, Failed, Hosted, Mount,
    Refusals, Rule, Setting, Waits, coerce, origin,
};
use chase_sets_event_store::{Param, Pool, Row, Type};
use chase_sets_projection_runner::js;
use http::{Method, StatusCode};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// The mount. Its rows are Auth's, Identity's and the platform's own.
pub const NAME: &str = "agent-authorizations";
const AUTH: &str = "auth";
const IDENTITY: &str = "identity";
const CONTROL: &str = "platform-control";
/// The only other store that acts on a grant.
const MARKETPLACE: &str = "marketplace";
/// Where the payment methods are that were saved under a grant.
const PAYMENTS: &str = "payments";

const LIST: &str = "/ucp/oauth/authorizations";
const ONE: &str = "/ucp/oauth/authorizations/{id}";
const ACTIVITY: &str = "/ucp/oauth/authorizations/{id}/activity";
const MANDATE: &str = "/ucp/oauth/authorizations/{id}/mandate";
const WEBHOOK: &str = "/ucp/oauth/authorizations/{id}/webhook";
const DELIVERIES: &str = "/ucp/oauth/authorizations/{id}/webhook-deliveries";
const REVOCATION: &str = "/ucp/oauth/authorizations/{id}/revocation/{attemptId}";
const INTROSPECT: &str = "/ucp/oauth/introspect";
const REGISTER: &str = "/ucp/oauth/register";
const AUTHORIZE: &str = "/ucp/oauth/authorize";
const CONSENT: &str = "/ucp/oauth/consent";
const TOKEN: &str = "/ucp/oauth/token";
const REVOKE: &str = "/ucp/oauth/revoke";
const END: &str = "/ucp/oauth/authorizations/{id}/revoke";

const NO_GRANT: &str = "No linked agent grant matches this account.";
const NO_CLIENT: &str = "The OAuth client registration no longer exists.";
/// Holds the grant as it is until what is done under it is stored (`withActiveGrant`).
const HOLD: &str = "SELECT authorization_id FROM identity_linked_platform_authorizations WHERE account_id = $1 AND authorization_id = $2 AND status = 'active' FOR SHARE";

/// Every refusal is told here, in the words of the TypeScript API.
const fn rule(method: Method, path: &'static str, access: Access) -> Rule {
    Rule {
        method,
        path,
        access,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::None,
    }
}

/// The marketplace's address, where people sign in.
const SITE: &str = "CHASE_SETS_MARKETPLACE_ORIGIN";
const ACCESS_LASTS: &str = "UCP_OAUTH_ACCESS_TOKEN_TTL_MS";
const REFRESH_LASTS: &str = "UCP_OAUTH_REFRESH_TOKEN_TTL_MS";
const CODE_LASTS: &str = "UCP_OAUTH_AUTHORIZATION_CODE_TTL_MS";

const fn setting(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            rule(Method::GET, LIST, Access::Optional),
            rule(Method::GET, ONE, Access::Optional),
            rule(Method::GET, ACTIVITY, Access::Optional),
            rule(Method::PUT, MANDATE, Access::Optional),
            rule(Method::GET, WEBHOOK, Access::Optional),
            rule(Method::PUT, WEBHOOK, Access::Optional),
            rule(Method::GET, DELIVERIES, Access::Optional),
            rule(Method::GET, REVOCATION, Access::Optional),
            rule(Method::POST, INTROSPECT, Access::Open),
            rule(Method::POST, REGISTER, Access::Open),
            rule(Method::GET, AUTHORIZE, Access::Optional),
            rule(Method::POST, AUTHORIZE, Access::Optional),
            rule(Method::GET, CONSENT, Access::Optional),
            rule(Method::POST, TOKEN, Access::Open),
            rule(Method::POST, REVOKE, Access::Open),
            rule(Method::POST, END, Access::Optional),
        ],
        relayed: &[],
        projections: &[],
    },
    reads: &[CONTROL, MARKETPLACE, PAYMENTS],
    settings: &[
        setting(origin::TRUST_FORWARDED),
        setting(SITE),
        setting(ACCESS_LASTS),
        setting(REFRESH_LASTS),
        setting(CODE_LASTS),
        setting("CHASE_SETS_RATE_LIMITS_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_REGISTER_IP_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_REGISTER_IP_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_REGISTER_IP_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_AUTHORIZE_IP_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_AUTHORIZE_IP_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_AUTHORIZE_IP_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_CONSENT_USER_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_CONSENT_USER_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_CONSENT_USER_DISABLED"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_TOKEN_IP_MAX"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_TOKEN_IP_WINDOW_MS"),
        setting("CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_TOKEN_IP_DISABLED"),
    ],
    answers: |hosted| Arc::new(AgentAuthorizations::new(hosted)),
};

struct AgentAuthorizations {
    auth: Pool,
    identity: Pool,
    control: Pool,
    marketplace: Pool,
    payments: Pool,
    clients: clients::Clients,
    limits: limits::Limits,
    lifetimes: Option<Lifetimes>,
    /// None where the settings name no address of the marketplace.
    site: Option<String>,
    trusts_forwarded: bool,
}

/// How long what is given to a platform is good for, in milliseconds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Lifetimes {
    access_ms: i64,
    refresh_ms: i64,
    code_ms: i64,
}

impl Lifetimes {
    /// `getBoundedDurationEnv` of each. None where a setting is no number or out of bounds: the TypeScript
    /// API does not start then.
    fn of<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Option<Self> {
        const MINUTE_MS: i64 = 60 * 1000;
        const DAY_MS: i64 = 24 * 60 * MINUTE_MS;
        let read = |name: &str, usual: i64, least: i64, most: i64| {
            let given = setting(name)
                .map(js::trim)
                .filter(|given| !given.is_empty());
            let Some(given) = given else {
                return Some(usual);
            };
            let given = coerce::number_of(given);
            let is_within = (least as f64..=most as f64).contains(&given);
            is_within.then_some(given as i64)
        };
        Some(Self {
            access_ms: read(ACCESS_LASTS, 60 * MINUTE_MS, 5 * MINUTE_MS, DAY_MS)?,
            refresh_ms: read(REFRESH_LASTS, 30 * DAY_MS, DAY_MS, 90 * DAY_MS)?,
            code_ms: read(CODE_LASTS, 5 * MINUTE_MS, MINUTE_MS / 2, 15 * MINUTE_MS)?,
        })
    }
}

/// Who is signed in, and with which session.
struct Person {
    who: Caller,
    session: String,
}

/// A row as Node reads it, or a body's fields.
type Fields = Map<String, Value>;

fn refused(status: StatusCode, error: &str, why: &str) -> Answer {
    let told = json!({ "error": error, "error_description": why });
    Answer::new(status, told)
}

fn not_found(why: &str) -> Answer {
    refused(StatusCode::NOT_FOUND, "not_found", why)
}

fn grant_revoked() -> Answer {
    Answer::new(StatusCode::CONFLICT, json!({ "error": "grant_revoked" }))
}

/// `hashSecret`: a token is kept as the hex of its SHA-256.
fn hashed(secret: &str) -> String {
    let digest = Sha256::digest(secret);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `issueOpaqueToken`
fn opaque(kind: &str) -> Result<String, Failed> {
    let mut bytes = [0; 18];
    getrandom::fill(&mut bytes).map_err(|_| Failed("no randomness".into()))?;
    let rest: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("{kind}_{rest}"))
}

/// `readFormOrJson`. Of several fields with one name, the last.
async fn form(call: Call) -> Result<Fields, Answer> {
    let kind = call.header("content-type").unwrap_or_default();
    if !kind.contains("application/x-www-form-urlencoded") {
        return Ok(object(call.body).await?.unwrap_or_default());
    }
    let body = call.body.read().await?;
    let fields = url::form_urlencoded::parse(&body).into_owned();
    Ok(fields.map(|(name, value)| (name, value.into())).collect())
}

/// `readObject` of a body, or what the host says of one it does not read.
async fn object(body: Body) -> Result<Option<Fields>, Answer> {
    Ok(match coerce::parse(&body.read().await?) {
        Some(Value::Object(fields)) => Some(fields),
        _ => None,
    })
}

/// `Number.parseInt`, where that is a whole number.
fn leading_number(text: &str) -> Option<f64> {
    let text = js::trim(text);
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    let end = unsigned.find(|letter: char| !letter.is_ascii_digit());
    let number: f64 = unsigned[..end.unwrap_or(unsigned.len())].parse().ok()?;
    let number = if text.starts_with('-') {
        -number
    } else {
        number
    };
    number.is_finite().then_some(number)
}

impl AgentAuthorizations {
    fn new(hosted: &Hosted) -> Self {
        let auth = hosted.database(AUTH);
        Self {
            clients: clients::Clients::new(auth.clone()),
            auth,
            identity: hosted.database(IDENTITY),
            control: hosted.database(CONTROL),
            marketplace: hosted.database(MARKETPLACE),
            payments: hosted.database(PAYMENTS),
            limits: limits::Limits::of(hosted),
            lifetimes: Lifetimes::of(|name| hosted.setting(name)),
            site: consents::site(hosted.setting(SITE)),
            trusts_forwarded: origin::trusts_forwarded(|name| hosted.setting(name)),
        }
    }

    fn lifetimes(&self) -> Result<Lifetimes, Failed> {
        let why = || Failed("a setting of how long a token lasts cannot be read".into());
        self.lifetimes.ok_or_else(why)
    }

    async fn handle(
        &self,
        rule: &Rule,
        mut call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        match (rule.path, &rule.method) {
            (INTROSPECT, _) => {
                return grants::introspect(&self.identity, &self.control, call).await;
            }
            (REGISTER, _) => return clients::register(self, call).await,
            (AUTHORIZE, &Method::GET) => return consents::ask(self, call, acting).await,
            (AUTHORIZE, _) => return consents::decide(self, call, acting).await,
            (CONSENT, _) => return consents::told(self, call, acting).await,
            (TOKEN, _) => return tokens::token(self, call).await,
            (REVOKE, _) => return ending::by_token(self, call).await,
            _ => {}
        }
        let is_revocation = rule.path == REVOCATION;
        // `isInteractiveSessionActor`: neither a guest nor an agent has a session.
        let session = acting.and_then(|acting| acting.session_id);
        let person = match (call.caller.take(), session) {
            (Some(who), Some(session)) => Person { who, session },
            _ if is_revocation => {
                let status = StatusCode::UNAUTHORIZED;
                return Ok(revocation::state(status, "reauth-required"));
            }
            _ => {
                let told = json!({ "error": "login_required" });
                return Ok(Answer::new(StatusCode::UNAUTHORIZED, told));
            }
        };
        if rule.path == END {
            return ending::by_person(self, &person, call).await;
        }
        let account = &person.who.account_id;
        if rule.path == LIST {
            let grants = grants::all(&self.identity, account).await?;
            let told = grants::told(&self.auth, &self.control, grants).await?;
            return Ok(Answer::ok(json!({ "authorizations": told })));
        }
        let id = call.params.get("id");
        let Some(grant) = grants::one(&self.identity, account, id).await? else {
            return Ok(if is_revocation {
                revocation::state(StatusCode::NOT_FOUND, "route-denied")
            } else {
                not_found(NO_GRANT)
            });
        };
        let client = grants::client_of(&grant)?;
        match (rule.path, &rule.method) {
            (ONE, _) => self.detail(account, id, grant).await,
            (ACTIVITY, _) => activity::told(&self.control, account, id, &call.query).await,
            (REVOCATION, _) => {
                let attempt = call.params.get("attemptId");
                Ok(revocation::told(&self.identity, &person, id, attempt).await)
            }
            (DELIVERIES, _) => webhooks::deliveries(&self.auth, client, account, &call.query).await,
            (WEBHOOK, &Method::GET) => webhooks::told(&self.auth, client, account).await,
            (path, _) => match object(call.body).await {
                Ok(sent) if path == WEBHOOK => webhooks::set(self, account, id, client, sent).await,
                Ok(sent) => grants::set_mandate(self, account, id, sent).await,
                Err(unread) => Ok(unread),
            },
        }
    }

    async fn detail(&self, account: &str, id: &str, grant: Fields) -> Result<Answer, Failed> {
        let is_active = grant["status"] == "active";
        let told = grants::told(&self.auth, &self.control, vec![grant]).await?;
        let is_complete = revocation::is_complete(&self.identity, account, id).await?;
        Ok(Answer::ok(json!({
            "authorization": told.into_iter().next(),
            "revocation_active": is_complete.is_some(),
            "revocation_available": is_complete.map_or(is_active, |is_complete| !is_complete),
        })))
    }

    /// Stores something in `there` while the grant stays active. None, and nothing stored, where it is
    /// not. Identity's connection is always taken first, and is the only one where both are one database.
    async fn while_active(
        &self,
        there: &Pool,
        (account, id): (&str, &str),
        sql: &str,
        params: &[Param<'_>],
    ) -> Result<Option<Vec<Row>>, Failed> {
        let mut grants = self.identity.session().await?;
        grants.begin().await?;
        let own: [Param<'_>; 2] = [(&account, Type::TEXT), (&id, Type::TEXT)];
        let stored = if grants.query(HOLD, &own).await?.is_empty() {
            None
        } else if there.shares_connections_with(&self.identity) {
            Some(grants.query(sql, params).await?)
        } else {
            Some(there.session().await?.query(sql, params).await?)
        };
        grants.commit().await?;
        Ok(stored)
    }
}

/// RFC 6749, section 5.1, and of refusals and failures too.
const UNKEPT: &[(&str, &str)] = &[("cache-control", "no-store"), ("pragma", "no-cache")];

impl Answers for AgentAuthorizations {
    /// A wish is kept, and both are counted.
    fn stores(&self, rule: &Rule) -> bool {
        rule.method == Method::GET && [AUTHORIZE, CONSENT].contains(&rule.path)
    }

    fn always(&self, rule: &Rule) -> &'static [(&'static str, &'static str)] {
        if rule.path == TOKEN { UNKEPT } else { &[] }
    }

    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move { self.handle(rule, call, acting).await })
    }
}
