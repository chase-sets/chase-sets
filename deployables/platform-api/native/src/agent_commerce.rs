//! What an agent that shops asks at `/ucp/v1`, and at `/ucp/mcp` as tools. Its platform has to be one this
//! business can talk to, which is settled before the context that knows the answer is asked.
//! README.md says what stays with the TypeScript API.

#[cfg(test)]
mod incumbent_tests;
mod profiles;
mod protocol;
mod signed;
mod talk;
mod validity;
mod writes;

use crate::{
    agent_tools::{
        self, Here, LONGEST, Most, WIDGETS, from_a_page, grants::Grants, grants_rule, kept::Kept,
        may, optional, places::Places,
    },
    config::{IDENTITY, PLATFORM_CONTROL},
};
use chase_sets_agent_documents_api::{
    self as documents, Documents,
    envelope::{Message, VERSION, error},
    versions,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Call, Context, Failed, Hosted, Mount,
    Relayed, Rule, Setting, coerce, origin,
    rows::{self, Bind},
};
use chase_sets_auth_webhook_dispatch_runner::send::Sender;
use chase_sets_checkout_api::agents::{self as checkouts, AgentCheckouts};
use chase_sets_discovery_api::agents::{self as catalog, AgentCatalog};
use chase_sets_event_store::{Pool, room};
use chase_sets_ordering_api::agents::{self as orders, AgentOrders};
use chase_sets_projection_runner::js;
use corten::http::{Method, StatusCode};
use opentelemetry::{KeyValue, global, metrics::Counter};
use profiles::{Profiles, Unresolved};
use serde_json::Value;
use std::{path::Path, sync::Arc};
use talk::Talk;
use url::Url;
use writes::{Asked as Wanted, CANCEL, COMPLETE, CREATE, Counters, Platform, UPDATE, Via};
pub use writes::{SETTINGS as CHANGES, window};

/// The mount. It is no bounded context and has no database of its own.
pub const NAME: &str = "agent-commerce";

const PROFILE: &str = "/ucp/v1";
/// Asks Voyage as `GET /api/marketplace/items` does, and needs the same settings.
pub const SEARCH: &str = "/ucp/v1/catalog/search";
const LOOKUP: &str = "/ucp/v1/catalog/lookup";
const PRODUCT: &str = "/ucp/v1/catalog/product";
const CHECKOUTS: &str = "/ucp/v1/checkout-sessions";
const CHECKOUT: &str = "/ucp/v1/checkout-sessions/{id}";
const COMPLETED: &str = "/ucp/v1/checkout-sessions/{id}/complete";
const CANCELLED: &str = "/ucp/v1/checkout-sessions/{id}/cancel";
const ORDER: &str = "/ucp/v1/orders/{id}";
/// Every operation as a tool, the search too.
pub const TALK: &str = "/ucp/mcp";

const SEARCH_CATALOG: &str = "search_catalog";
const LOOK_UP: &str = "lookup_catalog";
const GET_PRODUCT: &str = "get_product";
const GET_CHECKOUT: &str = "get_checkout";
const GET_ORDER: &str = "get_order";

/// What it takes to ask for something: `UCP_MCP_TOOLS`.
struct Operation {
    method: Method,
    path: &'static str,
    name: &'static str,
    /// What the agent's platform and this business both have to have.
    capability: &'static str,
    /// Whether an agent may ask that names no platform. As a tool it may ask for each of them.
    is_open: bool,
    /// Whether its platform has to sign it. As a tool only the end of a checkout has to be.
    is_change: bool,
}

const ABOUT_CHECKOUTS: &str = "dev.ucp.shopping.checkout";

const fn reads(
    method: Method,
    path: &'static str,
    name: &'static str,
    capability: &'static str,
    is_open: bool,
) -> Operation {
    Operation {
        method,
        path,
        name,
        capability,
        is_open,
        is_change: false,
    }
}

const fn changes(method: Method, path: &'static str, name: &'static str) -> Operation {
    Operation {
        method,
        path,
        name,
        capability: ABOUT_CHECKOUTS,
        is_open: false,
        is_change: true,
    }
}

