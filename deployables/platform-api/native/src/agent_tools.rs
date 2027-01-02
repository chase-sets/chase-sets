//! What agents find at `/mcp`: which tools and resources there are for them, and what some of them answer.
//! Every other call and read of a resource is left to the TypeScript API, which has the handlers.
//! README.md says who sees what, and what is answered here.

pub(crate) mod admission;
mod audit;
pub(crate) mod calls;
pub(crate) mod catalog;
mod confirmation;
pub(crate) mod grants;
#[cfg(test)]
mod incumbent_tests;
pub(crate) mod kept;
pub(crate) mod places;
pub(crate) mod protocol;
mod schema;

use admission::{Asker, NOBODY};
pub use calls::Here;
use calls::{Calling, Calls, Told};
use catalog::{Capability, Catalog, Offer, Scope};
use chase_sets_agent_documents_api::RESOURCE as METADATA;
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Call, Context, Failed, Hosted, Mount,
    Refusals, Relayed, Rule, Setting, Waits, coerce, nearest_address,
    origin::{self, TRUST_FORWARDED},
};
use chase_sets_discovery_api::agents::PICTURES;
use chase_sets_event_store::{Pool, Trace, room};
use chase_sets_identity_api::OPERATOR_UNKNOWN;
use chase_sets_projection_runner::js;
use corten::http::{HeaderMap, HeaderValue, Method, StatusCode, header::WWW_AUTHENTICATE};
pub use grants::{SETTINGS as GRANTED, rule as grants_rule};
pub use places::{Most, SETTINGS};
use protocol::{INVALID_PARAMS, Protocol};
use serde_json::{Map, Value, json};
use std::{path::Path, sync::Arc};

/// The mount. It is no bounded context and has no database of its own.
pub const NAME: &str = "agent-tools";

const TALK: &str = "/mcp";
const CALL: &str = "tools/call";
const READ: &str = "resources/read";

const SERVICES: &str = "/mcp/services";
const TOOLS: &str = "/mcp/tools";
const RESOURCES: &str = "/mcp/resources";

const UNREADABLE: i32 = -32700;
const INVALID_REQUEST: i32 = -32600;
const UNKNOWN_METHOD: i32 = -32601;
const BATCH: &str = "JSON-RPC batch requests are not supported.";
const INVALID: &str = "Invalid JSON-RPC request.";

/// What asks for a list is a few hundred bytes. Anything longer is a call, and goes to the TypeScript API
/// as it arrives, which sets it no limit.
pub const LONGEST: usize = 64 * 1024;

/// Where the image has the built widgets, from the directory both of the pod's servers start in.
pub(crate) const WIDGETS: &str = "deployables/agent-apps/build";

pub const fn optional(method: Method, path: &'static str) -> Rule {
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

/// What a browser asks before it sends a page's request. pages.rs has the answer, so none of the mount's
/// handlers sees it.
pub const fn asked_before(path: &'static str) -> Rule {
    let mut rule = optional(Method::OPTIONS, path);
    rule.access = Access::Open;
    rule
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            optional(Method::GET, SERVICES),
            optional(Method::GET, TOOLS),
            optional(Method::GET, RESOURCES),
            optional(Method::POST, TALK),
            asked_before(SERVICES),
            asked_before(TOOLS),
            asked_before(RESOURCES),
            asked_before(TALK),
        ],
        relayed: &[Relayed {
            method: Method::POST,
            path: TALK,
            asked: Some(Asked::Larger(room::Most::fixed(LONGEST))),
        }],
        projections: &[],
    },
    reads: &[],
    settings: &[
        may(SETTINGS[0]),
        may(SETTINGS[1]),
        may(SETTINGS[2]),
        may(SETTINGS[3]),
        may(GRANTED[0]),
        may(GRANTED[1]),
        may(GRANTED[2]),
        may(GRANTED[3]),
        may(GRANTED[4]),
        may(GRANTED[5]),
        may(GRANTED[6]),
        may(TRUST_FORWARDED),
        may(PICTURES[0]),
        may(PICTURES[1]),
    ],
    answers: |hosted| Arc::new(AgentTools::new(hosted, Path::new(WIDGETS))),
};

