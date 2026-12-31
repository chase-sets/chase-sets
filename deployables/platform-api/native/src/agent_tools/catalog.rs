//! The tools and resources of the TypeScript API's own catalog, and how each list tells of them. They are
//! kept as the text of the answers: as values they would take many times the memory, for each caller anew.

use chase_sets_projection_runner::js::stringify;
use serde_json::{Map, Value, json};
use std::path::Path;

/// `mcpServiceCatalog` with the widgets' files, which `native-agent-tools.test.ts` writes.
const WRITTEN: &str = include_str!("services.json");

/// `UCP_MCP_APP_RESOURCE_MIME_TYPE`
const WIDGET: &str = "text/html;profile=mcp-app";
/// `DEFAULT_MCP_CAPABILITY_AVAILABILITY`
const UNLESS_SAID: &str = "planned";
const AVAILABLE: &str = "available";

pub struct Catalog {
    services: Vec<Service>,
    /// Whether this process sees where the widgets are built to. Without that it cannot say which
    /// resources there are.
    pub knows_widgets: bool,
}

struct Service {
    /// What is told of it but for its tools and resources, without the brace at its end.
    told: String,
    /// Whether it names its tools before its resources.
    begins_with_tools: bool,
    tools: Vec<Capability>,
    resources: Vec<Capability>,
}

/// A tool or a resource, and what decides who sees it.
pub struct Capability {
    /// As its service tells of it.
    told: String,
    /// As a list of its own kind does, which has only what is available.
    listed: Option<String>,
    pub is_public: bool,
    pub is_operators: bool,
    pub is_read: bool,
    pub permissions: Vec<String>,
    pub scopes: Vec<String>,
}

fn texts(listed: &Value) -> Vec<String> {
    let listed = listed.as_array().into_iter().flatten();
    listed
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

impl Capability {
    fn new(one: &Value, is_read: bool, listed: impl FnOnce(&Value) -> Value) -> Self {
        let boundary = &one["permissionBoundary"];
        let is_available = one["availability"] == AVAILABLE;
        Self {
            told: stringify(one),
            listed: is_available.then(|| stringify(&listed(one))),
            is_public: boundary["scope"] == "public",
            is_operators: boundary["scope"] == "operator",
            is_read,
            permissions: texts(&boundary["requiredPermissions"]),
            scopes: texts(&boundary["requiredScopes"]),
        }
    }

    pub fn is_available(&self) -> bool {
        self.listed.is_some()
    }
}

fn is_read(tool: &Value) -> bool {
    tool["risk"] == "read"
}

fn availability(one: &Value) -> &str {
    one["availability"].as_str().unwrap_or(UNLESS_SAID)
}

fn required_scopes(one: &Value) -> Vec<String> {
    texts(&one["permissionBoundary"]["requiredScopes"])
}

/// `toToolListItem`
fn as_tool(tool: &Value) -> Value {
    let (boundary, guard) = (&tool["permissionBoundary"], &tool["guardrails"]);
    let confirmation = &guard["confirmation"];
    let mut told = Map::new();
    for name in [
        "name",
        "title",
        "description",
        "inputSchema",
        "outputSchema",
    ] {
        if let Some(value) = tool.get(name) {
            told.insert(name.into(), value.clone());
        }
    }
    let mut notes = Map::new();
    let mut note = |name: &str, value: Value| _ = notes.insert(name.into(), value);
    note("readOnlyHint", is_read(tool).into());
    note("destructiveHint", (tool["risk"] == "destructive").into());
    if !is_read(tool) && guard["idempotencyKey"] == "required" {
        note("idempotentHint", true.into());
    }
    note("serviceId", tool["serviceId"].clone());
    note("availability", availability(tool).into());
    note("risk", tool["risk"].clone());
    note(
        "requiredPermissions",
        boundary["requiredPermissions"].clone(),
    );
    note("requiredScopes", required_scopes(tool).into());
    note("accountScoped", boundary["accountScoped"].clone());
    note("confirmationRequired", confirmation["required"].clone());
    note(
        "confirmationMatchInputField",
        confirmation["matchInputField"].clone(),
    );
    note(
        "confirmationMatchInputValue",
        confirmation["matchInputValue"].clone(),
    );
    note("confirmationExpectedValue", expected(tool, confirmation));
    note("idempotencyKey", guard["idempotencyKey"].clone());
    note("dryRunSupported", guard["dryRunSupported"].clone());
    note("auditEventName", tool["audit"]["eventName"].clone());
    note("expectedUsage", tool["expectedUsage"].clone());
    told.insert("annotations".into(), notes.into());
    told.into()
}

/// `toResourceListItem`
fn as_resource(resource: &Value, is_widget: bool) -> Value {
    let boundary = &resource["permissionBoundary"];
    let mut told = Map::new();
    let mut tell = |name: &str, value: Value| _ = told.insert(name.into(), value);
    tell("uriTemplate", resource["uriTemplate"].clone());
    if is_widget {
        tell("uri", resource["uriTemplate"].clone());
        tell("mimeType", WIDGET.into());
    }
    tell("name", resource["title"].clone());
    tell("title", resource["title"].clone());
    tell("description", resource["description"].clone());
    let notes = json!({
        "serviceId": resource["serviceId"],
        "availability": availability(resource),
        "requiredPermissions": boundary["requiredPermissions"],
        "requiredScopes": required_scopes(resource),
        "accountScoped": boundary["accountScoped"],
        "expectedUsage": resource["expectedUsage"],
    });
    tell("annotations", notes);
    told.into()
}

/// `getMcpToolConfirmationExpectedValue`: the tool's title as a sentence.
fn expected(tool: &Value, confirmation: &Value) -> Value {
    let is_asked = confirmation["required"] == true
        && confirmation["matchInputField"]
            .as_str()
            .is_some_and(|it| !it.is_empty());
    let title = tool["title"]
        .as_str()
        .filter(|_| is_asked)
        .unwrap_or_default();
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    match title.as_str() {
        "" => Value::Null,
        ended if ended.ends_with('.') => title.into(),
        _ => format!("{title}.").into(),
    }
}

/// Adds the members of a JSON list, with a comma between two of them.
fn add<'a>(told: &mut Vec<&'a str>, members: impl Iterator<Item = &'a str>) {
    for (index, member) in members.enumerate() {
        if index > 0 {
            told.push(",");
        }
        told.push(member);
    }
}