static OPERATIONS: [Operation; 9] = [
    reads(
        Method::POST,
        SEARCH,
        SEARCH_CATALOG,
        "dev.ucp.shopping.catalog.search",
        true,
    ),
    reads(
        Method::POST,
        LOOKUP,
        LOOK_UP,
        "dev.ucp.shopping.catalog.lookup",
        true,
    ),
    reads(
        Method::POST,
        PRODUCT,
        GET_PRODUCT,
        "dev.ucp.shopping.catalog.lookup",
        true,
    ),
    reads(Method::GET, CHECKOUT, GET_CHECKOUT, ABOUT_CHECKOUTS, false),
    reads(
        Method::GET,
        ORDER,
        GET_ORDER,
        "dev.ucp.shopping.order",
        false,
    ),
    changes(Method::POST, CHECKOUTS, CREATE),
    changes(Method::PUT, CHECKOUT, UPDATE),
    changes(Method::POST, COMPLETED, COMPLETE),
    changes(Method::POST, CANCELLED, CANCEL),
];

const TOO_MANY: &str = "Too many new agent profiles were named from this address. Retry later.";

/// Under which profile an agent was granted what it may do.
const GRANTED: &str = "SELECT platform_profile_url FROM identity_linked_platform_authorizations WHERE authorization_id = $1";

const fn larger(method: Method, path: &'static str) -> Relayed {
    Relayed {
        method,
        path,
        asked: Some(Asked::Larger(room::Most::fixed(LONGEST))),
    }
}

/// What each part of the answers has to be told.
const PARTS: [&[Setting]; 7] = [
    documents::SETTINGS,
    catalog::SETTINGS,
    checkouts::SETTINGS,
    orders::SETTINGS,
    profiles::SETTINGS,
    CHANGES,
    PLACES,
];

/// How many calls of tools may run at once.
const PLACES: &[Setting] = &[
    may(agent_tools::SETTINGS[0]),
    may(agent_tools::SETTINGS[1]),
    may(agent_tools::SETTINGS[2]),
    may(agent_tools::SETTINGS[3]),
];

const COUNT: usize = {
    let (mut count, mut at) = (0, 0);
    while at < PARTS.len() {
        count += PARTS[at].len();
        at += 1;
    }
    count
};

const SETTINGS: [Setting; COUNT] = {
    let mut all = [PARTS[0][0]; COUNT];
    let (mut part, mut at, mut to) = (0, 0, 0);
    while to < COUNT {
        if at == PARTS[part].len() {
            (part, at) = (part + 1, 0);
        } else {
            all[to] = PARTS[part][at];
            (at, to) = (at + 1, to + 1);
        }
    }
    all
};

/// Anybody may read what this shop says of itself.
const OWN: Rule = {
    let mut rule = optional(Method::GET, PROFILE);
    rule.access = Access::Open;
    rule
};

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            OWN,
            optional(Method::POST, SEARCH),
            optional(Method::POST, LOOKUP),
            optional(Method::POST, PRODUCT),
            optional(Method::GET, CHECKOUT),
            optional(Method::GET, ORDER),
            optional(Method::POST, CHECKOUTS),
            optional(Method::PUT, CHECKOUT),
            optional(Method::POST, COMPLETED),
            optional(Method::POST, CANCELLED),
            optional(Method::POST, TALK),
        ],
        relayed: &[
            from_a_page(Method::GET, PROFILE, "origin"),
            from_a_page(Method::POST, SEARCH, "origin"),
            from_a_page(Method::POST, SEARCH, "sec-fetch-site"),
            larger(Method::POST, SEARCH),
            from_a_page(Method::POST, LOOKUP, "origin"),
            from_a_page(Method::POST, LOOKUP, "sec-fetch-site"),
            larger(Method::POST, LOOKUP),
            from_a_page(Method::POST, PRODUCT, "origin"),
            from_a_page(Method::POST, PRODUCT, "sec-fetch-site"),
            larger(Method::POST, PRODUCT),
            from_a_page(Method::GET, CHECKOUT, "origin"),
            from_a_page(Method::GET, ORDER, "origin"),
            from_a_page(Method::POST, CHECKOUTS, "origin"),
            from_a_page(Method::POST, CHECKOUTS, "sec-fetch-site"),
            larger(Method::POST, CHECKOUTS),
            from_a_page(Method::PUT, CHECKOUT, "origin"),
            from_a_page(Method::PUT, CHECKOUT, "sec-fetch-site"),
            larger(Method::PUT, CHECKOUT),
            from_a_page(Method::POST, COMPLETED, "origin"),
            from_a_page(Method::POST, COMPLETED, "sec-fetch-site"),
            larger(Method::POST, COMPLETED),
            from_a_page(Method::POST, CANCELLED, "origin"),
            from_a_page(Method::POST, CANCELLED, "sec-fetch-site"),
            larger(Method::POST, CANCELLED),
            from_a_page(Method::POST, TALK, "origin"),
            from_a_page(Method::POST, TALK, "sec-fetch-site"),
            larger(Method::POST, TALK),
        ],
        projections: &[],
    },
    // What a checkout would come to takes a policy of Commercial Terms. One that is begun or cancelled takes
    // Checkout's own rules, whose handlers are made with the databases of all they can ask.
    reads: &[
        "discovery",
        "checkout",
        "ordering",
        "commercial-terms",
        "inventory",
        "marketplace",
        "pricing",
        "fulfillment",
        "settlement",
        "channels",
        IDENTITY,
        PLATFORM_CONTROL,
    ],
    settings: &SETTINGS,
    answers: |hosted| Arc::new(AgentCommerce::new(hosted, Path::new(WIDGETS))),
};

