//! What an agent that shops asks at `/ucp/v1` without changing anything. Its platform has to be one this
//! business can talk to, which is settled before the context that knows the answer is asked.
//! README.md says what stays with the TypeScript API.

#[cfg(test)]
mod incumbent_tests;
mod profiles;
mod validity;

use crate::{
    agent_tools::{LONGEST, from_a_page, optional},
    config::{IDENTITY, PLATFORM_CONTROL},
};
use chase_sets_agent_documents_api::{
    self as documents, Documents,
    envelope::{Message, VERSION, error},
    versions,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Call, Caller, Context, Failed, Hosted,
    Mount, Relayed, Rule, Setting, coerce, origin,
    rows::{self, Bind},
};
use chase_sets_auth_webhook_dispatch_runner::send::Sender;
use chase_sets_checkout_api::agents::{self as checkouts, AgentCheckouts};
use chase_sets_discovery_api::agents::{self as catalog, AgentCatalog};
use chase_sets_event_store::{
    Pool,
    room::{self, Most},
};
use chase_sets_ordering_api::agents::{self as orders, AgentOrders};
use chase_sets_projection_runner::js;
use corten::http::{Method, StatusCode};
use opentelemetry::{KeyValue, global, metrics::Counter};
use profiles::{Profiles, Unresolved};
use serde_json::Value;
use std::sync::Arc;
use url::Url;

/// The mount. It is no bounded context and has no database of its own.
pub const NAME: &str = "agent-commerce";

const PROFILE: &str = "/ucp/v1";
/// Asks Voyage as `GET /api/marketplace/items` does, and needs the same settings.
pub const SEARCH: &str = "/ucp/v1/catalog/search";
const LOOKUP: &str = "/ucp/v1/catalog/lookup";
const PRODUCT: &str = "/ucp/v1/catalog/product";
const CHECKOUT: &str = "/ucp/v1/checkout-sessions/{id}";
const ORDER: &str = "/ucp/v1/orders/{id}";

/// What it takes to ask for something: `UCP_MCP_TOOLS`.
struct Operation {
    path: &'static str,
    name: &'static str,
    /// What the agent's platform and this business both have to have.
    capability: &'static str,
    /// Whether an agent may ask that names no platform.
    is_open: bool,
}

const OPERATIONS: [Operation; 5] = [
    Operation {
        path: SEARCH,
        name: "search_catalog",
        capability: "dev.ucp.shopping.catalog.search",
        is_open: true,
    },
    Operation {
        path: LOOKUP,
        name: "lookup_catalog",
        capability: "dev.ucp.shopping.catalog.lookup",
        is_open: true,
    },
    Operation {
        path: PRODUCT,
        name: "get_product",
        capability: "dev.ucp.shopping.catalog.lookup",
        is_open: true,
    },
    Operation {
        path: CHECKOUT,
        name: "get_checkout",
        capability: "dev.ucp.shopping.checkout",
        is_open: false,
    },
    Operation {
        path: ORDER,
        name: "get_order",
        capability: "dev.ucp.shopping.order",
        is_open: false,
    },
];

const TOO_MANY: &str = "Too many new agent profiles were named from this address. Retry later.";

/// Under which profile an agent was granted what it may do.
const GRANTED: &str = "SELECT platform_profile_url FROM identity_linked_platform_authorizations WHERE authorization_id = $1";

const fn larger(path: &'static str) -> Relayed {
    Relayed {
        method: Method::POST,
        path,
        asked: Some(Asked::Larger(Most::fixed(LONGEST))),
    }
}

/// What each part of the answers has to be told.
const PARTS: [&[Setting]; 5] = [
    documents::SETTINGS,
    catalog::SETTINGS,
    checkouts::SETTINGS,
    orders::SETTINGS,
    profiles::SETTINGS,
];

const COUNT: usize =
    PARTS[0].len() + PARTS[1].len() + PARTS[2].len() + PARTS[3].len() + PARTS[4].len();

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
        ],
        relayed: &[
            from_a_page(Method::GET, PROFILE, "origin"),
            from_a_page(Method::POST, SEARCH, "origin"),
            from_a_page(Method::POST, SEARCH, "sec-fetch-site"),
            larger(SEARCH),
            from_a_page(Method::POST, LOOKUP, "origin"),
            from_a_page(Method::POST, LOOKUP, "sec-fetch-site"),
            larger(LOOKUP),
            from_a_page(Method::POST, PRODUCT, "origin"),
            from_a_page(Method::POST, PRODUCT, "sec-fetch-site"),
            larger(PRODUCT),
            from_a_page(Method::GET, CHECKOUT, "origin"),
            from_a_page(Method::GET, ORDER, "origin"),
        ],
        projections: &[],
    },
    // What a checkout would come to takes a policy of Commercial Terms.
    reads: &[
        "discovery",
        "checkout",
        "ordering",
        "commercial-terms",
        PLATFORM_CONTROL,
    ],
    settings: &SETTINGS,
    answers: |hosted| Arc::new(AgentCommerce::new(hosted)),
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
}