/// Every list is told as the texts that make it, joined.
impl Catalog {
    /// A widget is there when its file was built and says something, as when the TypeScript API starts.
    pub fn new(widgets: &Path) -> Self {
        let mut written: Value = serde_json::from_str(WRITTEN).expect("the catalog is JSON");
        let files = written["widgets"].take();
        let is_built = |file: &Value| {
            let file = file.as_str().map(|file| widgets.join(file));
            file.and_then(|file| std::fs::read_to_string(file).ok())
                .is_some_and(|html| !html.trim().is_empty())
        };
        let taken = |from: Option<Value>| match from {
            Some(Value::Array(taken)) => taken,
            _ => unreachable!("every service has both lists"),
        };
        let service = |mut service: Value| {
            let names = service.as_object().into_iter().flat_map(Map::keys);
            let begins_with_tools = names
                .skip_while(|it| *it != "tools")
                .any(|it| it == "resources");
            let mut list =
                |name: &str| taken(service.as_object_mut().and_then(|it| it.remove(name)));
            let tools = list("tools");
            let tools = tools
                .iter()
                .map(|one| Capability::new(one, is_read(one), as_tool));
            let resources = list("resources").into_iter().map(|mut one| {
                let file = one["uriTemplate"].as_str().and_then(|uri| files.get(uri));
                let is_widget = file.is_some();
                if file.is_some_and(is_built) {
                    one["availability"] = AVAILABLE.into();
                }
                Capability::new(&one, true, |one| as_resource(one, is_widget))
            });
            let (tools, resources) = (tools.collect(), resources.collect());
            let mut told = stringify(&service);
            assert_eq!(told.pop(), Some('}'), "a service is an object");
            Service {
                told,
                begins_with_tools,
                tools,
                resources,
            }
        };
        let services = taken(Some(written["services"].take())).into_iter();
        Self {
            services: services.map(service).collect(),
            knows_widgets: widgets.is_dir(),
        }
    }

    /// The services that have anything for the caller, with only that.
    pub fn services(&self, sees: impl Fn(&Capability) -> bool) -> Vec<&str> {
        fn seen(all: &[Capability], sees: impl Fn(&Capability) -> bool) -> Vec<&str> {
            let seen = all.iter().filter(|one| sees(one));
            seen.map(|one| one.told.as_str()).collect()
        }
        let mut told = vec![r#"{"services":["#];
        for one in &self.services {
            let (tools, resources) = (seen(&one.tools, &sees), seen(&one.resources, &sees));
            if tools.is_empty() && resources.is_empty() {
                continue;
            }
            if told.len() > 1 {
                told.push(",");
            }
            told.push(&one.told);
            let mut lists = [(r#","resources":["#, resources), (r#","tools":["#, tools)];
            if one.begins_with_tools {
                lists.reverse();
            }
            for (begun, members) in lists {
                told.push(begun);
                add(&mut told, members.into_iter());
                told.push("]");
            }
            told.push("}");
        }
        told.push("]}");
        told
    }

    pub fn tools(&self, sees: impl Fn(&Capability) -> bool) -> Vec<&str> {
        let all = self.services.iter().flat_map(|one| &one.tools);
        listed(r#"{"tools":["#, all.filter(|one| sees(one)))
    }

    pub fn resources(&self, sees: impl Fn(&Capability) -> bool) -> Vec<&str> {
        let all = self.services.iter().flat_map(|one| &one.resources);
        listed(r#"{"resources":["#, all.filter(|one| sees(one)))
    }
}

fn listed<'a>(begun: &'a str, seen: impl Iterator<Item = &'a Capability>) -> Vec<&'a str> {
    let mut told = vec![begun];
    add(&mut told, seen.filter_map(|one| one.listed.as_deref()));
    told.push("]}");
    told
}