struct AgentCommerce {
    documents: Documents,
    catalog: AgentCatalog,
    checkouts: AgentCheckouts,
    orders: AgentOrders,
    profiles: Profiles<Pool>,
    identity: Pool,
    trusts_forwarded: bool,
    operations: Counter<u64>,
    changes: Counters,
    grants: Grants,
    kept: Kept,
    /// How far the time of a signature may be from now, in milliseconds.
    window: f64,
    /// None where the places calls of tools have cannot be counted.
    places: Option<Places>,
    talk: Talk,
}

/// Why an agent's platform and this business do not come together.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Refused {
    status: StatusCode,
    code: &'static str,
    /// After how many seconds to ask again.
    wait: Option<i64>,
}

const fn refused(status: StatusCode, code: &'static str) -> Refused {
    Refused {
        status,
        code,
        wait: None,
    }
}

impl From<Unresolved> for Refused {
    fn from(why: Unresolved) -> Self {
        let status = match why {
            Unresolved::Address => StatusCode::BAD_REQUEST,
            Unresolved::Unreachable => StatusCode::FAILED_DEPENDENCY,
            Unresolved::Malformed => StatusCode::UNPROCESSABLE_ENTITY,
            Unresolved::TooMany(_) => StatusCode::TOO_MANY_REQUESTS,
        };
        let wait = match why {
            Unresolved::TooMany(seconds) => Some(seconds),
            _ => None,
        };
        Self {
            wait,
            ..refused(status, why.code())
        }
    }
}

/// Which profile a request names in `UCP-Agent`: `readUcpRequestMeta`. None for a request without that
/// header, and an error for one that does not name exactly one address.
fn named(header: Option<&str>) -> Result<Option<&str>, Refused> {
    let Some(header) = header else {
        return Ok(None);
    };
    match addresses(header)[..] {
        [address] if is_profile(address) => Ok(Some(address)),
        _ => Err(Unresolved::Address.into()),
    }
}

/// `validProfileUrl`
fn is_profile(address: &str) -> bool {
    js::trim(address) == address
        && Url::parse(address).is_ok_and(|url| {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none_or(str::is_empty)
        })
}

/// How an agent says for whom it asks.
struct Introduction<'a> {
    via: Via,
    operation: &'a Operation,
    /// The profile of its platform.
    named: Result<Option<&'a str>, Refused>,
    /// Whether it has two keys that are not the same.
    has_two_keys: bool,
}

/// `/(?:^|[,;\s])profile="([^"]*)"/g`
fn addresses(header: &str) -> Vec<&str> {
    const NAME: &str = "profile=\"";
    let (mut found, mut at) = (Vec::new(), 0);
    while let Some(next) = header[at..].find(NAME) {
        let begin = at + next;
        let from = begin + NAME.len();
        let before = header[..begin].chars().next_back();
        let is_own = before.is_none_or(|c| matches!(c, ',' | ';') || js::is_whitespace(c));
        at = from;
        if let Some(length) = header[from..].find('"').filter(|_| is_own) {
            found.push(&header[from..from + length]);
            at += length + 1;
        }
    }
    found
}

/// Whether a platform speaks this version of the protocol, and an offered version of the capability.
fn speaks(profile: &Value, capability: &str) -> Result<(), Refused> {
    let ucp = &profile["ucp"];
    if ucp["version"] != VERSION {
        let status = StatusCode::UNPROCESSABLE_ENTITY;
        return Err(refused(status, "version_unsupported"));
    }
    let theirs = ucp["capabilities"][capability].as_array();
    let mut theirs = theirs.into_iter().flatten();
    if theirs.any(|one| versions(capability).any(|ours| one["version"] == ours)) {
        Ok(())
    } else {
        Err(refused(StatusCode::OK, "capabilities_incompatible"))
    }
}

