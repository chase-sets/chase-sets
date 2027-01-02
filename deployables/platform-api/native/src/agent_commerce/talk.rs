//! What an agent that shops asks at `/ucp/mcp`: `createUcpMcpRoutes`. It finds the operations of `/ucp/v1`
//! there as tools, and widgets that show what they answer.

use super::{
    AgentCommerce, GET_ORDER, GET_PRODUCT, Introduction, LOOK_UP, OPERATIONS, Operation, Refused,
    SEARCH_CATALOG, is_profile, named,
    profiles::Unresolved,
    protocol,
    signed::{self, Sent},
    writes::{
        Asked, COMPLETE, CREATE, Came, TOO_MANY_WRITES, UPDATE, Unsigned, Via, is_an_end, lets_in,
        unkeyed,
    },
};
use crate::agent_tools::{
    calls::page,
    catalog::{CARDS, built},
    grants::TOO_OFTEN,
    kept::stable,
    places::{Door, Principal},
    protocol::INVALID_PARAMS,
};
use chase_sets_agent_documents_api::envelope::{Message, error};
use chase_sets_api_mounts::{
    Acting, Answer, Call, Failed, coerce, nearest_address, origin, text_of,
};
use chase_sets_checkout_api::agents::said_of;
use chase_sets_discovery_api::agents::{Addresses, PICTURES};
use chase_sets_event_store::room;
use chase_sets_projection_runner::js::{self, stringify};
use corten::http::StatusCode;
use serde_json::{Map, Value, json};
use std::path::Path;

/// `tools/list` and `resources/list` of the TypeScript API when every widget is built, and the files those
/// are in.
const WRITTEN: &str = include_str!("tools.json");

const INVALID_REQUEST: i32 = -32600;
const BATCH: &str = "JSON-RPC batch requests are not supported.";
const INVALID: &str = "Invalid JSON-RPC request.";
const UNKNOWN_METHOD: i32 = -32601;
const NOT_BUILT: i32 = -32002;
/// For an agent and a business that do not come together, and for an agent that names another platform than
/// its grant does.
const APART: i32 = -32001;
const OF_ANOTHER: i32 = -32000;

const SERVER: &str = "io.modelcontextprotocol/serverInfo";
const TEMPLATE: &str = "openai/outputTemplate";
/// How many items the summary of a search names.
const NAMED: usize = 3;

struct Tool {
    operation: &'static Operation,
    title: String,
    /// How somebody is told to sign in.
    challenge: String,
    /// The address of the widget that shows what it answers, where that is built.
    widget: Option<String>,
}

struct Widget {
    uri: String,
    description: String,
    html: Option<String>,
}