pub(crate) const fn may(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

struct AgentTools {
    identity: Pool,
    catalog: Catalog,
    /// None where every call is left to the TypeScript API.
    calls: Option<Calls>,
    trusts_forwarded: bool,
}

/// Where a request came from and to, read before its body.
struct Way {
    /// None where only the TypeScript API can say.
    origin: Option<String>,
    address: Option<String>,
    trace: Option<Trace>,
}

/// What there is under the name of a request.
enum Found<'a> {
    Here(Target<'a>),
    /// Nothing, in the words its caller is told.
    Nothing(String),
    /// Something only the TypeScript API answers.
    Elsewhere,
}

/// What a request names that is answered here.
struct Target<'a> {
    calls: &'a Calls,
    /// The origin the caller used.
    origin: &'a str,
    /// The tool, or the address of a resource.
    name: &'a str,
    offer: &'a Offer,
    /// What the address of a resource names. None for a tool.
    of: Option<Map<String, Value>>,
}

/// What one request may see. An operator's authority is looked up at most once for it.
#[derive(Clone, Copy)]
struct Sight<'a> {
    asker: Option<Asker<'a>>,
    /// Why they do not operate the platform.
    denied: Option<&'static str>,
}

impl Sight<'_> {
    fn sees(self, one: &Capability) -> bool {
        match self.asker {
            None => one.boundary.scope == Scope::Public && one.is_available(),
            Some(asker) if one.boundary.scope == Scope::Operator => asker
                .refused_as_operator(&one.boundary, self.denied)
                .is_none(),
            Some(asker) => asker.sees(&one.boundary),
        }
    }
}

impl AgentTools {
    fn new(hosted: &Hosted, widgets: &Path) -> Self {
        let calls = Calls::new(hosted);
        let has = calls.as_ref().map(|calls| |name: &str| calls.has(name));
        Self {
            identity: hosted.database(crate::config::IDENTITY),
            catalog: Catalog::new(
                widgets,
                has.as_ref().map(|has| has as &dyn Fn(&str) -> bool),
            ),
            calls,
            trusts_forwarded: origin::trusts_forwarded(|name| hosted.setting(name)),
        }
    }

    /// A list between the two texts given. None leaves the request to the TypeScript API.
    async fn list(
        &self,
        what: &str,
        asker: Option<Asker<'_>>,
        [before, after]: [&str; 2],
    ) -> Result<Answer, Failed> {
        // No tool depends on the widgets.
        if what != TOOLS && !self.catalog.knows_widgets {
            return Ok(Answer::relayed());
        }
        // Whatever cannot be read is a no.
        let denied = match asker {
            Some(asker) => asker.denied(&self.identity).await,
            None => Ok(None),
        };
        let denied = denied.unwrap_or(Some(OPERATOR_UNKNOWN));
        let sight = Sight { asker, denied };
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

    /// The tool or the resource a request names.
    fn target<'a>(&'a self, method: &str, params: &'a Value, way: &'a Way) -> Found<'a> {
        let (name, offer, of) = if method == CALL {
            let Some(name) = params["name"].as_str() else {
                return Found::Nothing("Tool name is required.".into());
            };
            if !self.catalog.has_tool(name) {
                return Found::Nothing(format!("Unknown MCP tool '{name}'."));
            }
            (name, self.catalog.tool(name), None)
        } else {
            let Some(uri) = params["uri"].as_str() else {
                return Found::Nothing("Resource URI is required.".into());
            };
            let Some((offer, named)) = self.catalog.resource(uri) else {
                return Found::Nothing(format!("Unknown MCP resource '{uri}'."));
            };
            // Only a host that sees where the widgets are built to can say which there are.
            let knows = |offer: &&Offer| offer.widget.is_none() || self.catalog.knows_widgets;
            (uri, offer.filter(knows), Some(named))
        };
        match (&self.calls, way.origin.as_deref(), offer) {
            (Some(calls), Some(origin), Some(offer)) => Found::Here(Target {
                calls,
                origin,
                name,
                offer,
                of,
            }),
            _ => Found::Elsewhere,
        }
    }

    async fn talk(
        &self,
        headers: &HeaderMap,
        sent: &[u8],
        asker: Option<Asker<'_>>,
        way: Way,
    ) -> Result<Answer, Failed> {
        let asked = match coerce::parse(sent) {
            Some(Value::Array(_)) => return Ok(to_nobody(INVALID_REQUEST, BATCH)),
            Some(asked @ Value::Object(_)) => asked,
            // JavaScript reads some that is no JSON here.
            None if !coerce::is_no_json(sent) => return Ok(Answer::relayed()),
            _ => return Ok(to_nobody(UNREADABLE, INVALID)),
        };
        let id = coerce::ordered(&asked["id"]);
        let failed = |code: i32, message: String| json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } });
        let (method, params) = (asked["method"].as_str(), &asked["params"]);
        let name = protocol::target(method, params);
        let protocol = match Protocol::of(headers, method, name, params) {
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
            Some("server/discover") => protocol::discovery(),
            Some("initialize") => match protocol.begin(params) {
                Ok(begun) => begun,
                Err(message) => return Ok(Answer::ok(failed(UNKNOWN_METHOD, message))),
            },
            Some(method @ (CALL | READ)) => {
                let Target {
                    calls,
                    origin,
                    name,
                    offer,
                    of,
                } = match self.target(method, params, &way) {
                    Found::Here(target) => target,
                    Found::Nothing(words) => {
                        return Ok(Answer::ok(failed(INVALID_PARAMS, words)));
                    }
                    Found::Elsewhere => return Ok(Answer::relayed()),
                };
                if asker.is_none() && offer.boundary.scope != Scope::Public {
                    let told = failed(-32001, NOBODY.into());
                    return challenged(Answer::ok(told), origin, &[]);
                }
                let calling = Calling {
                    asker,
                    origin,
                    address: way.address.as_deref(),
                    trace: way.trace.clone(),
                };
                let told = match of {
                    None => calls.call(offer, params, calling).await?,
                    Some(named) => calls.read(offer, name, named, calling).await?,
                };
                let Some(told) = told else {
                    return Ok(Answer::relayed());
                };
                let (name, told, lacks) = match told {
                    Told::Result(told) => ("result", told, vec![]),
                    Told::Error(told) => ("error", told, vec![]),
                    Told::Lacking(told, scopes) => ("error", told, scopes),
                };
                let id = js::stringify(&id);
                let told = format!(r#"{{"jsonrpc":"2.0","id":{id},"{name}":{told}}}"#);
                let told = Answer::written(told);
                return if lacks.is_empty() {
                    Ok(told)
                } else {
                    challenged(told, origin, &lacks)
                };
            }
            Some(method @ ("tools/list" | "resources/list")) => {
                let what = if method == "tools/list" {
                    TOOLS
                } else {
                    RESOURCES
                };
                let before = format!(r#"{{"jsonrpc":"2.0","id":{},"result":"#, js::stringify(&id));
                return self.list(what, asker, [&before, "}"]).await;
            }
            _ => {
                let named = match asked.get("method") {
                    Some(method) => coerce::string(method),
                    None => Some("undefined".into()),
                };
                // JavaScript ends here too, with a failure.
                let named = named.ok_or_else(|| Failed("a method cannot be named".into()))?;
                let words = format!("Unsupported MCP method '{named}'.");
                return Ok(Answer::ok(failed(UNKNOWN_METHOD, words)));
            }
        };
        Ok(Answer::ok(
            json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        ))
    }
}

