//! What a signed-in person sees and sets of the agents linked to their account, and what an agent
//! platform is told of a token. README.md lists the routes and the database access they need.

mod activity;
mod grants;
#[cfg(test)]
mod incumbent_tests;
mod revocation;
mod webhooks;

use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Body, Call, Caller, Context, Failed, Hosted, Mount,
    Refusals, Rule, Waits, coerce,
};
use chase_sets_event_store::{Param, Pool, Row, Type};
use chase_sets_projection_runner::js;
use http::{Method, StatusCode};
use serde_json::{Map, Value, json};
use std::sync::Arc;

/// The mount. Its rows are Auth's, Identity's and the platform's own.
pub const NAME: &str = "agent-authorizations";
const AUTH: &str = "auth";
const IDENTITY: &str = "identity";
const CONTROL: &str = "platform-control";

const LIST: &str = "/ucp/oauth/authorizations";
const ONE: &str = "/ucp/oauth/authorizations/{id}";
const ACTIVITY: &str = "/ucp/oauth/authorizations/{id}/activity";
const MANDATE: &str = "/ucp/oauth/authorizations/{id}/mandate";
const WEBHOOK: &str = "/ucp/oauth/authorizations/{id}/webhook";
const DELIVERIES: &str = "/ucp/oauth/authorizations/{id}/webhook-deliveries";
const REVOCATION: &str = "/ucp/oauth/authorizations/{id}/revocation/{attemptId}";
const INTROSPECT: &str = "/ucp/oauth/introspect";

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
        ],
        relayed: &[],
        projections: &[],
    },
    reads: &[CONTROL],
    settings: &[],
    answers: |hosted| Arc::new(AgentAuthorizations::new(hosted)),
};

struct AgentAuthorizations {
    auth: Pool,
    identity: Pool,
    control: Pool,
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
        Self {
            auth: hosted.database(AUTH),
            identity: hosted.database(IDENTITY),
            control: hosted.database(CONTROL),
        }
    }

    async fn handle(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        if rule.path == INTROSPECT {
            return grants::introspect(&self.identity, &self.control, call).await;
        }
        let is_revocation = rule.path == REVOCATION;
        // `isInteractiveSessionActor`: neither a guest nor an agent has a session.
        let session = acting.and_then(|acting| acting.session_id);
        let person = match (call.caller, session) {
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

impl Answers for AgentAuthorizations {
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