impl AgentCommerce {
    fn new(hosted: &Hosted, widgets: &Path) -> Self {
        let most = Most::read(|name| hosted.setting(name));
        let most = most.expect("the host does not start with another");
        let streams = hosted.shared(Here::default).streams();
        let control = hosted.database(PLATFORM_CONTROL);
        Self {
            documents: Documents::new(hosted),
            catalog: AgentCatalog::new(hosted),
            checkouts: AgentCheckouts::new(hosted),
            orders: AgentOrders::new(hosted),
            profiles: Profiles::new(
                control.clone(),
                Sender::new(),
                profiles::for_one(|name| hosted.setting(name)),
            ),
            identity: hosted.database(IDENTITY),
            trusts_forwarded: origin::trusts_forwarded(|name| hosted.setting(name)),
            operations: global::meter("@chase-sets/observability")
                .u64_counter("chase_sets_ucp_operations_total")
                .build(),
            changes: Counters::new(),
            grants: Grants::new(
                grants_rule(|name| hosted.setting(name))
                    .expect("the host does not start with another"),
            ),
            kept: Kept(control),
            window: window(|name| hosted.setting(name))
                .expect("the host does not start with another"),
            places: streams.map(|streams| Places { streams, most }),
            talk: Talk::new(widgets, |name| hosted.setting(name).map(str::to_owned)),
        }
    }

    /// `negotiateUcpRequest`: what the named platform tells of itself, if they come together.
    async fn negotiate(
        &self,
        by: &Introduction<'_>,
        caller: &str,
        grant: Option<&str>,
    ) -> Result<Result<Option<Arc<Value>>, Refused>, Failed> {
        let may_be_unnamed = by.via == Via::Mcp || by.operation.is_open;
        let address = match by.named {
            Ok(Some(address)) => address,
            Ok(None) if may_be_unnamed => return Ok(by.with_one_key().map(|()| None)),
            Ok(None) => return Ok(Err(Unresolved::Address.into())),
            Err(refused) => return Ok(Err(refused)),
        };
        let spoken = match self.profiles.resolve(address, caller).await {
            Ok(profile) => speaks(&profile, by.operation.capability).map(|()| profile),
            Err(why) => Err(why.into()),
        };
        if let (Ok(_), Some(grant)) = (&spoken, grant) {
            let granted = rows::all(&self.identity, GRANTED, &[Bind::Text(grant)]).await?;
            let is_same = |row: &serde_json::Map<_, _>| row["platform_profile_url"] == address;
            if !granted.first().is_some_and(is_same) {
                return Ok(Err(refused(StatusCode::FORBIDDEN, "profile_mismatch")));
            }
        }
        Ok(spoken.and_then(|profile| by.with_one_key().map(|()| Some(profile))))
    }

    /// The same, where a refusal is counted and logged.
    async fn introduced(
        &self,
        by: &Introduction<'_>,
        caller: &str,
        acting: Option<&Acting>,
    ) -> Result<Result<Option<Arc<Value>>, Refused>, Failed> {
        let grant = acting.and_then(|acting| acting.grant_id.as_deref());
        let settled = self.negotiate(by, caller, grant).await?;
        if let Err(Refused { code, .. }) = settled {
            let operation = by.operation.name;
            self.completed(by.via, operation, "error");
            let named = by.named.ok().flatten();
            let host = named.and_then(|address| Url::parse(address).ok());
            tracing::warn!(
                r#type = "ucp.negotiation.rejected",
                transport = by.via.name(),
                operation,
                code,
                profileHost = host.as_ref().and_then(Url::host_str),
                "UCP profile negotiation rejected."
            );
        }
        Ok(settled)
    }

    fn completed(&self, via: Via, operation: &'static str, status: &'static str) {
        let labels = [
            ("transport", via.name()),
            ("operation", operation),
            ("status", status),
        ];
        let labels = labels.map(|(name, value)| KeyValue::new(name, value));
        self.operations.add(1, &labels);
    }

    async fn shop(
        &self,
        operation: &'static Operation,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        // What is left to the TypeScript API goes there before anything of its caller's is stored.
        room::changes_only_databases();
        let Some(own) = origin::of(|name| call.header(name), self.trusts_forwarded) else {
            let read = call.body.read().await;
            return Ok(read.map_or_else(|refused| refused, |_| Answer::relayed()));
        };
        let header = call.header("ucp-agent");
        let by = Introduction {
            via: Via::Rest,
            operation,
            named: named(header.as_deref()),
            has_two_keys: false,
        };
        let acting = acting.as_ref();
        let profile = match self.introduced(&by, &call.address(), acting).await? {
            Ok(profile) => profile,
            Err(refused) => {
                let answer = Answer::new(refused.status, refused.told());
                return Ok(refused.waits(answer));
            }
        };
        let platform = by.platform(profile.as_deref());
        if operation.is_change {
            return self.change(operation, call, acting, platform, &own).await;
        }
        let body = if operation.method == Method::GET {
            Value::Null
        } else {
            match call.body.read().await.map(|sent| coerce::parse(&sent)) {
                Ok(Some(asked)) => asked,
                // What does not read as JSON here may in JavaScript.
                Ok(None) => return Ok(Answer::relayed()),
                Err(refused) => return Ok(refused),
            }
        };
        let asked = Wanted {
            operation,
            id: call.params.get("id"),
            body: Some(body),
            key: "",
            is_signed: false,
            caller: call.caller.as_ref(),
            trace: call.trace,
            own: &own,
            place: None,
        };
        self.at_once(asked, &platform).await.map(Answer::ok)
    }
}

