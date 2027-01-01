//! Calls of tools and reads of resources that are answered here: `callTool` and `readResource`. Those of
//! every other tool are left to the TypeScript API before anything is counted or kept.

use super::{
    admission::{self, Asker, Refused, UNAVAILABLE},
    audit::{Audit, Outcome, Record, Who},
    catalog::{Offer, Scope, WIDGET, Widget},
    confirmation::Said,
    grants::{self, Grants, TOO_OFTEN},
    places::{Kind, Places, Principal},
    schema,
};
use crate::{ownership::Ownership, streams::Streams};
use chase_sets_api_mounts::{
    Caller, Failed, Hosted, PLATFORM_ADMIN,
    agent_tools::{KEY, Runs, Stopped, Tool, ToolCall, Tools},
    coerce,
};
use chase_sets_auth_request_actor::of_role;
use chase_sets_discovery_api::agents::{self, Addresses, PICTURES};
use chase_sets_event_store::{Pool, Trace, room};
use chase_sets_identity_api::OPERATOR_UNKNOWN;
use chase_sets_projection_runner::js::stringify;
use corten::http::Method;
use serde_json::{Map, Value, json};
use std::{collections::HashMap, sync::Arc};

/// What the contexts offer.
pub const OFFERED: &[&Tools] = &[
    &agents::TOOLS,
    &chase_sets_channels_api::agents::TOOLS,
    &chase_sets_checkout_api::agents::TOOLS,
    &chase_sets_fulfillment_api::agents::TOOLS,
    &chase_sets_identity_api::agents::TOOLS,
    &chase_sets_inventory_api::agents::TOOLS,
    &chase_sets_marketplace_api::agents::TOOLS,
    &chase_sets_ordering_api::agent_reads::TOOLS,
    &chase_sets_platform_control_api::agents::TOOLS,
    &chase_sets_platform_operations_api::agents::TOOLS,
    &chase_sets_pricing_api::agents::TOOLS,
    &chase_sets_seller_desk_api::agents::TOOLS,
];

/// What is said of arguments that do not fit, before each thing that does not.
pub const INVALID: &str = "Invalid MCP tool arguments.";
/// `internalErrorResponse`
const INTERNAL: &str = "Internal server error.";
const INTERNAL_REASON: &str = "internal-error";
/// All that is kept of a change that its context did not make, which tells its caller more.
const NOT_MADE: &str = "owner-command-failed";
const NO_KEY: &str = "Owner-authoritative tools require a canonical UUIDv4 idempotency key.";

const CALL: &str = "tools/call";
const READ: &str = "resources/read";

/// The code of what a caller may not do.
pub const NOT_LET_IN: i32 = -32001;

const JSON: &str = "application/json";
/// What a widget with product cards is told of the shop's addresses in.
const ORIGINS: &str = r#"name="chase-sets-public-origins" content="""#;

/// What of this host a tool may be answered with. The host puts it beside its databases.
#[derive(Default)]
pub struct Here {
    /// The routes of the enabled contexts that are answered here.
    routes: Vec<(Method, &'static str)>,
    /// None where neither a call can be counted nor what became of it be kept.
    streams: Option<Streams>,
}

impl Here {
    pub fn new(ownership: &Ownership, streams: Option<&Streams>) -> Self {
        Self {
            routes: ownership
                .answered()
                .map(|rule| (rule.method.clone(), rule.path))
                .collect(),
            streams: streams.cloned(),
        }
    }

    fn answers(&self, tool: &Tool) -> bool {
        let mut reads = tool.reads_too.iter().map(|path| (Method::GET, *path));
        self.routes.contains(&tool.same_as) && reads.all(|route| self.routes.contains(&route))
    }
}

/// A tool this host answers, and what runs it.
struct Native {
    tool: &'static Tool,
    runs: Arc<dyn Runs>,
}

pub struct Calls {
    identity: Pool,
    natives: HashMap<&'static str, Native>,
    places: Places,
    grants: Grants,
    audit: Audit,
    pictures: [Option<String>; 2],
}

/// Who calls, and from where.
#[derive(Clone)]
pub struct Calling<'a> {
    pub asker: Option<Asker<'a>>,
    /// The origin the caller used.
    pub origin: &'a str,
    pub address: Option<&'a str>,
    pub trace: Option<Trace>,
}

