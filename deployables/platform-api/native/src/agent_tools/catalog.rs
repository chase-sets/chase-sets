//! The tools and resources of the TypeScript API's own catalog, and how each list tells of them.

use serde_json::{Map, Value, json};
use std::path::Path;

/// `mcpServiceCatalog` with the widgets' files, which `native-agent-tools.test.ts` writes.
const WRITTEN: &str = include_str!("services.json");

/// `UCP_MCP_APP_RESOURCE_MIME_TYPE`
const WIDGET: &str = "text/html;profile=mcp-app";
/// `DEFAULT_MCP_CAPABILITY_AVAILABILITY`
const UNLESS_SAID: &str = "planned";
const AVAILABLE: &str = "available";

/// What a byte of a list comes to in memory, as a value and then as text.
const WEIGHT: usize = 12;

pub struct Catalog {
    services: Vec<Service>,
    /// Whether this process sees where the widgets are built to. Without that it cannot say which
    /// resources there are.
    pub knows_widgets: bool,
}

struct Service {
    told: Value,
    tools: Vec<Capability>,
    resources: Vec<Capability>,
}

/// A tool or a resource, and what decides who sees it.
pub struct Capability {
    told: Value,
    weight: usize,
    is_widget: bool,
    pub is_public: bool,
    pub is_operators: bool,
    pub is_read: bool,
    pub is_available: bool,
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
    fn new(told: Value, is_tool: bool, is_widget: bool) -> Self {
        let boundary = &told["permissionBoundary"];
        Self {
            weight: told.to_string().len() * WEIGHT,
            is_widget,
            is_public: boundary["scope"] == "public",
            is_operators: boundary["scope"] == "operator",
            is_read: !is_tool || told["risk"] == "read",
            is_available: told["availability"] == AVAILABLE,
            permissions: texts(&boundary["requiredPermissions"]),
            scopes: texts(&boundary["requiredScopes"]),
            told,
        }
    }

    fn availability(&self) -> &str {
        self.told["availability"].as_str().unwrap_or(UNLESS_SAID)
    }

    fn required_scopes(&self) -> Value {
        json!(self.scopes)
    }

    /// `toToolListItem`
    fn as_tool(&self) -> Value {
        let tool = &self.told;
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
        note("readOnlyHint", self.is_read.into());
        note("destructiveHint", (tool["risk"] == "destructive").into());
        if !self.is_read && guard["idempotencyKey"] == "required" {
            note("idempotentHint", true.into());
        }
        note("serviceId", tool["serviceId"].clone());
        note("availability", self.availability().into());
        note("risk", tool["risk"].clone());
        note(
            "requiredPermissions",
            boundary["requiredPermissions"].clone(),
        );
        note("requiredScopes", self.required_scopes());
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
    fn as_resource(&self) -> Value {
        let resource = &self.told;
        let boundary = &resource["permissionBoundary"];
        let mut told = Map::new();
        let mut tell = |name: &str, value: Value| _ = told.insert(name.into(), value);
        tell("uriTemplate", resource["uriTemplate"].clone());
        if self.is_widget {
            tell("uri", resource["uriTemplate"].clone());
            tell("mimeType", WIDGET.into());
        }
        tell("name", resource["title"].clone());
        tell("title", resource["title"].clone());
        tell("description", resource["description"].clone());
        let notes = json!({
            "serviceId": resource["serviceId"],
            "availability": self.availability(),
            "requiredPermissions": boundary["requiredPermissions"],
            "requiredScopes": self.required_scopes(),
            "accountScoped": boundary["accountScoped"],
            "expectedUsage": resource["expectedUsage"],
        });
        tell("annotations", notes);
        told.into()
    }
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
        let taken = |from: &mut Value| match from.take() {
            Value::Array(taken) => taken,
            _ => unreachable!("every service has both lists"),
        };
        let service = |mut told: Value| {
            let tools = taken(&mut told["tools"]).into_iter();
            let resources = taken(&mut told["resources"]).into_iter().map(|mut one| {
                let file = one["uriTemplate"].as_str().and_then(|uri| files.get(uri));
                let is_widget = file.is_some();
                if file.is_some_and(is_built) {
                    one["availability"] = AVAILABLE.into();
                }
                Capability::new(one, false, is_widget)
            });
            Service {
                tools: tools.map(|one| Capability::new(one, true, false)).collect(),
                resources: resources.collect(),
                told,
            }
        };
        Self {
            services: taken(&mut written["services"])
                .into_iter()
                .map(service)
                .collect(),
            knows_widgets: widgets.is_dir(),
        }
    }

    /// What a list of all this comes to, of tools, resources or both.
    pub fn weight(
        &self,
        [tools, resources]: [bool; 2],
        sees: impl Fn(&Capability) -> bool,
    ) -> usize {
        let of = |one: &Service| {
            let tools = one.tools.iter().filter(|_| tools);
            let all = tools.chain(one.resources.iter().filter(|_| resources));
            all.filter(|one| sees(one))
                .map(|one| one.weight)
                .sum::<usize>()
        };
        self.services.iter().map(of).sum()
    }

    /// The services that have anything for the caller, with only that.
    pub fn services(&self, sees: impl Fn(&Capability) -> bool) -> Value {
        let seen = |all: &[Capability]| -> Vec<Value> {
            let seen = all.iter().filter(|one| sees(one));
            seen.map(|one| one.told.clone()).collect()
        };
        let told = self.services.iter().filter_map(|one| {
            let (tools, resources) = (seen(&one.tools), seen(&one.resources));
            (!tools.is_empty() || !resources.is_empty()).then(|| {
                let mut told = one.told.clone();
                told["tools"] = tools.into();
                told["resources"] = resources.into();
                told
            })
        });
        told.collect()
    }

    pub fn tools(&self, sees: impl Fn(&Capability) -> bool) -> Value {
        let all = self.services.iter().flat_map(|one| &one.tools);
        let seen = all.filter(|one| one.is_available && sees(one));
        seen.map(Capability::as_tool).collect()
    }

    pub fn resources(&self, sees: impl Fn(&Capability) -> bool) -> Value {
        let all = self.services.iter().flat_map(|one| &one.resources);
        let seen = all.filter(|one| one.is_available && sees(one));
        seen.map(Capability::as_resource).collect()
    }
}