impl<'a> Introduction<'a> {
    fn with_one_key(&self) -> Result<(), Refused> {
        if self.has_two_keys {
            let status = StatusCode::BAD_REQUEST;
            return Err(refused(status, "idempotency_key_mismatch"));
        }
        Ok(())
    }

    fn platform<'b>(&self, profile: Option<&'b Value>) -> Platform<'b>
    where
        'a: 'b,
    {
        Platform {
            via: self.via,
            address: self.named.ok().flatten(),
            profile: profile.unwrap_or(&Value::Null),
        }
    }
}

impl Refused {
    /// In the form of the protocol.
    fn told(self) -> Value {
        let content = if self.wait.is_some() {
            TOO_MANY
        } else {
            self.code
        };
        error(Message::error(self.code, content))
    }

    /// The answer that says after how long to ask again.
    fn waits(self, answer: Answer) -> Answer {
        match self.wait {
            Some(seconds) => answer.retry_after(seconds),
            None => answer,
        }
    }
}

impl Answers for AgentCommerce {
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
            let mut known = OPERATIONS.iter();
            match known.find(|one| one.path == rule.path && one.method == rule.method) {
                Some(operation) => self.shop(operation, call, acting).await,
                None if rule.path == TALK => self.talk(call, acting).await,
                None => {
                    let profile = self.documents.profile(|name| call.header(name));
                    Ok(profile.unwrap_or_else(Answer::relayed))
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{validity::tests::profile, *};
    use serde_json::json;

    #[test]
    fn a_request_names_one_address_or_none() {
        let told = |header| {
            let told = named(header);
            told.map(|named| named.map(str::to_owned))
        };
        assert_eq!(told(None), Ok(None));
        for header in [
            r#"profile="https://agent.example""#,
            r#"agent/1, profile="https://agent.example";v=1"#,
            "a\tprofile=\"https://agent.example\"",
            // What only ends in the word is something else.
            r#"xprofile="https://other.example", profile="https://agent.example""#,
            r#"profile="https://agent.example" profile="unclosed"#,
        ] {
            let expected = Ok(Some("https://agent.example".to_owned()));
            assert_eq!(told(Some(header)), expected, "{header}");
        }
        for header in [
            "",
            "agent/1",
            "profile=https://agent.example",
            r#"profile="""#,
            r#"Profile="https://agent.example""#,
            r#"xprofile="https://agent.example""#,
            r#"profile="https://agent.example "#,
            r#"profile=" https://agent.example""#,
            r#"profile="http://agent.example""#,
            r#"profile="https://user@agent.example""#,
            r#"profile="https://agent.example#part""#,
            r#"profile="https://agent.example",profile="https://agent.example""#,
        ] {
            let refused = refused(StatusCode::BAD_REQUEST, "invalid_profile_url");
            assert_eq!(told(Some(header)), Err(refused), "{header}");
        }
    }

    #[test]
    fn a_platform_has_to_speak_a_version_that_is_offered() {
        for Operation { capability, .. } in &OPERATIONS {
            let ours = versions(capability).next().unwrap();
            assert_eq!(speaks(&profile(capability, ours), capability), Ok(()));
            let without = refused(StatusCode::OK, "capabilities_incompatible");
            for other in [
                profile(capability, "2020-01-01"),
                profile("dev.ucp.shopping.none", ours),
                json!({ "ucp": { "version": VERSION } }),
            ] {
                let told = speaks(&other, capability);
                assert_eq!(told.as_ref(), Err(&without));
            }
            let mut old = profile(capability, ours);
            old["ucp"]["version"] = "2020-01-01".into();
            let status = StatusCode::UNPROCESSABLE_ENTITY;
            let unsupported = refused(status, "version_unsupported");
            assert_eq!(speaks(&old, capability), Err(unsupported));
        }
    }
}
