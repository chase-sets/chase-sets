//! What agents find at `/mcp` before they call anything: which tools and resources there are for them.
//! Calls and reads of a resource are left to the TypeScript API, which has the handlers.
//! README.md says who sees what.

mod catalog;
#[cfg(test)]
mod incumbent_tests;
mod protocol;

use catalog::{Capability, Catalog};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Call, Caller, Context, Failed, Hosted,
    Mount, PLATFORM_ADMIN, Refusals, Relayed, Rule, Waits,
};
use chase_sets_auth_request_actor::of_role;
use chase_sets_event_store::{Pool, room};
use chase_sets_identity_api::membership;
use chase_sets_projection_runner::js;
use corten::http::{HeaderMap, Method, StatusCode};
use protocol::Protocol;
use serde_json::{Value, json};
use std::{path::Path, sync::Arc};

/// The mount. It is no bounded context and has no database of its own.
pub const NAME: &str = "agent-tools";

const TALK: &str = "/mcp";
const SERVICES: &str = "/mcp/services";
const TOOLS: &str = "/mcp/tools";
const RESOURCES: &str = "/mcp/resources";

const OPERATE: &str = "operations:write";
const OBSERVE: &str = "operations:read";

/// What asks for a list is a few hundred bytes. Anything longer is a call, and goes to the TypeScript API
/// as it arrives, which sets it no limit.
const LONGEST: usize = 64 * 1024;

/// Where the image has the built widgets, from the directory both of the pod's servers start in.
const WIDGETS: &str = "deployables/agent-apps/build";

const fn optional(method: Method, path: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Optional,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::None,
    }
}

/// Which pages of others may ask, and what their browsers are told, is the TypeScript API's to say.
/// Agents do not send these headers.
const fn from_a_page(method: Method, path: &'static str, header: &'static str) -> Relayed {
    Relayed {
        method,
        path,
        asked: Some(Asked::Header(header)),
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            optional(Method::GET, SERVICES),
            optional(Method::GET, TOOLS),
            optional(Method::GET, RESOURCES),
            optional(Method::POST, TALK),
        ],
        relayed: &[
            from_a_page(Method::GET, SERVICES, "origin"),
            from_a_page(Method::GET, TOOLS, "origin"),
            from_a_page(Method::GET, RESOURCES, "origin"),
            from_a_page(Method::POST, TALK, "origin"),
            from_a_page(Method::POST, TALK, "sec-fetch-site"),
            Relayed {
                method: Method::POST,
                path: TALK,
                asked: Some(Asked::Larger(LONGEST)),
            },
        ],
        projections: &[],
    },
    reads: &[],
    settings: &[],
    answers: |hosted| Arc::new(AgentTools::new(hosted, Path::new(WIDGETS))),
};

struct AgentTools {
    identity: Pool,
    catalog: Catalog,
}

/// Who asks, as far as it decides what there is for them.
struct Asker<'a> {
    caller: &'a Caller,
    membership_id: &'a str,
    /// What an agent was granted. None for a person.
    scopes: Option<&'a [String]>,
}

/// What one request may see. An operator's authority is looked up at most once for it.
#[derive(Clone, Copy)]
struct Sight<'a> {
    asker: Option<&'a Asker<'a>>,
    is_operator: bool,
}

impl Asker<'_> {
    /// Whether a grant's scopes reach an operator's tool at all. A person's session always does.
    fn reaches(&self, one: &Capability) -> bool {
        self.scopes.is_none_or(|scopes| {
            let has = |scope: &str| scopes.iter().any(|granted| granted == scope);
            has(OPERATE) || (one.is_read && has(OBSERVE))
        })
    }

    fn may(&self, one: &Capability) -> bool {
        self.scopes.is_none_or(|scopes| {
            one.permissions.iter().all(|it| self.caller.may(it))
                && one.scopes.iter().all(|it| scopes.contains(it))
        })
    }
}

impl Sight<'_> {
    fn sees(self, one: &Capability) -> bool {
        match self.asker {
            None => one.is_public && one.is_available(),
            Some(asker) if one.is_operators => {
                self.is_operator
                    && asker.reaches(one)
                    && (one.permissions.iter())
                        .all(|it| of_role(PLATFORM_ADMIN).contains(&it.as_str()))
            }
            Some(asker) => asker.may(one),
        }
    }
}

impl AgentTools {
    fn new(hosted: &Hosted, widgets: &Path) -> Self {
        Self {
            identity: hosted.database(crate::config::IDENTITY),
            catalog: Catalog::new(widgets),
        }
    }