/// The member of the answer beside its id: `result` or `error`, as text.
#[derive(Debug, Eq, PartialEq)]
pub enum Told {
    Result(String),
    Error(String),
    /// An error for an agent whose grant lacks scopes, and those it can ask for.
    Lacking(String, Vec<&'static str>),
}

impl Told {
    fn error(code: i32, message: &str) -> Self {
        Self::Error(stringify(&json!({ "code": code, "message": message })))
    }

    /// `mcpToolErrorResult`
    fn refusal(words: &str) -> Self {
        let content = json!([{ "type": "text", "text": words }]);
        Self::Result(stringify(&json!({ "isError": true, "content": content })))
    }
}

/// Whom a call is run for. Why somebody is not let in is what they are told, and what is kept.
type Admitted = Result<Option<Caller>, (Told, String)>;

/// How a call ended: what its caller is told, and what is kept of it.
#[derive(Debug, Eq, PartialEq)]
struct Ended {
    told: Told,
    outcome: Outcome,
    reason: Option<String>,
}

impl Calls {
    /// None where this host can answer no call at all.
    pub fn new(hosted: &Hosted) -> Option<Self> {
        let here = hosted.shared(Here::default);
        let streams = here.streams.clone()?;
        let mut natives = HashMap::new();
        for of in OFFERED {
            let mut answered = of.tools.iter().filter(|tool| here.answers(tool)).peekable();
            if answered.peek().is_none() {
                continue;
            }
            let runs = (of.runs)(hosted);
            natives.extend(answered.map(|tool| {
                let runs = runs.clone();
                (tool.name, Native { tool, runs })
            }));
        }
        let most = super::Most::read(|name| hosted.setting(name));
        let rule = grants::rule(|name| hosted.setting(name));
        Some(Self {
            identity: hosted.database(crate::config::IDENTITY),
            natives,
            audit: Audit::new(streams.clone()),
            places: Places {
                streams,
                most: most.expect("the host does not start with others"),
            },
            grants: Grants::new(rule.expect("the host does not start with others")),
            pictures: PICTURES.map(|name| hosted.setting(name).map(str::to_owned)),
        })
    }

    pub fn has(&self, name: &str) -> bool {
        self.natives.contains_key(name)
    }

    /// `admitMcpCapability`: an operator acts as what Identity says they are, everybody else as who they
    /// come as.
    async fn admits(
        &self,
        offer: &Offer,
        asker: Option<Asker<'_>>,
        says: fn(&str) -> Told,
    ) -> Result<Admitted, Failed> {
        let caller = asker.map(|asker| asker.caller.clone());
        let (Some(asker), Scope::Operator) = (asker, offer.boundary.scope) else {
            return Ok(Ok(caller));
        };
        let denied = asker.denied(&self.identity).await;
        if room::ran_short() {
            return Err(Failed("who operates the platform could not be read".into()));
        }
        let denied = denied.unwrap_or(Some(OPERATOR_UNKNOWN));
        Ok(match asker.refused_as_operator(&offer.boundary, denied) {
            Some(reason) => Err((says(UNAVAILABLE), reason)),
            None => Ok(caller.map(|caller| Caller {
                permissions: of_role(PLATFORM_ADMIN).to_vec(),
                ..caller
            })),
        })
    }