/// Why an agent's platform and this business do not come together.
#[derive(Debug, Eq, PartialEq)]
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
fn named(header: Option<&str>) -> Result<Option<(&str, Url)>, Refused> {
    let Some(header) = header else {
        return Ok(None);
    };
    let one = match addresses(header)[..] {
        [address] => Url::parse(address).ok().map(|url| (address, url)),
        _ => None,
    };
    let one = one.filter(|(address, url)| {
        js::trim(address) == *address
            && url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none_or(str::is_empty)
    });
    one.map(Some).ok_or(Unresolved::Address.into())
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
    fn new(hosted: &Hosted) -> Self {
        let control = hosted.database(PLATFORM_CONTROL);
        Self {
            documents: Documents::new(hosted),
            catalog: AgentCatalog::new(hosted),
            checkouts: AgentCheckouts::new(hosted),
            orders: AgentOrders::new(hosted),
            profiles: Profiles::new(
                control,
                Sender::new(),
                profiles::for_one(|name| hosted.setting(name)),
            ),
            identity: hosted.database(IDENTITY),
            trusts_forwarded: origin::trusts_forwarded(|name| hosted.setting(name)),
            operations: global::meter("@chase-sets/observability")
                .u64_counter("chase_sets_ucp_operations_total")
                .build(),
        }
    }

    /// `negotiateUcpRequest`
    async fn negotiate(
        &self,
        named: Result<Option<(&str, Url)>, Refused>,
        operation: &Operation,
        caller: &str,
        grant: Option<&str>,
    ) -> Result<Result<(), Refused>, Failed> {
        let address = match named {
            Ok(Some((address, _))) => address,
            Ok(None) if operation.is_open => return Ok(Ok(())),
            Ok(None) => return Ok(Err(Unresolved::Address.into())),
            Err(refused) => return Ok(Err(refused)),
        };
        let spoken = match self.profiles.resolve(address, caller).await {
            Ok(profile) => speaks(&profile, operation.capability),
            Err(why) => Err(why.into()),
        };
        if let (Ok(()), Some(grant)) = (&spoken, grant) {
            let granted = rows::all(&self.identity, GRANTED, &[Bind::Text(grant)]).await?;
            let is_same = |row: &serde_json::Map<_, _>| row["platform_profile_url"] == address;
            if !granted.first().is_some_and(is_same) {
                return Ok(Err(refused(StatusCode::FORBIDDEN, "profile_mismatch")));
            }
        }
        Ok(spoken)
    }

    /// `get_checkout`. Whatever goes wrong, its agent is told so in the form of the protocol.
    async fn checkout(&self, id: &str, caller: Option<&Caller>, own: &str) -> Value {
        let found = match self.checkouts.find(id, caller).await {
            Ok(found) => found,
            Err(told) => return told,
        };
        let buyer = found.buyer();
        let purchases = match self.orders.purchases(&found.orders(), buyer).await {
            Ok(purchases) => purchases,
            Err(why) => return checkouts::failed(&why),
        };
        let mut preview = None;
        if let Some(body) = found.asks() {
            preview = match self.orders.preview(&body, buyer).await {
                Ok(Some(preview)) => Some(preview),
                Ok(None) => return checkouts::refused(),
                Err(why) => return checkouts::failed(&why),
            };
        }
        let told = self
            .checkouts
            .told(&found, &purchases, preview.as_ref(), own);
        told.await
    }

    async fn shop(
        &self,
        operation: &Operation,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        // It stores nothing of its caller's, so whatever is left to the TypeScript API may go there.
        room::changes_only_databases();
        let Some(own) = origin::of(|name| call.header(name), self.trusts_forwarded) else {
            let read = call.body.read().await;
            return Ok(read.map_or_else(|refused| refused, |_| Answer::relayed()));
        };
        let header = call.header("ucp-agent");
        let named = named(header.as_deref());
        let host = named.as_ref().ok().and_then(Option::as_ref);
        let host = host.and_then(|(_, url)| url.host_str()).map(str::to_owned);
        let grant = acting
            .as_ref()
            .and_then(|acting| acting.grant_id.as_deref());
        let caller = call.address();
        let settled = self.negotiate(named, operation, &caller, grant).await?;
        if let Err(Refused { status, code, wait }) = settled {
            let labels = [
                ("transport", "rest"),
                ("operation", operation.name),
                ("status", "error"),
            ];
            let labels = labels.map(|(name, value)| KeyValue::new(name, value));
            self.operations.add(1, &labels);
            tracing::warn!(
                r#type = "ucp.negotiation.rejected",
                transport = "rest",
                operation = operation.name,
                code,
                profileHost = host,
                "UCP profile negotiation rejected."
            );
            let content = if wait.is_some() { TOO_MANY } else { code };
            let answer = Answer::new(status, error(Message::error(code, content)));
            return Ok(match wait {
                Some(seconds) => answer.retry_after(seconds),
                None => answer,
            });
        }
        let (id, caller) = (call.params.get("id"), call.caller.as_ref());
        match operation.path {
            CHECKOUT => {
                let told = self.checkout(id, caller, &own).await;
                // That it is busy the host tells of itself, so that its caller asks again.
                if room::ran_short() {
                    return Err(Failed("a checkout found no connection or no room".into()));
                }
                return Ok(Answer::ok(told));
            }
            ORDER => return self.orders.order(id, caller, &own).await.map(Answer::ok),
            _ => {}
        }
        let asked = match call.body.read().await {
            Ok(sent) => coerce::parse(&sent),
            Err(refused) => return Ok(refused),
        };
        // What does not read as JSON here may in JavaScript.
        let Some(asked) = asked else {
            return Ok(Answer::relayed());
        };
        let found = match operation.path {
            SEARCH => {
                let trace = call.trace.as_ref();
                self.catalog.search(&asked, &own, trace).await
            }
            LOOKUP => self.catalog.look_up(&asked, &own).await,
            _ => self.catalog.product(&asked, &own).await,
        };
        found.map(Answer::ok)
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
            match OPERATIONS.iter().find(|one| one.path == rule.path) {
                Some(operation) => self.shop(operation, call, acting).await,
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
            told.map(|named| named.map(|(address, url)| (address.len(), url.to_string())))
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
            let expected = Ok(Some((21, "https://agent.example/".to_owned())));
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
        for Operation { capability, .. } in OPERATIONS {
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