    /// `createIdentityOperatorAuthority`: only the membership's own stream says who operates the
    /// platform, not the projection the caller's role comes from. Whatever cannot be read is a no.
    async fn is_operator(&self, asker: &Asker<'_>) -> bool {
        let reaches = |scope: &String| scope == OPERATE || scope == OBSERVE;
        let may = (asker.scopes).is_none_or(|scopes| scopes.iter().any(reaches));
        if !may || asker.membership_id.is_empty() {
            return false;
        }
        let Ok(told) = membership(&self.identity, asker.membership_id).await else {
            return false;
        };
        told.id.is_some()
            && told.user_id.as_deref() == Some(&asker.caller.user_id)
            && told.account_id.as_deref() == Some(&asker.caller.account_id)
            && told.is_active
            && told.role_key.as_deref() == Some(PLATFORM_ADMIN)
    }

    /// A list between the two texts given. None leaves the request to the TypeScript API.
    async fn list(
        &self,
        what: &str,
        asker: Option<&Asker<'_>>,
        [before, after]: [&str; 2],
    ) -> Result<Answer, Failed> {
        // No tool depends on the widgets.
        if what != TOOLS && !self.catalog.knows_widgets {
            return Ok(Answer::relayed());
        }
        let is_operator = match asker {
            Some(asker) => self.is_operator(asker).await,
            None => false,
        };
        let sight = Sight { asker, is_operator };
        let sees = |one: &Capability| sight.sees(one);
        let mut told = match what {
            SERVICES => self.catalog.services(sees),
            TOOLS => self.catalog.tools(sees),
            _ => self.catalog.resources(sees),
        };
        told.insert(0, before);
        told.push(after);
        room::makes(told.iter().map(|it| it.len()).sum()).await?;
        Ok(Answer::written(told.concat()))
    }

    async fn talk(
        &self,
        headers: &HeaderMap,
        sent: &[u8],
        asker: Option<&Asker<'_>>,
    ) -> Result<Answer, Failed> {
        // What does not read as JSON here may in JavaScript.
        let Ok(asked) = serde_json::from_slice::<Value>(sent) else {
            return Ok(Answer::relayed());
        };
        let Some(id) = echoed(&asked["id"]) else {
            return Ok(Answer::relayed());
        };
        let method = match asked["method"].as_str() {
            Some(method @ ("server/discover" | "initialize" | "tools/list" | "resources/list")) => {
                method
            }
            _ => return Ok(Answer::relayed()),
        };
        let failed = |code: i32, message: String| json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } });
        let params = &asked["params"];
        let protocol = match Protocol::of(headers, method, params) {
            Ok(protocol) => protocol,
            Err(protocol::Refused::Unclear) => return Ok(Answer::relayed()),
            Err(protocol::Refused::Told(code, message, data)) => {
                let mut told = failed(code, message);
                if let Some(data) = data {
                    told["error"]["data"] = data;
                }
                return Ok(Answer::new(StatusCode::BAD_REQUEST, told));
            }
        };
        let result = match method {
            "server/discover" => protocol::discovery(),
            "initialize" => match protocol.begin(params) {
                Ok(begun) => begun,
                Err(message) => return Ok(Answer::ok(failed(-32601, message))),
            },
            _ => {
                let what = if method == "tools/list" {
                    TOOLS
                } else {
                    RESOURCES
                };
                let before = format!(r#"{{"jsonrpc":"2.0","id":{},"result":"#, js::stringify(&id));
                return self.list(what, asker, [&before, "}"]).await;
            }
        };
        Ok(Answer::ok(
            json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        ))
    }
}

/// An id as it is sent back. None for a number JavaScript may write another way, and for what holds one.
fn echoed(id: &Value) -> Option<Value> {
    const SAFE: i64 = (1 << 53) - 1;
    let is_plain = match id {
        Value::Null | Value::Bool(_) | Value::String(_) => true,
        Value::Number(number) => number
            .as_i64()
            .is_some_and(|id| (-SAFE..=SAFE).contains(&id)),
        Value::Array(_) | Value::Object(_) => false,
    };
    is_plain.then(|| id.clone())
}

impl Answers for AgentTools {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move {
            let asker = call.caller.as_ref().zip(acting.as_ref());
            let asker = asker.map(|(caller, acting)| Asker {
                caller,
                membership_id: &acting.membership_id,
                scopes: acting.scopes.as_deref(),
            });
            if rule.path != TALK {
                return self.list(rule.path, asker.as_ref(), [""; 2]).await;
            }
            // It stores nothing, so whatever is left to the TypeScript API may go there.
            room::changes_only_databases();
            match call.body.read().await {
                Ok(sent) => self.talk(&call.headers, &sent, asker.as_ref()).await,
                Err(refused) => Ok(refused),
            }
        })
    }
}