    /// `callTool`, for what [`Offer`] lets in. An error is a call that found no room or no connection here and
    /// has left nothing, and None one that only the TypeScript API can answer. Neither is kept: another host
    /// may still answer it.
    pub async fn call(
        &self,
        offer: &Offer,
        params: &Value,
        calling: Calling<'_>,
    ) -> Result<Option<Told>, Failed> {
        let arguments = params.get("arguments");
        let who = Who::of(calling.asker);
        let keep = |outcome, reason, limit| {
            self.audit.keep(Record {
                outcome,
                method: CALL,
                tool: Some(offer.name.clone()),
                resource: None,
                who: who.clone(),
                event: offer.event.clone(),
                target: offer.target.clone(),
                reason,
                limit,
            });
        };
        let caller = match self.admits(offer, calling.asker, Told::refusal).await? {
            Ok(caller) => caller,
            Err((told, reason)) => {
                keep(Outcome::Denied, Some(reason), None);
                return Ok(Some(told));
            }
        };
        if let Some(refusal) = schema::refusal(&offer.schema, arguments) {
            keep(Outcome::Denied, Some(INVALID.into()), None);
            return Ok(Some(Told::refusal(&refusal)));
        }
        let given = arguments.and_then(Value::as_object);
        let text = |name: &str| given.and_then(|given| given.get(name)?.as_str());
        if offer.has_key && !text(KEY).is_some_and(is_key) {
            keep(Outcome::Denied, Some(NO_KEY.into()), None);
            return Ok(Some(Told::refusal(NO_KEY)));
        }
        let unconfirmed = || {
            let asked = offer.confirmation.as_ref();
            asked.and_then(|asked| asked.refused(&Said::of(params), given))
        };
        let named = text("accountId");
        let refused = refused(
            offer,
            caller.as_ref(),
            calling.asker,
            (unconfirmed, named),
            Told::refusal,
        );
        if let Some((told, reason)) = refused {
            keep(Outcome::Denied, Some(reason), None);
            return Ok(Some(told));
        }
        if offer.has_key && self.grants.refuse(calling.asker, &offer.name) {
            keep(Outcome::Denied, Some(TOO_OFTEN.into()), Some(Kind::Write));
            return Ok(Some(Told::refusal(TOO_OFTEN)));
        }
        let principal = Principal {
            account: calling.asker.map(|asker| asker.caller.account_id.as_str()),
            actor: calling.asker.map(|asker| asker.caller.user_id.as_str()),
            grant: (calling.asker).and_then(|asker| asker.acting.grant_id.as_deref()),
            address: calling.address,
        };
        let taken = match self.places.take(offer.kind, principal).await {
            Ok(taken) => taken,
            Err(why) => {
                keep(Outcome::Denied, Some(why.into()), Some(offer.kind));
                return Ok(Some(Told::refusal(why)));
            }
        };
        let arguments = given.cloned().unwrap_or_default();
        let ran = self.run(offer, arguments, caller, calling).await;
        let not_made = offer.has_key.then_some(NOT_MADE);
        let ended = ended(ran, called, Told::refusal, not_made).await;
        if let Ok(Some(Ended {
            outcome, reason, ..
        })) = &ended
        {
            keep(*outcome, reason.clone(), None);
        }
        taken.give_back().await;
        ended.map(|ended| ended.map(|ended| ended.told))
    }

