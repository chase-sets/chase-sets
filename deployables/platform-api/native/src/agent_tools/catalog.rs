//! The tools and resources of the TypeScript API's own catalog, and how each list tells of them. They are
//! kept as the text of the answers: as values they would take many times the memory, for each caller anew.

use super::{confirmation::Confirmation, places::Kind};
use chase_sets_api_mounts::coerce;
use chase_sets_projection_runner::js::stringify;
use serde_json::{Map, Value, json};
use std::path::Path;

/// `mcpServiceCatalog` with the widgets' files, which `native-agent-tools.test.ts` writes.
const WRITTEN: &str = include_str!("services.json");

/// `UCP_MCP_APP_RESOURCE_MIME_TYPE`
pub const WIDGET: &str = "text/html;profile=mcp-app";
/// `UCP_MCP_PRODUCT_CARDS_RESOURCE_URI`
pub const CARDS: &str = "ui://chase-sets/product-cards/v2.html";
/// `DEFAULT_MCP_CAPABILITY_AVAILABILITY`
const UNLESS_SAID: &str = "planned";
const AVAILABLE: &str = "available";

pub struct Catalog {
    services: Vec<Service>,
    /// Whether this process sees where the widgets are built to. Without that it cannot say which
    /// resources there are.
    pub knows_widgets: bool,
    /// Every resource's address in the order they are looked through, with its place in `offers`.
    addresses: Vec<(String, Option<usize>)>,
    offers: Vec<Offer>,
}

/// A tool or a resource that is answered here, as far as its answer depends on the catalog.
pub struct Offer {
    /// The name of a tool, or the template of a resource's address.
    pub name: String,
    pub boundary: Boundary,
    /// Null for a resource.
    pub schema: Value,
    pub kind: Kind,
    /// Who sees to it that a change is made once under the key it is asked for with. None for a read, which
    /// has no key.
    pub keeper: Option<Keeper>,
    pub confirmation: Option<Confirmation>,
    /// The names it is kept under.
    pub event: String,
    pub target: String,
    pub widget: Option<Widget>,
}

/// `idempotencyAuthority`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Keeper {
    /// The context that makes the change.
    Owner,
    /// The host, for all contexts: [`super::kept`].
    Platform,
}

/// A page that shows a tool's answer in a chat.
pub struct Widget {
    pub title: String,
    pub description: String,
    /// None where it was not built.
    pub html: Option<String>,
    /// Whether it links to items and shows their pictures.
    pub is_cards: bool,
}

/// A widget as it was built. None where it was not, or says nothing.
pub fn built(widgets: &Path, file: &str) -> Option<String> {
    let html = std::fs::read_to_string(widgets.join(file)).ok()?;
    (!html.trim().is_empty()).then_some(html)
}

/// `matchResourceUri`: what an address names in the places a template has for it. None for another address.
fn named(template: &str, uri: &str) -> Option<Map<String, Value>> {
    let (mut wanted, mut given) = (template.split('/'), uri.split('/'));
    let mut named = Map::new();
    loop {
        match (wanted.next(), given.next()) {
            (None, None) => return Some(named),
            (Some(wanted), Some(given)) => {
                let name = wanted.strip_prefix('{').and_then(|it| it.strip_suffix('}'));
                match name.filter(|name| !name.is_empty()) {
                    Some(name) => {
                        let text = coerce::decode_uri_component(given)?;
                        named.insert(name.into(), text.into());
                    }
                    None if wanted == given => {}
                    None => return None,
                }
            }
            _ => return None,
        }
    }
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
    /// A tool's name. Empty for a resource.
    name: String,
    /// As its service tells of it.
    told: String,
    /// As a list of its own kind does, which has only what is available.
    listed: Option<String>,
    pub boundary: Boundary,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Scope {
    Public,
    Account,
    Operator,
}

/// Whom a tool or a resource is for: its `permissionBoundary`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Boundary {
    pub scope: Scope,
    pub is_read: bool,
    /// Whether the account it names has to be the caller's.
    pub is_of_an_account: bool,
    pub permissions: Vec<String>,
    pub scopes: Vec<String>,
}

impl Boundary {
    fn of(one: &Value, is_read: bool) -> Self {
        let boundary = &one["permissionBoundary"];
        Self {
            scope: match boundary["scope"].as_str() {
                Some("public") => Scope::Public,
                Some("operator") => Scope::Operator,
                _ => Scope::Account,
            },
            is_read,
            is_of_an_account: boundary["accountScoped"] == true,
            permissions: texts(&boundary["requiredPermissions"]),
            scopes: texts(&boundary["requiredScopes"]),
        }
    }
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
        let is_available = one["availability"] == AVAILABLE;
        Self {
            name: text(&one["name"]),
            told: stringify(one),
            listed: is_available.then(|| stringify(&listed(one))),
            boundary: Boundary::of(one, is_read),
        }
    }

    pub fn is_available(&self) -> bool {
        self.listed.is_some()
    }
}

fn text(of: &Value) -> String {
    of.as_str().unwrap_or_default().to_owned()
}