pub struct Talk {
    tools: Vec<Tool>,
    widgets: Vec<Widget>,
    /// The one member both lists have.
    listed_tools: String,
    listed_widgets: String,
    /// Whether this host sees where the widgets are built to. Otherwise only the TypeScript API can say which
    /// there are.
    knows_widgets: bool,
    pictures: [Option<String>; 2],
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn list(from: &mut Value) -> Vec<Value> {
    match from.take() {
        Value::Array(list) => list,
        _ => unreachable!("both lists are there"),
    }
}

/// `oauthChallenge`
fn challenge(schemes: &Value) -> String {
    let schemes = schemes.as_array().into_iter().flatten();
    let scopes = schemes
        .filter(|scheme| scheme["type"] == "oauth2")
        .filter_map(|scheme| scheme["scopes"].as_array());
    let mut asked = Vec::new();
    for scope in scopes.flatten().filter_map(Value::as_str) {
        if !asked.contains(&scope) {
            asked.push(scope);
        }
    }
    let realm = r#"Bearer realm="Chase Sets""#;
    if asked.is_empty() {
        realm.into()
    } else {
        format!(r#"{realm}, scope="{}""#, asked.join(" "))
    }
}

impl Talk {
    /// A widget is there when its file was built and says something, as when the TypeScript API starts.
    pub fn new(directory: &Path, setting: impl Fn(&str) -> Option<String>) -> Self {
        let mut written: Value = serde_json::from_str(WRITTEN).expect("the tools are JSON");
        let mut resources = list(&mut written["resources"]);
        let mut tools = list(&mut written["tools"]);
        let files = &written["widgets"];
        let widgets = resources.iter().map(|one| {
            let uri = text(&one["uri"]);
            let file = files[&uri].as_str();
            Widget {
                html: file.and_then(|file| built(directory, file)),
                description: text(&one["description"]),
                uri,
            }
        });
        let widgets: Vec<_> = widgets.collect();
        let is_built = |uri: &str| {
            let mut widgets = widgets.iter();
            widgets.any(|one| one.uri == uri && one.html.is_some())
        };
        resources.retain(|one| one["uri"].as_str().is_some_and(is_built));
        let known = tools.iter_mut().map(|one| {
            let widget = one["_meta"][TEMPLATE].as_str().map(str::to_owned);
            let widget = widget.filter(|uri| is_built(uri));
            if let (None, Some(meta)) = (&widget, one["_meta"].as_object_mut()) {
                meta.shift_remove("ui");
                meta.shift_remove(TEMPLATE);
            }
            let mut operations = OPERATIONS.iter();
            let operation = operations.find(|operation| one["name"] == operation.name);
            Tool {
                operation: operation.expect("every tool is an operation"),
                title: text(&one["title"]),
                challenge: challenge(&one["securitySchemes"]),
                widget,
            }
        });
        let known = known.collect();
        let listed = |name: &str, list| format!(r#""{name}":{}"#, stringify(&Value::Array(list)));
        Self {
            tools: known,
            listed_tools: listed("tools", tools),
            listed_widgets: listed("resources", resources),
            widgets,
            knows_widgets: directory.is_dir(),
            pictures: PICTURES.map(setting),
        }
    }

    /// `mcpWidgetResourceContent`, or the code of why there is none.
    fn widget(&self, uri: &str, own: &str) -> Result<Value, i32> {
        let mut widgets = self.widgets.iter();
        let widget = widgets.find(|one| one.uri == uri).ok_or(INVALID_PARAMS)?;
        let html = widget.html.as_deref().ok_or(NOT_BUILT)?;
        let addresses = (uri == CARDS).then(|| Addresses::new(own, &self.pictures));
        Ok(page(uri, html, &widget.description, addresses))
    }
}

/// How a request is answered.
struct Reply {
    id: Value,
    /// Whether it named its version itself. Then every result says who answers.
    is_modern: bool,
}

fn server() -> Value {
    json!({ "name": "chase-sets-ucp", "title": "Chase Sets UCP", "version": "0.1.0" })
}

impl Reply {
    fn result(&self, mut result: Value) -> Answer {
        if self.is_modern && result["_meta"].is_object() {
            result["_meta"][SERVER] = server();
        } else if self.is_modern {
            result["_meta"] = json!({ SERVER: server() });
        }
        Answer::ok(json!({ "jsonrpc": "2.0", "id": self.id, "result": result }))
    }

    /// A list, of which the one member is given as text.
    async fn listed(&self, member: &str) -> Result<Answer, Failed> {
        let id = stringify(&self.id);
        let meta = if self.is_modern {
            format!(r#","_meta":{}"#, stringify(&json!({ SERVER: server() })))
        } else {
            String::new()
        };
        room::makes(member.len()).await?;
        Ok(Answer::written(format!(
            r#"{{"jsonrpc":"2.0","id":{id},"result":{{{member}{meta}}}}}"#
        )))
    }

    fn error(&self, code: i32, message: impl Into<String>) -> Answer {
        self.error_with(code, message.into(), None)
    }

    fn error_with(&self, code: i32, message: String, data: Option<Value>) -> Answer {
        let mut error = json!({ "code": code, "message": message });
        if let Some(data) = data {
            error["data"] = data;
        }
        Answer::ok(json!({ "jsonrpc": "2.0", "id": self.id, "error": error }))
    }

    /// `toolResult`
    fn tool(&self, tool: &Tool, told: Value) -> Answer {
        let mut meta = Map::new();
        let messages = told["messages"].as_array();
        let mut messages = messages.into_iter().flatten();
        if messages.any(|message| message["code"] == "authentication_required") {
            meta.insert("mcp/www_authenticate".into(), json!(tool.challenge));
        }
        if let Some(uri) = &tool.widget {
            meta.insert("ui".into(), json!({ "resourceUri": uri }));
            meta.insert(TEMPLATE.into(), json!(uri));
            let kind = json!({ "result_kind": tool.operation.name });
            meta.insert("chase_sets".into(), kind);
        }
        let text = summary(&tool.title, &told);
        let content = json!([{ "type": "text", "text": text }]);
        let mut result = json!({ "structuredContent": told, "content": content });
        if !meta.is_empty() {
            result["_meta"] = meta.into();
        }
        self.result(result)
    }
}

fn refused(status: StatusCode, mut answer: Answer) -> Answer {
    answer.status = status;
    answer
}

/// `summarizeUcpMcpResult`
fn summary(title: &str, told: &Value) -> String {
    if told["ucp"]["status"] == "error" {
        let words = told["messages"][0]["content"].as_str();
        return words.map_or_else(|| format!("{title} returned an error."), str::to_owned);
    }
    if let Some(products) = told["products"].as_array().filter(|all| !all.is_empty()) {
        let names = products.iter().take(NAMED);
        let names = names.filter_map(|product| product["title"].as_str());
        let names: Vec<_> = names.filter(|name| !js::trim(name).is_empty()).collect();
        let count = match &told["pagination"]["total_count"] {
            Value::Null => products.len().to_string(),
            count => stringify(count),
        };
        let results = if count == "1" { "result" } else { "results" };
        let names = if names.is_empty() {
            String::new()
        } else {
            format!(": {}", names.join(", "))
        };
        return format!("Found {count} marketplace {results}{names}.");
    }
    let product = &told["product"];
    if product.is_object() {
        let title = product["title"].as_str();
        return format!("Found {}.", title.unwrap_or("the requested product"));
    }
    format!("{title} completed.")
}

/// What a call says of itself beside its arguments: `readUcpRequestMeta`.
#[derive(Debug, Eq, PartialEq)]
struct Meta {
    named: Result<Option<String>, Refused>,
    /// Empty where there is none.
    key: String,
    has_two_keys: bool,
}

impl Meta {
    /// Takes it out of the arguments. The two texts are the headers `UCP-Agent` and `Idempotency-Key`.
    fn of(arguments: &mut Map<String, Value>, header: Option<&str>, key: &str) -> Self {
        let raw = arguments.shift_remove("meta");
        let meta = raw.as_ref().and_then(Value::as_object);
        let agent = meta.and_then(|meta| meta.get("ucp-agent"));
        let agent = agent.map(|agent| agent["profile"].as_str().filter(|it| is_profile(it)));
        let wrong = Err(Unresolved::Address.into());
        let named = match (agent, named(header)) {
            _ if raw.is_some() && meta.is_none() => wrong,
            (_, Err(_)) | (Some(None), _) => wrong,
            (Some(Some(agent)), Ok(Some(header))) if agent != header => wrong,
            (Some(agent), _) => Ok(agent),
            (None, header) => header,
        };
        let named = named.map(|named| named.map(str::to_owned));
        let given = meta.and_then(|meta| meta.get("idempotency-key"));
        let given = js::trim(given.and_then(Value::as_str).unwrap_or_default());
        let key = js::trim(key);
        Self {
            named,
            has_two_keys: !given.is_empty() && !key.is_empty() && given != key,
            key: if given.is_empty() { key } else { given }.to_owned(),
        }
    }
}

impl AgentCommerce {
    pub(super) async fn talk(&self, call: Call, acting: Option<Acting>) -> Result<Answer, Failed> {
        // What is left to the TypeScript API goes there before anything of its caller's is stored.
        room::changes_only_databases();
        let own = origin::of(|name| call.header(name), self.trusts_forwarded);
        // By the first, calls of tools are counted, and by the other, new profiles.
        let client = nearest_address(&call, self.trusts_forwarded);
        let nearest = call.address();
        let Call {
            caller,
            params: way,
            query,
            headers,
            body,
            trace,
            ..
        } = call;
        let sent = match body.read().await {
            Ok(sent) => sent,
            Err(refused) => return Ok(refused),
        };
        let own = own.filter(|_| self.places.is_some() && self.talk.knows_widgets);
        let asked = coerce::parse(&sent);
        let asked = asked.or_else(|| coerce::is_no_json(&sent).then_some(Value::Null));
        // JavaScript reads some that is no JSON here.
        let Some((own, asked)) = own.zip(asked) else {
            return Ok(Answer::relayed());
        };
        if asked.is_array() || asked["jsonrpc"] != "2.0" {
            let to_nobody = Reply {
                id: Value::Null,
                is_modern: false,
            };
            let words = if asked.is_array() { BATCH } else { INVALID };
            let answer = to_nobody.error(INVALID_REQUEST, words);
            return Ok(refused(StatusCode::BAD_REQUEST, answer));
        }
        let (method, params) = (asked["method"].as_str(), &asked["params"]);
        let reply = Reply {
            id: coerce::ordered(&asked["id"]),
            is_modern: protocol::is_modern(method, params),
        };
        if let Err(protocol::Refused(code, words, data)) = protocol::check(&headers, method, params)
        {
            let answer = reply.error_with(code, words, data);
            return Ok(refused(StatusCode::BAD_REQUEST, answer));
        }
        let can = json!({ "tools": {}, "resources": {} });
        let tool = match method {
            Some("server/discover") if reply.is_modern => {
                let supported = protocol::SUPPORTED;
                let told = json!({ "supportedVersions": supported, "capabilities": can });
                return Ok(reply.result(told));
            }
            Some("initialize") => {
                return Ok(reply.result(json!({
                    "protocolVersion": protocol::begun(params),
                    "serverInfo": server(),
                    "capabilities": can,
                })));
            }
            Some("tools/list") => return reply.listed(&self.talk.listed_tools).await,
            Some("resources/list") => return reply.listed(&self.talk.listed_widgets).await,
            Some("resources/read") => {
                let uri = params["uri"].as_str().unwrap_or_default();
                let told = match self.talk.widget(uri, &own) {
                    Ok(told) => told,
                    Err(code) => {
                        let words = format!("Unknown UCP MCP resource '{uri}'.");
                        return Ok(reply.error(code, words));
                    }
                };
                // On its way out it is there twice for a moment.
                let length = told["text"].as_str().map_or(0, str::len);
                room::makes(2 * length).await?;
                return Ok(reply.result(json!({ "contents": [told] })));
            }
            Some("tools/call") => {
                let name = params["name"].as_str().unwrap_or_default();
                let mut tools = self.talk.tools.iter();
                match tools.find(|tool| tool.operation.name == name) {
                    Some(tool) => tool,
                    None => {
                        let words = format!("Unknown UCP MCP tool '{name}'.");
                        return Ok(reply.error(INVALID_PARAMS, words));
                    }
                }
            }
            _ => {
                let named = match &asked["method"] {
                    Value::Null => Some(String::new()),
                    method => coerce::string(method),
                };
                // JavaScript ends here too, with a failure.
                let named = named.ok_or_else(|| Failed("a method cannot be named".into()))?;
                let words = format!("Unsupported UCP MCP method '{named}'.");
                let answer = reply.error(UNKNOWN_METHOD, words);
                return Ok(if reply.is_modern {
                    refused(StatusCode::NOT_FOUND, answer)
                } else {
                    answer
                });
            }
        };

        let (operation, name) = (tool.operation, tool.operation.name);
        let header = |name: &str| text_of(&headers, name);
        let arguments = params["arguments"].as_object();
        let mut arguments = arguments.cloned().unwrap_or_default();
        let meta = Meta::of(
            &mut arguments,
            header("ucp-agent").as_deref(),
            &header("idempotency-key").unwrap_or_default(),
        );
        let named = meta.named.as_ref().map_err(|refused| *refused);
        let by = Introduction {
            via: Via::Mcp,
            operation,
            named: named.map(Option::as_deref),
            has_two_keys: meta.has_two_keys,
        };
        let (caller, acting) = (caller.as_ref(), acting.as_ref());
        let profile = match self.introduced(&by, &nearest, acting).await? {
            Ok(profile) => profile,
            Err(refused) => return Ok(reply.apart(tool, refused)),
        };
        let platform = by.platform(profile.as_deref());
        let given = |name: &str| arguments.get(name).and_then(Value::as_str).map(js::trim);
        let given = |name: &str| given(name).filter(|id| !id.is_empty());
        let second = given("order_id").filter(|_| name == GET_ORDER);
        let asked = Asked {
            operation,
            id: given("id").or(second).unwrap_or_default(),
            body: match name {
                SEARCH_CATALOG | LOOK_UP | GET_PRODUCT => {
                    let only = arguments.get("catalog").filter(|_| arguments.len() == 1);
                    only.filter(|catalog| catalog.is_object()).cloned()
                }
                CREATE | UPDATE => Some(said_of(&arguments)),
                _ => Some(Value::Null),
            },
            key: &meta.key,
            is_signed: false,
            caller,
            trace,
            own: &own,
            place: Some(Principal {
                door: Door::Shop,
                account: caller.map(|caller| caller.account_id.as_str()),
                actor: caller.map(|caller| caller.user_id.as_str()),
                grant: acting.and_then(|acting| acting.grant_id.as_deref()),
                platform: platform.address,
                address: client.as_deref(),
            }),
        };
        let sent_as = Sent {
            method: "POST",
            path: way.path(),
            query: query.raw(),
            header: &header,
        };
        let asked = Asked {
            is_signed: signed::is_tried(&sent_as),
            ..asked
        };
        let not_done = |code, words: &str| {
            let told = error(Message::error(code, words));
            Ok(reply.tool(tool, told))
        };
        if !is_an_end(name) {
            if [CREATE, UPDATE].contains(&name) && self.is_too_often(name, caller, acting) {
                return not_done(TOO_MANY_WRITES, TOO_OFTEN);
            }
            let told = self.at_once(asked, &platform).await?;
            return Ok(reply.tool(tool, told));
        }

        let unsigned = |words| Ok(reply.error(INVALID_PARAMS, words));
        if let Some(words) = signed::lacks(&sent_as) {
            return match lets_in(name, asked.is_signed, caller, acting) {
                Some(Ok(())) => {
                    let told = self.at_once(asked, &platform).await?;
                    Ok(reply.tool(tool, told))
                }
                Some(Err(code)) => not_done(code, code),
                None => unsigned(self.rejected(name, words, &platform)),
            };
        }
        match self.signed(name, &sent_as, &sent, &platform) {
            Ok(_) => {}
            Err(Unsigned::For(words)) => return unsigned(words),
            Err(Unsigned::Elsewhere) => return Ok(Answer::relayed()),
        }
        if asked.key.is_empty() {
            return unsigned(unkeyed(name));
        }
        if self.is_too_often(name, caller, acting) {
            return not_done(TOO_MANY_WRITES, TOO_OFTEN);
        }
        if name == COMPLETE
            && let Some(over) = self.checkouts.is_over(asked.id, caller).await
        {
            return Ok(reply.tool(tool, over));
        }
        // `mcpToolRequestHash`
        let whole = json!({ "method": "tools/call", "name": name, "arguments": arguments });
        let hash = signed::hash(stable(&whole).as_bytes());
        match self.once(asked, hash, &platform).await? {
            Came::Told(told) => Ok(reply.tool(tool, told)),
            Came::Not(_, code, words) => not_done(code, words),
        }
    }
}

impl Reply {
    /// Why an agent's platform and this business do not come together.
    fn apart(&self, tool: &Tool, refused: Refused) -> Answer {
        if refused.code == "capabilities_incompatible" {
            return self.tool(tool, refused.told());
        }
        let code = if refused.code == "profile_mismatch" {
            OF_ANOTHER
        } else {
            APART
        };
        let data = json!({ "code": refused.code });
        let answer = self.error_with(code, refused.code.into(), Some(data));
        let status = if refused.wait.is_some() {
            refused.status
        } else {
            StatusCode::OK
        };
        refused.waits(self::refused(status, answer))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_commerce::writes::CANCEL;

    fn talk(directory: &Path) -> Talk {
        Talk::new(directory, |_| None)
    }

    #[test]
    fn every_operation_is_a_tool() {
        let written: Value = serde_json::from_str(WRITTEN).unwrap();
        let tools = written["tools"].as_array().unwrap();
        assert_eq!(tools.len(), OPERATIONS.len());
        for operation in &OPERATIONS {
            let mut tools = tools.iter();
            let tool = tools.find(|tool| tool["name"] == operation.name).unwrap();
            let told = &tool["annotations"];
            assert_eq!(told["capability"], operation.capability);
            assert_eq!(told["idempotencyKeyRequired"], is_an_end(operation.name));
        }
        assert!([COMPLETE, CANCEL].into_iter().all(is_an_end));
    }

    #[test]
    fn a_widget_that_was_not_built_is_named_nowhere() {
        let directory = std::env::temp_dir().join(format!("shop-widgets-{}", std::process::id()));
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(directory.join("cart-review.html"), "<p>").unwrap();
        std::fs::write(directory.join("product-cards.html"), " \n").unwrap();
        let talk = talk(&directory);
        std::fs::remove_dir_all(&directory).unwrap();
        assert!(talk.knows_widgets);
        let review = "ui://chase-sets/cart-review/v2.html";
        for tool in &talk.tools {
            let shows = tool.widget.as_deref();
            let is_review = tool.operation.capability == "dev.ucp.shopping.checkout"
                && tool.operation.name != COMPLETE;
            assert_eq!(
                shows,
                is_review.then_some(review),
                "{}",
                tool.operation.name
            );
        }
        assert!(talk.listed_tools.contains(review));
        assert!(talk.listed_widgets.contains(review));
        for listed in [&talk.listed_tools, &talk.listed_widgets] {
            assert!(!listed.contains(CARDS) && !listed.contains("checkout-handoff"));
        }
        assert_eq!(talk.widget(CARDS, "https://shop.example"), Err(NOT_BUILT));
        assert_eq!(
            talk.widget("ui://other", "https://shop.example"),
            Err(INVALID_PARAMS)
        );
        let told = talk.widget(review, "https://shop.example").unwrap();
        assert_eq!(
            (&told["uri"], &told["text"]),
            (&json!(review), &json!("<p>"))
        );
    }

    #[test]
    fn an_answer_is_summed_up() {
        let told = |products: Value, count: Value| json!({ "ucp": { "status": "success" }, "products": products, "pagination": { "total_count": count } });
        let named = |title: &str| json!({ "title": title });
        for (answer, expected) in [
            (error(Message::error("a", "Not today.")), "Not today."),
            (
                json!({ "ucp": { "status": "error" } }),
                "Get It returned an error.",
            ),
            (told(json!([]), json!(0)), "Get It completed."),
            (
                told(
                    json!([named("A"), named(" "), named("B"), named("C")]),
                    json!(12),
                ),
                "Found 12 marketplace results: A, B.",
            ),
            (told(json!([{}]), json!(1)), "Found 1 marketplace result."),
            (
                told(json!([{}, 1]), Value::Null),
                "Found 2 marketplace results.",
            ),
            (json!({ "product": named("A") }), "Found A."),
            (json!({ "product": {} }), "Found the requested product."),
        ] {
            assert_eq!(summary("Get It", &answer), expected);
        }
    }

    #[test]
    fn a_call_names_its_platform_and_its_key_in_either_place() {
        let [ours, other] = ["https://a.example/p", "https://b.example/p"];
        let header = |address: &str| format!("profile=\"{address}\"");
        let of = |meta: Option<Value>, by: Option<&str>, key: &str| {
            let mut arguments = Map::new();
            arguments.insert("id".into(), json!("chk_1"));
            arguments.extend(meta.map(|meta| ("meta".into(), meta)));
            let by = by.map(header);
            let meta = Meta::of(&mut arguments, by.as_deref(), key);
            assert_eq!(arguments.len(), 1);
            (
                meta.named.map_err(|refused| refused.code),
                meta.key,
                meta.has_two_keys,
            )
        };
        let agent = |address: &str| Some(json!({ "ucp-agent": { "profile": address } }));
        let ok = |address: Option<&str>| Ok(address.map(str::to_owned));
        assert_eq!(of(None, None, ""), (ok(None), String::new(), false));
        assert_eq!(
            of(Some(json!({})), None, " k "),
            (ok(None), "k".into(), false)
        );
        assert_eq!(of(None, Some(ours), "").0, ok(Some(ours)));
        assert_eq!(of(agent(ours), None, "").0, ok(Some(ours)));
        assert_eq!(of(agent(ours), Some(ours), "").0, ok(Some(ours)));
        for (meta, by) in [
            (Some(Value::Null), None),
            (Some(json!([])), Some(ours)),
            (agent("http://a.example"), None),
            (agent("http://a.example"), Some(ours)),
            (Some(json!({ "ucp-agent": ours })), None),
            (agent(ours), Some(other)),
            (agent(ours), Some("http://a.example")),
            (None, Some("http://a.example")),
        ] {
            assert_eq!(of(meta, by, "").0, Err("invalid_profile_url"));
        }
        let key = |key: Value, by: &str| {
            let (_, key, has_two) = of(Some(json!({ "idempotency-key": key })), None, by);
            (key, has_two)
        };
        assert_eq!(key(json!(" a "), ""), ("a".into(), false));
        assert_eq!(key(json!("a"), " a"), ("a".into(), false));
        assert_eq!(key(json!("a"), "b"), ("a".into(), true));
        assert_eq!(key(json!(1), "b"), ("b".into(), false));
    }
}