    /// `readResource`, as `call` is `callTool`. `named` is what the address names. None is counted.
    pub async fn read(
        &self,
        offer: &Offer,
        uri: &str,
        named: Map<String, Value>,
        calling: Calling<'_>,
    ) -> Result<Option<Told>, Failed> {
        let who = Who::of(calling.asker);
        let content = |mime: &str, text: String| {
            let mut content = Map::new();
            content.insert("uri".into(), uri.into());
            content.insert("mimeType".into(), mime.into());
            content.insert("text".into(), text.into());
            content
        };
        if let Some(Widget {
            html: None, title, ..
        }) = &offer.widget
        {
            let words = format!("{title} resource not found.");
            return Ok(Some(Told::error(-32002, &words)));
        }
        let keep = |outcome, reason| {
            self.audit.keep(Record {
                outcome,
                method: READ,
                tool: None,
                resource: Some(uri.to_owned()),
                who: who.clone(),
                event: offer.event.clone(),
                target: offer.target.clone(),
                reason,
                limit: None,
            });
        };
        let says: fn(&str) -> Told = |words| Told::error(NOT_LET_IN, words);
        let account = named.get("accountId").and_then(Value::as_str);
        let account = account.filter(|account| !account.is_empty());
        let admitted = match self.admits(offer, calling.asker, says).await? {
            Ok(caller) => {
                let named = (|| None, account);
                let refused = refused(offer, caller.as_ref(), calling.asker, named, says);
                refused.map_or(Ok(caller), Err)
            }
            Err(refused) => Err(refused),
        };
        let caller = match admitted {
            Ok(caller) => caller,
            Err((told, reason)) => {
                keep(Outcome::Denied, Some(reason));
                return Ok(Some(told));
            }
        };
        let ended = match &offer.widget {
            Some(Widget {
                html,
                description,
                is_cards,
                ..
            }) => {
                let html = html.as_deref().unwrap_or_default();
                let addresses = Addresses::new(calling.origin, &self.pictures);
                let origins = if *is_cards {
                    addresses.origins()
                } else {
                    vec![]
                };
                let text = if *is_cards {
                    with_origins(html, &origins)
                } else {
                    html.to_owned()
                };
                let mut content = content(WIDGET, text);
                let csp = json!({ "connectDomains": [], "resourceDomains": origins });
                let meta = json!({
                    "ui": { "csp": csp, "prefersBorder": true },
                    "openai/widgetDescription": description,
                });
                content.insert("_meta".into(), meta);
                ended(Ok(content.into()), contents, failure, None).await
            }
            None => {
                let ran = self.run(offer, named, caller, calling).await;
                let ran = ran.map(|value| content(JSON, stringify(&value)).into());
                ended(ran, contents, failure, None).await
            }
        }?;
        Ok(ended.map(|ended| {
            keep(ended.outcome, ended.reason);
            ended.told
        }))
    }