impl Offer {
    /// None for a tool whose rules are not all in [`super::calls::Calls`]: one that asks a provider, or that
    /// changes something without a key.
    fn of_tool(tool: &Value, is_provider: bool) -> Option<Self> {
        // `mcpToolLimitKind`
        let kind = match (is_provider, is_read(tool)) {
            (true, _) => Kind::Provider,
            (false, true) => Kind::Read,
            (false, false) => Kind::Write,
        };
        let guard = &tool["guardrails"];
        let is_asked = guard["idempotencyKey"] == "required";
        let is_owners = guard["idempotencyAuthority"] == "owner";
        let is_known = match kind {
            Kind::Read => !is_asked && !is_owners && guard["confirmation"]["required"] == false,
            Kind::Write => is_asked,
            Kind::Provider => false,
        };
        let is_let_in = is_known && tool["availability"] == AVAILABLE;
        is_let_in.then(|| Self {
            name: text(&tool["name"]),
            boundary: Boundary::of(tool, kind == Kind::Read),
            schema: tool["inputSchema"].clone(),
            kind,
            keeper: is_asked.then_some(if is_owners {
                Keeper::Owner
            } else {
                Keeper::Platform
            }),
            confirmation: Confirmation::of(tool),
            event: text(&tool["audit"]["eventName"]),
            target: text(&tool["audit"]["targetType"]),
            widget: None,
        })
    }

    fn of_resource(resource: &Value, widget: Option<Widget>) -> Self {
        Self {
            name: text(&resource["uriTemplate"]),
            boundary: Boundary::of(resource, true),
            schema: Value::Null,
            kind: Kind::Read,
            keeper: None,
            confirmation: None,
            event: format!("mcp.{}.resources.read", text(&resource["serviceId"])),
            target: text(&resource["title"]),
            widget,
        }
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
pub fn expected(tool: &Value, confirmation: &Value) -> Value {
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
    /// `answers` says which tools and resources this host has something to run for, and None that it can
    /// answer no call at all.
    pub fn new(widgets: &Path, answers: Option<&dyn Fn(&str) -> bool>) -> Self {
        let mut written: Value = serde_json::from_str(WRITTEN).expect("the catalog is JSON");
        let files = written["widgets"].take();
        let html = |file: &Value| built(widgets, file.as_str()?);
        let (mut addresses, mut offers) = (Vec::new(), Vec::new());
        let taken = |from: Option<Value>| match from {
            Some(Value::Array(taken)) => taken,
            _ => unreachable!("every service has both lists"),
        };
        let service = |mut service: Value| {
            let is_provider = service["kind"] == "external-provider";
            let names = service.as_object().into_iter().flat_map(Map::keys);
            let begins_with_tools = names
                .skip_while(|it| *it != "tools")
                .any(|it| it == "resources");
            let mut list =
                |name: &str| taken(service.as_object_mut().and_then(|it| it.remove(name)));
            let tools = list("tools");
            let tools: Vec<_> = tools
                .iter()
                .map(|one| {
                    let is_answered = |name: &str| answers.is_some_and(|answers| answers(name));
                    offers.extend(
                        Offer::of_tool(one, is_provider).filter(|it| is_answered(&it.name)),
                    );
                    Capability::new(one, is_read(one), as_tool)
                })
                .collect();
            let resources = list("resources").into_iter().map(|mut one| {
                let uri = one["uriTemplate"].as_str().unwrap_or_default().to_owned();
                let file = files.get(&uri);
                let html = file.and_then(html);
                if html.is_some() {
                    one["availability"] = AVAILABLE.into();
                }
                let widget = file.map(|_| Widget {
                    title: text(&one["title"]),
                    description: text(&one["description"]),
                    html,
                    is_cards: uri == CARDS,
                });
                let is_widget = widget.is_some();
                let is_answered = answers.is_some_and(|answers| is_widget || answers(&uri));
                let offer = is_answered.then(|| Offer::of_resource(&one, widget));
                addresses.push((uri, offer.as_ref().map(|_| offers.len())));
                offers.extend(offer);
                Capability::new(&one, true, |one| as_resource(one, is_widget))
            });
            let resources = resources.collect();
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
        let services = services.map(service).collect();
        Self {
            services,
            knows_widgets: widgets.is_dir(),
            addresses,
            offers,
        }
    }

    /// A tool that is answered here.
    pub fn tool(&self, name: &str) -> Option<&Offer> {
        self.offers.iter().find(|one| one.name == name)
    }

    #[cfg(test)]
    pub fn offers(&self) -> impl Iterator<Item = &Offer> {
        self.offers.iter()
    }

    /// Whether there is a tool of this name, answered here or not.
    pub fn has_tool(&self, name: &str) -> bool {
        let mut tools = self.services.iter().flat_map(|one| &one.tools);
        tools.any(|tool| tool.name == name)
    }

    /// What the address of a resource names, and the resource where it is answered here. None for an address that
    /// no resource has.
    pub fn resource(&self, uri: &str) -> Option<(Option<&Offer>, Map<String, Value>)> {
        let mut found = self.addresses.iter();
        let (named, at) =
            found.find_map(|(template, at)| named(template, uri).map(|named| (named, at)))?;
        Some((at.map(|at| &self.offers[at]), named))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_names_what_its_template_has_places_for() {
        let template = "chase-sets://lists/{listId}/lines/{lineId}";
        let told = |uri: &str| named(template, uri).map(Value::Object);
        assert_eq!(
            told("chase-sets://lists/a%20b/lines/%C3%A9"),
            Some(json!({ "listId": "a b", "lineId": "\u{e9}" }))
        );
        // An empty part is one too.
        assert_eq!(
            told("chase-sets://lists//lines/"),
            Some(json!({ "listId": "", "lineId": "" }))
        );
        for other in [
            "chase-sets://lists/a/lines",
            "chase-sets://lists/a/lines/b/c",
            "chase-sets://Lists/a/lines/b",
            "chase-sets://lists/%zz/lines/b",
            "",
        ] {
            assert_eq!(told(other), None, "{other}");
        }
    }
}