/// `mcpProtectedResourceChallenge`: a 401 that says where a caller learns how to sign in, and what to
/// ask for.
fn challenged(mut told: Answer, origin: &str, scopes: &[&str]) -> Result<Answer, Failed> {
    let mut challenge = format!(r#"Bearer resource_metadata="{origin}{METADATA}""#);
    if !scopes.is_empty() {
        challenge += &format!(r#", scope="{}""#, scopes.join(" "));
    }
    let challenge =
        HeaderValue::try_from(challenge).map_err(|_| Failed("a challenge is no header".into()))?;
    told.status = StatusCode::UNAUTHORIZED;
    told.headers.push((WWW_AUTHENTICATE, challenge));
    Ok(told)
}

/// The refusal of what is no request.
fn to_nobody(code: i32, message: &str) -> Answer {
    let error = json!({ "code": code, "message": message });
    Answer::new(
        StatusCode::BAD_REQUEST,
        json!({ "jsonrpc": "2.0", "id": null, "error": error }),
    )
}

impl Answers for AgentTools {
    /// What is called is only known once the body is read.
    fn is_slow(&self, rule: &Rule) -> bool {
        rule.path == TALK && self.calls.as_ref().is_some_and(Calls::is_slow)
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
        Box::pin(async move {
            let asker = call.caller.as_ref().zip(acting.as_ref());
            let asker = asker.map(|(caller, acting)| Asker { caller, acting });
            if rule.path != TALK {
                return self.list(rule.path, asker, [""; 2]).await;
            }
            // What a call stores is only that there was one, once nobody else can be asked any more. So
            // whatever is left to the TypeScript API may go there.
            room::changes_only_databases();
            let way = Way {
                origin: origin::of(|name| call.header(name), self.trusts_forwarded),
                address: nearest_address(&call, self.trusts_forwarded),
                trace: call.trace.clone(),
            };
            match call.body.read().await {
                Ok(sent) => self.talk(&call.headers, &sent, asker, way).await,
                Err(refused) => Ok(refused),
            }
        })
    }
}