    async fn run(
        &self,
        offer: &Offer,
        arguments: Map<String, Value>,
        caller: Option<Caller>,
        calling: Calling<'_>,
    ) -> Result<Value, Stopped> {
        let native = &self.natives[offer.name.as_str()];
        let call = ToolCall {
            tool: native.tool,
            arguments,
            caller,
            acting: calling.asker.map(|asker| asker.acting.clone()),
            // Nobody else was let in.
            is_operators: offer.boundary.scope == Scope::Operator,
            origin: calling.origin.to_owned(),
            trace: calling.trace,
        };
        let ran = native.runs.clone().run(call).await;
        if let Err(Stopped::Failed(why)) = &ran {
            tracing::error!(
                r#type = "platform-api.native.failed",
                step = "tool",
                tool = offer.name,
                reason = %why,
                "Native API request failed."
            );
        }
        ran
    }
}

/// `CANONICAL_OWNER_UUID_V4`
fn is_key(text: &str) -> bool {
    let is_digit = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    let is_right = |(at, byte): (usize, u8)| match at {
        8 | 13 | 18 | 23 => byte == b'-',
        14 => byte == b'4',
        19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
        _ => is_digit(byte),
    };
    text.len() == 36 && text.bytes().enumerate().all(is_right)
}

/// Why somebody who was admitted may still not call it: `authorizeMcpToolInvocation`,
/// `validateToolAccountOwnership` and `validateResourceAccountOwnership`. The pair is why the call is not
/// confirmed, and the account it names.
fn refused(
    offer: &Offer,
    caller: Option<&Caller>,
    asker: Option<Asker<'_>>,
    (unconfirmed, account): (impl FnOnce() -> Option<String>, Option<&str>),
    says: fn(&str) -> Told,
) -> Option<(Told, String)> {
    let asker = (caller.zip(asker)).map(|(caller, asker)| Asker { caller, ..asker });
    match admission::refused(&offer.boundary, asker) {
        Some(Refused::Told(words)) => return Some((says(&words), words)),
        Some(Refused::Scopes(words, scopes)) => {
            let data = json!({ "missingScopes": scopes });
            let error = json!({ "code": NOT_LET_IN, "message": words, "data": data });
            return Some((Told::Lacking(stringify(&error), scopes), words));
        }
        None => {}
    }
    if let Some(words) = unconfirmed() {
        return Some((says(&words), words));
    }
    let is_theirs = account.is_none_or(|it| caller.is_some_and(|caller| caller.account_id == it));
    (offer.boundary.is_of_an_account && !is_theirs).then(|| {
        let what = if offer.schema.is_null() {
            "resource"
        } else {
            "tool"
        };
        let words = format!("MCP {what} accountId must match the authenticated actor account.");
        (says(&words), words)
    })
}

/// `mcpToolSuccessResult`: the value, and once more as text.
fn called(value: &Value) -> String {
    let told = stringify(value);
    let again = stringify(&Value::String(told.clone()));
    format!(r#"{{"structuredContent":{told},"content":[{{"type":"text","text":{again}}}]}}"#)
}

fn contents(content: &Value) -> String {
    format!(r#"{{"contents":[{}]}}"#, stringify(content))
}

fn failure(words: &str) -> Told {
    Told::error(-32000, words)
}

/// What became of a call that ran: something to tell and to keep, whatever it was. Only one that found no
/// room or no connection, and has left nothing, has neither, nor has one that is None, for the TypeScript API
/// to answer. So what is kept once is never asked of another host as well. `not_made` is what is kept of a
/// change instead of the reason its caller is told.
async fn ended(
    ran: Result<Value, Stopped>,
    tells: impl FnOnce(&Value) -> String,
    refuses: impl FnOnce(&str) -> Told,
    not_made: Option<&str>,
) -> Result<Option<Ended>, Failed> {
    let (told, has_room) = match ran {
        Ok(value) => {
            let told = tells(&value);
            drop(value);
            // On its way out it is there twice for a moment. What was changed is told all the same.
            let has_room = room::makes(2 * told.len()).await.is_ok();
            (Ok(told), has_room)
        }
        Err(stopped) => (Err(stopped), true),
    };
    if (!has_room || room::ran_short()) && room::left_nothing() {
        return Err(Failed("a tool found no room or no connection".into()));
    }
    if matches!(told, Err(Stopped::Relayed)) && not_made.is_none() && room::left_nothing() {
        return Ok(None);
    }
    Ok(Some(match told {
        Ok(told) => Ended {
            told: Told::Result(told),
            outcome: Outcome::Allowed,
            reason: None,
        },
        Err(stopped) => {
            let (words, reason) = match stopped {
                Stopped::Told(words) => (words.clone(), words),
                Stopped::Failed(_) | Stopped::Relayed => (INTERNAL.into(), INTERNAL_REASON.into()),
            };
            Ended {
                told: refuses(&words),
                outcome: Outcome::Failed,
                reason: Some(not_made.map_or(reason, str::to_owned)),
            }
        }
    }))
}

/// `mcpWidgetResourceContent`: the widget with the origins its links and pictures may have.
fn with_origins(html: &str, origins: &[String]) -> String {
    let origins = coerce::encode_uri_component(&stringify(&json!(origins)));
    let named = ORIGINS
        .strip_suffix('"')
        .expect("it ends with an empty text");
    html.replacen(ORIGINS, &format!(r#"{named}{origins}""#), 1)
}

#[cfg(test)]
mod tests {
    use super::{
        super::catalog::{Boundary, Catalog},
        *,
    };
    use chase_sets_api_mounts::{Access, Acting, Answers, Context, Limits, Rule};
    use std::time::Duration;

    #[tokio::test]
    async fn whatever_a_tool_ends_with_there_is_something_to_tell() {
        let long = json!({ "text": "a \"b\"\n\u{e9}", "none": null });
        let ran = ended(Ok(long.clone()), called, Told::refusal, None).await;
        let ran = ran.unwrap().unwrap();
        assert_eq!((ran.outcome, ran.reason), (Outcome::Allowed, None));
        let Told::Result(told) = ran.told else {
            panic!("a call that ran has a result")
        };
        let told: Value = serde_json::from_str(&told).unwrap();
        assert_eq!(told["structuredContent"], long);
        let text = told["content"][0]["text"].as_str().unwrap();
        assert_eq!(serde_json::from_str::<Value>(text).unwrap(), long);

        let failed = Stopped::Failed(Failed("a column is missing".into()));
        for (stopped, words, reason) in [
            (
                Stopped::Told("Item not found.".into()),
                "Item not found.",
                "Item not found.",
            ),
            (failed, INTERNAL, INTERNAL_REASON),
            // Nobody knows here whether it has left nothing.
            (Stopped::Relayed, INTERNAL, INTERNAL_REASON),
        ] {
            let again = match &stopped {
                Stopped::Told(words) => Stopped::Told(words.clone()),
                Stopped::Failed(Failed(why)) => Stopped::Failed(Failed(why.clone())),
                Stopped::Relayed => Stopped::Relayed,
            };
            for (stopped, not_made, reason) in
                [(stopped, None, reason), (again, Some(NOT_MADE), NOT_MADE)]
            {
                let ran = ended(Err(stopped), called, Told::refusal, not_made).await;
                let ran = ran.unwrap().unwrap();
                assert_eq!(ran.told, Told::refusal(words));
                assert_eq!(
                    (ran.outcome, ran.reason.as_deref()),
                    (Outcome::Failed, Some(reason))
                );
            }
        }
    }

    /// Another host is asked only for what has left nothing, whatever the change has come to here.
    #[tokio::test]
    async fn what_may_have_been_stored_is_told_and_kept_here() {
        let sizes = room::Sizes {
            small: 128 * 1024,
            large: 128 * 1024,
            most: 128 * 1024,
            ..room::SIZES
        };
        let rooms = room::Room::new(sizes, Duration::from_millis(1));
        for (has_sent, is_there) in [(false, false), (false, true), (true, false), (true, true)] {
            let (ran, held) = rooms
                .write(async {
                    room::changes_only_databases();
                    if has_sent {
                        room::sends();
                    }
                    let ran = if is_there {
                        Ok(json!("x".repeat(300 * 1024)))
                    } else {
                        assert!(room::makes(300 * 1024).await.is_err());
                        Err(Stopped::Failed(Failed("there is no room".into())))
                    };
                    ended(ran, called, Told::refusal, Some(NOT_MADE)).await
                })
                .await;
            assert_eq!(ran.is_ok(), has_sent);
            assert_eq!(held.left_nothing(), !has_sent);
            let expected = if is_there {
                Outcome::Allowed
            } else {
                Outcome::Failed
            };
            assert!(ran.is_err() || ran.is_ok_and(|ran| ran.unwrap().outcome == expected));
        }
    }

    /// The TypeScript API is asked only for a read, and only if nothing was sent that may be stored.
    #[tokio::test]
    async fn what_only_the_typescript_can_answer_is_left_to_it_unless_something_was_done() {
        let rooms = room::Room::new(room::SIZES, Duration::from_millis(1));
        for (has_sent, not_made) in [
            (false, None),
            (false, Some(NOT_MADE)),
            (true, None),
            (true, Some(NOT_MADE)),
        ] {
            let work = async {
                room::changes_only_databases();
                if has_sent {
                    room::sends();
                }
                ended(Err(Stopped::Relayed), called, Told::refusal, not_made).await
            };
            let (ran, _) = rooms.write(work).await;
            let reason = ran.unwrap().map(|ran| {
                assert_eq!(ran.told, Told::refusal(INTERNAL));
                assert_eq!(ran.outcome, Outcome::Failed);
                ran.reason.unwrap()
            });
            let is_left = !has_sent && not_made.is_none();
            let expected = (!is_left).then(|| not_made.unwrap_or(INTERNAL_REASON));
            assert_eq!(reason.as_deref(), expected);
        }
    }

    #[test]
    fn a_key_is_a_uuid_as_it_is_usually_written() {
        let key = "0f8fad5b-d9cb-469f-a165-70867728950e";
        assert!(is_key(key));
        for other in [
            "",
            "0F8FAD5B-D9CB-469F-A165-70867728950E",
            "0f8fad5b-d9cb-169f-a165-70867728950e",
            "0f8fad5b-d9cb-469f-c165-70867728950e",
            "0f8fad5bd9cb469fa16570867728950e",
            " 0f8fad5b-d9cb-469f-a165-70867728950e",
            "0f8fad5b-d9cb-469f-a165-70867728950g",
        ] {
            assert!(!is_key(other), "{other}");
        }
    }

    #[test]
    fn nobody_names_an_account_that_is_not_theirs() {
        let boundary = |is_of_an_account| Boundary {
            scope: Scope::Account,
            is_read: true,
            is_of_an_account,
            permissions: vec![],
            scopes: vec![],
        };
        let offer = |schema: Value, is_of_an_account| Offer {
            name: "lists.get".into(),
            boundary: boundary(is_of_an_account),
            schema,
            kind: Kind::Read,
            has_key: false,
            confirmation: None,
            event: String::new(),
            target: String::new(),
            widget: None,
        };
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![],
        };
        let acting = Acting {
            membership_id: "mem_1".into(),
            role_key: "account-owner".into(),
            session_id: None,
            withheld: vec![],
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        };
        let asker = Asker {
            caller: &caller,
            acting: &acting,
        };
        let reason = |offer: &Offer, account| {
            let named = (|| None, account);
            refused(offer, Some(&caller), Some(asker), named, Told::refusal).map(|(_, why)| why)
        };
        let (tool, resource) = (offer(json!({}), true), offer(Value::Null, true));
        for (offer, what) in [(&tool, "tool"), (&resource, "resource")] {
            assert_eq!(reason(offer, None), None);
            assert_eq!(reason(offer, Some("acc_1")), None);
            assert_eq!(
                reason(offer, Some("acc_2")).unwrap(),
                format!("MCP {what} accountId must match the authenticated actor account.")
            );
        }
        // Whose account it is does not matter to one that is of none.
        assert_eq!(reason(&offer(json!({}), false), Some("acc_2")), None);
    }

    #[test]
    fn a_widget_is_told_our_origins_once() {
        let html = format!("<meta {ORIGINS}><meta {ORIGINS}>");
        let told = with_origins(&html, &["https://shop.example".into()]);
        let expected =
            r#"name="chase-sets-public-origins" content="%5B%22https%3A%2F%2Fshop.example%22%5D""#;
        assert_eq!(told, format!("<meta {expected}><meta {ORIGINS}>"));
    }

    /// A context's handlers over databases that never answer.
    fn answers(context: &Context) -> Arc<dyn Answers> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let names = context.reads.iter().chain([&context.mount.name]);
        let databases = names.map(|name| (*name, pool.clone())).collect();
        let limits = Arc::new(Limits::new(pool));
        (context.answers)(&Hosted::new(databases, HashMap::new(), limits))
    }

    /// What is offered does what a route here does. A read stores nothing. A change has a key under which its
    /// context makes it once, and what its caller agreed to.
    ///
    /// This looks at the route alone. Whoever adds a tool has to see that its own code does no more than that.
    #[tokio::test]
    async fn whatever_is_offered_can_be_finished_here() {
        /// What compares them with the TypeScript API.
        const COMPARED: [&str; 12] = [
            include_str!("../../../__tests__/native-parity/agent-calls.ts"),
            include_str!("../../../__tests__/native-parity/agent-carts.ts"),
            include_str!("../../../__tests__/native-parity/agent-channels.ts"),
            include_str!("../../../__tests__/native-parity/agent-economics.ts"),
            include_str!("../../../__tests__/native-parity/agent-fulfillment.ts"),
            include_str!("../../../__tests__/native-parity/agent-identity.ts"),
            include_str!("../../../__tests__/native-parity/agent-inventory.ts"),
            include_str!("../../../__tests__/native-parity/agent-marketplace.ts"),
            include_str!("../../../__tests__/native-parity/agent-ordering.ts"),
            include_str!("../../../__tests__/native-parity/agent-pricing.ts"),
            include_str!("../../../__tests__/native-parity/agent-seller-attention.ts"),
            include_str!("../../../__tests__/native-parity/agent-support.ts"),
        ];
        /// What only asks, by a route that is sent a body to say what about.
        const ASKS: [&str; 2] = [
            "inventory.preview-stock-cost",
            "ordering.preview-postage-policy",
        ];
        /// What asks for all that it tells of, as its catalog says, and not for the permission of its route's
        /// context, which no agent can be granted.
        const ASKS_OTHERWISE: [&str; 2] = [
            "channels.get-sale-earnings",
            "marketplace.get-seller-attention-queue",
        ];
        let nowhere = std::path::Path::new("nowhere");
        let catalog = Catalog::new(nowhere, Some(&|_| true));
        let mut names = Vec::new();
        for of in OFFERED {
            let mut contexts = crate::CONTEXTS.iter();
            let context = contexts.find(|it| it.mount.name == of.context).unwrap();
            let answers = answers(context);
            for tool in of.tools {
                let (method, path) = &tool.same_as;
                let mut rules = context.mount.rules.iter();
                let rule = rules.find(|rule| (&rule.method, &rule.path) == (method, path));
                let rule = rule.unwrap_or_else(|| panic!("{} is no route", tool.name));
                // Nobody gets by a tool what the route would refuse them.
                let offer = catalog.offers().find(|offer| offer.name == tool.name);
                let offer = offer.unwrap_or_else(|| panic!("{} is not let in", tool.name));
                let asked = &offer.boundary;
                let is_get = method == Method::GET;
                assert!(!(is_get && ASKS.contains(&tool.name)), "{}", tool.name);
                let is_read = (is_get && !answers.stores(rule)) || ASKS.contains(&tool.name);
                assert_eq!(asked.is_read, is_read, "{} stores or does not", tool.name);
                let asks_one_of =
                    |these: &[&str]| asked.permissions.iter().any(|it| these.contains(&&**it));
                let is_as_strict = |rule: &Rule| match rule.access {
                    Access::Open | Access::Optional => true,
                    Access::SignedIn => asked.scope != Scope::Public,
                    Access::Permission(permission) => asks_one_of(&[permission]),
                    Access::AnyOf(these) => asks_one_of(these),
                    Access::AllOf(these) => these.iter().all(|it| asks_one_of(&[it])),
                };
                assert_ne!(
                    is_as_strict(rule),
                    ASKS_OTHERWISE.contains(&tool.name),
                    "{} asks for less than its route, or for no less",
                    tool.name
                );
                for path in tool.reads_too {
                    let mut rules = context.mount.rules.iter();
                    let read = rules.find(|it| it.method == Method::GET && it.path == *path);
                    let read = read.unwrap_or_else(|| panic!("{path} is no route"));
                    assert!(!answers.stores(read), "{path} stores");
                    assert!(
                        is_as_strict(read),
                        "{} asks for less than {path}",
                        tool.name
                    );
                }
                assert!(!names.contains(&tool.name), "{} is there twice", tool.name);
                names.push(tool.name);
                let said = match tool.name.split_once('{') {
                    Some((start, _)) => format!("`{start}${{"),
                    None => format!("\"{}\"", tool.name),
                };
                let is_compared = COMPARED.iter().any(|it| it.contains(&said));
                assert!(is_compared, "{said} is not compared");
            }
        }
        // Nor does the catalog let in another change, whatever a context would offer.
        for offer in catalog.offers() {
            let is_change = offer.kind == Kind::Write;
            assert!(is_change || offer.kind == Kind::Read, "{}", offer.name);
            assert_eq!(offer.boundary.is_read, !is_change, "{}", offer.name);
            assert_eq!(offer.has_key, is_change, "{}", offer.name);
            assert_eq!(offer.confirmation.is_some(), is_change, "{}", offer.name);
        }
        // Without anything to run there is nothing to call but the widgets.
        let catalog = Catalog::new(nowhere, Some(&|_| false));
        assert!(
            catalog
                .offers()
                .all(|offer| offer.name.starts_with("ui://"))
        );
        assert_eq!(Catalog::new(nowhere, None).offers().count(), 0);
    }
}
