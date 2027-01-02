//! Calls of tools and reads of resources that are answered here: `callTool` and `readResource`. Those of
//! every other tool are left to the TypeScript API before anything is counted or kept.

use super::{
    admission::{self, Asker, Refused, UNAVAILABLE},
    audit::{Audit, Outcome, Record, Who},
    catalog::{Keeper, Offer, Scope, WIDGET, Widget},
    confirmation::Said,
    grants::{self, Grants, TOO_OFTEN},
    kept::{self, Found, Kept, Key},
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
use serde::Deserialize;
use serde_json::{Map, Value, json, value::RawValue};
use std::{collections::HashMap, sync::Arc};

/// What the contexts offer.
pub const OFFERED: &[&Tools] = &[
    &agents::TOOLS,
    &chase_sets_auth_api::agents::TOOLS,
    &chase_sets_auth_api::agents::inviting::TOOLS,
    &chase_sets_catalog_api::agents::TOOLS,
    &chase_sets_catalog_api::agents::changes::TOOLS,
    &chase_sets_catalog_api::agents::many::TOOLS,
    &chase_sets_catalog_api::agents::upkeep::TOOLS,
    &chase_sets_catalog_promotions_api::agents::TOOLS,
    &chase_sets_catalog_providers_api::agents::TOOLS,
    &chase_sets_catalog_providers_api::agents::syncs::TOOLS,
    &chase_sets_channels_api::agents::TOOLS,
    &chase_sets_checkout_api::agents::SESSION_TOOLS,
    &chase_sets_checkout_api::agents::TOOLS,
    &chase_sets_fulfillment_api::agent_changes::TOOLS,
    &chase_sets_fulfillment_api::agent_shipments::TOOLS,
    &chase_sets_fulfillment_api::agents::TOOLS,
    &chase_sets_identity_api::agents::TOOLS,
    &chase_sets_identity_api::agents::changes::TOOLS,
    &chase_sets_inventory_api::agent_changes::TOOLS,
    &chase_sets_inventory_api::agents::TOOLS,
    &chase_sets_marketplace_api::agents::TOOLS,
    &chase_sets_marketplace_api::agents::changes::TOOLS,
    &chase_sets_ordering_api::agent_changes::TOOLS,
    &chase_sets_ordering_api::agent_reads::TOOLS,
    &chase_sets_payments_api::agents::TOOLS,
    &chase_sets_platform_control_api::agents::TOOLS,
    &chase_sets_platform_operations_api::agents::TOOLS,
    &chase_sets_pricing_api::agents::TOOLS,
    &chase_sets_seller_desk_api::agents::TOOLS,
    &chase_sets_settlement_api::agents::TOOLS,
];

/// What is said of arguments that do not fit, before each thing that does not.
pub const INVALID: &str = "Invalid MCP tool arguments.";
/// `internalErrorResponse`
const INTERNAL: &str = "Internal server error.";
const INTERNAL_REASON: &str = "internal-error";
/// What is kept of a call that was answered from what an earlier one with its key came to.
const AGAIN: &str = "idempotency-replay";
/// What is said of a provider's failure where a tool has no better words: `describeMcpFailure`.
const PROVIDER: &str = "An outside provider couldn't complete this request. Try again later.";
const PROVIDER_REASON: &str = "provider-error";
/// What is said instead, whatever words the tool has, where the provider may have made the change.
const UNCONFIRMED: &str = "An outside provider didn't confirm this request.";
/// All that is kept of a change that its context refused, which tells its caller more.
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
    /// The enabled contexts. Another one's tools are not even built, since its databases may not be here.
    contexts: Vec<&'static str>,
    /// The routes of the enabled contexts that are answered here.
    routes: Vec<(Method, &'static str)>,
    /// None where neither a call can be counted nor what became of it be kept.
    streams: Option<Streams>,
}

impl Here {
    pub fn new(ownership: &Ownership, streams: Option<&Streams>) -> Self {
        let contexts = ownership.contexts().iter();
        Self {
            contexts: contexts.map(|context| context.mount.name).collect(),
            routes: ownership
                .answered()
                .map(|rule| (rule.method.clone(), rule.path))
                .collect(),
            streams: streams.cloned(),
        }
    }

    pub fn streams(&self) -> Option<Streams> {
        self.streams.clone()
    }

    fn answers(&self, tool: &Tool) -> bool {
        let mut reads = tool.reads_too.iter().map(|path| (Method::GET, *path));
        self.routes.contains(&tool.same_as) && reads.all(|route| self.routes.contains(&route))
    }

    /// Those of a context that may be answered here.
    fn offers(&self, of: &'static Tools) -> impl Iterator<Item = &'static Tool> {
        let is_enabled = self.contexts.contains(&of.context);
        let tools = of.tools.iter().filter(move |_| is_enabled);
        tools.filter(move |tool| self.answers(tool))
    }

    /// The same with all that it changes, once there is something that runs it.
    fn runs(&self, tool: &Tool, runs: &dyn Runs) -> bool {
        let makes_too = runs.makes_too(tool);
        let has = |routes: &[(Method, &str)]| routes.iter().all(|it| self.routes.contains(it));
        self.answers(tool) && makes_too.is_some_and(has)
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
    kept: Kept,
    audit: Audit,
    pictures: [Option<String>; 2],
    is_slow: bool,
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

    fn refusal(words: &str) -> Self {
        Self::Result(refusal(words))
    }
}

/// `mcpToolErrorResult`
pub fn refusal(words: &str) -> String {
    let content = json!([{ "type": "text", "text": words }]);
    stringify(&json!({ "isError": true, "content": content }))
}

/// Whom a call is run for. Why somebody is not let in is what they are told, and what is kept.
type Admitted = Result<Option<Caller>, (Told, String)>;

/// How a call ended: what its caller is told, and what is kept of it.
#[derive(Debug, Eq, PartialEq)]
struct Ended {
    told: Told,
    outcome: Outcome,
    reason: Option<String>,
    /// Whether it is known what became of a change. Not after a failure here, which may have come after it.
    is_known: bool,
}

impl Calls {
    /// None where this host can answer no call at all.
    pub fn new(hosted: &Hosted) -> Option<Self> {
        let here = hosted.shared(Here::default);
        let streams = here.streams.clone()?;
        let mut natives = HashMap::new();
        let mut is_slow = false;
        for of in OFFERED {
            let mut answered = here.offers(of).peekable();
            if answered.peek().is_none() {
                continue;
            }
            let runs = (of.runs)(hosted);
            for tool in answered.filter(|tool| here.runs(tool, &*runs)) {
                let runs = runs.clone();
                is_slow = is_slow || runs.is_slow();
                natives.insert(tool.name, Native { tool, runs });
            }
        }
        let most = super::Most::read(|name| hosted.setting(name));
        let rule = grants::rule(|name| hosted.setting(name));
        Some(Self {
            identity: hosted.database(crate::config::IDENTITY),
            natives,
            audit: Audit::new(streams.clone()),
            kept: Kept(streams.database().clone()),
            places: Places {
                streams,
                most: most.expect("the host does not start with others"),
            },
            grants: Grants::new(rule.expect("the host does not start with others")),
            pictures: PICTURES.map(|name| hosted.setting(name).map(str::to_owned)),
            is_slow,
        })
    }

    /// Whether a tool that may be called here takes longer than others.
    pub fn is_slow(&self) -> bool {
        self.is_slow
    }

    pub fn has(&self, name: &str) -> bool {
        self.natives.contains_key(name)
    }

    /// What is answered on this host, and what contexts offer but this host leaves to the TypeScript API.
    pub fn names_in(hosted: &Hosted) -> [Vec<&'static str>; 2] {
        let calls = Self::new(hosted);
        let tools = OFFERED.iter().flat_map(|of| of.tools);
        let mut names: Vec<_> = tools.map(|tool| tool.name).collect();
        names.sort_unstable();
        let is_answered = |name: &&'static str| calls.as_ref().is_some_and(|it| it.has(name));
        let (answered, left) = names.into_iter().partition(is_answered);
        [answered, left]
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
        if offer.keeper == Some(Keeper::Owner) && !text(KEY).is_some_and(is_key) {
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
        let unkeyed = offer.keeper.and_then(|_| kept::refused(text(KEY)));
        if let Some(why) = unkeyed {
            keep(Outcome::Denied, Some(why.into()), None);
            return Ok(Some(Told::refusal(why)));
        }
        if offer.keeper.is_some() && self.grants.refuse(calling.asker, &offer.name) {
            keep(Outcome::Denied, Some(TOO_OFTEN.into()), Some(Kind::Write));
            return Ok(Some(Told::refusal(TOO_OFTEN)));
        }
        let arguments = given.cloned().unwrap_or_default();
        let mut call = self.for_context(offer, arguments, caller, calling.clone());
        let admitted = self.native(offer).runs.admit(&call).await;
        if let Err(stopped) = logged(offer, admitted) {
            if room::ran_short() {
                return Err(Failed("a change could not be looked at".into()));
            }
            if stopped == Stopped::Relayed && room::left_nothing() {
                return Ok(None);
            }
            let (words, reason) = described(stopped);
            keep(Outcome::Denied, Some(reason), None);
            return Ok(Some(Told::refusal(&words)));
        }
        let key = (offer.keeper == Some(Keeper::Platform))
            .then(|| Key::new(&offer.name, &call.arguments, call.caller.as_ref()));
        let answers_once = call.tool.answers_once;
        if let Some(key) = &key {
            let refused = match self.kept.reserve(key).await? {
                Found::Free => None,
                Found::Answered(answer) => match result_in(&answer) {
                    Some(result) if answers_once && kept::succeeded(&result) => {
                        call.is_repeat = true;
                        None
                    }
                    Some(result) => {
                        keep(Outcome::Allowed, Some(AGAIN.into()), None);
                        return Ok(Some(Told::Result(result)));
                    }
                    None => Some(kept::UNKNOWN),
                },
                Found::InProgress => return Ok(Some(Told::refusal(kept::IN_PROGRESS))),
                Found::Conflict => Some(kept::OTHER_ARGUMENTS),
                Found::Unknown => Some(kept::UNKNOWN),
                Found::TooOld => Some(kept::TOO_OLD),
            };
            if let Some(why) = refused {
                keep(Outcome::Denied, Some(why.into()), None);
                return Ok(Some(Told::refusal(why)));
            }
        }
        // What a repetition comes to changes nothing about its key.
        let (key, keeper) = if call.is_repeat {
            (None, None)
        } else {
            (key, offer.keeper)
        };
        let principal = Principal {
            account: calling.asker.map(|asker| asker.caller.account_id.as_str()),
            actor: calling.asker.map(|asker| asker.caller.user_id.as_str()),
            grant: (calling.asker).and_then(|asker| asker.acting.grant_id.as_deref()),
            address: calling.address,
            ..Principal::default()
        };
        let taken = match self.places.take(offer.kind, principal).await {
            Ok(taken) => taken,
            Err(why) => {
                if let Some(key) = &key {
                    self.kept.free(key).await?;
                }
                keep(Outcome::Denied, Some(why.into()), Some(offer.kind));
                return Ok(Some(Told::refusal(why)));
            }
        };
        let ran = self.run(offer, call).await;
        let ended = ended(ran, called, Told::refusal, keeper).await;
        if let Ok(Some(ended)) = &ended {
            if let (Some(key), true, Told::Result(told)) = (&key, ended.is_known, &ended.told) {
                let is_good_once = answers_once && ended.outcome == Outcome::Allowed;
                let told = if is_good_once { &*kept::NOT_KEPT } else { told };
                let answer = format!(r#"{{"jsonrpc":"2.0","id":null,"result":{told}}}"#);
                self.kept.complete(&offer.name, key, &answer).await;
            }
            keep(ended.outcome, ended.reason.clone(), None);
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
                let addresses = is_cards.then(|| Addresses::new(calling.origin, &self.pictures));
                let page = page(uri, html, description, addresses);
                ended(Ok(page), contents, failure, None).await
            }
            None => {
                let call = self.for_context(offer, named, caller, calling);
                let ran = self.run(offer, call).await;
                let ran = ran.map(|value| content(JSON, stringify(&value)).into());
                ended(ran, contents, failure, None).await
            }
        }?;
        Ok(ended.map(|ended| {
            keep(ended.outcome, ended.reason);
            ended.told
        }))
    }

    fn native(&self, offer: &Offer) -> &Native {
        &self.natives[offer.name.as_str()]
    }

    fn for_context(
        &self,
        offer: &Offer,
        arguments: Map<String, Value>,
        caller: Option<Caller>,
        calling: Calling<'_>,
    ) -> ToolCall {
        ToolCall {
            tool: self.native(offer).tool,
            arguments,
            caller,
            acting: calling.asker.map(|asker| asker.acting.clone()),
            // Nobody else was let in.
            is_operators: offer.boundary.scope == Scope::Operator,
            is_repeat: false,
            origin: calling.origin.to_owned(),
            address: calling.address.map(str::to_owned),
            trace: calling.trace,
        }
    }

    async fn run(&self, offer: &Offer, call: ToolCall) -> Result<Value, Stopped> {
        logged(offer, self.native(offer).runs.clone().run(call).await)
    }
}

/// What a call came to, in the answer that was kept of it.
fn result_in(answer: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Answer<'a> {
        #[serde(borrow)]
        result: &'a RawValue,
    }
    let answer: Answer<'_> = serde_json::from_str(answer).ok()?;
    Some(answer.result.get().to_owned())
}

fn logged<T>(offer: &Offer, ran: Result<T, Stopped>) -> Result<T, Stopped> {
    if let Err(Stopped::Failed(why) | Stopped::Provider { why, .. }) = &ran {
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

/// `describeMcpFailure`: what the caller is told, and what is kept.
fn described(stopped: Stopped) -> (String, String) {
    match stopped {
        Stopped::Told(words) => (words.clone(), words),
        Stopped::Failed(_) | Stopped::Relayed => (INTERNAL.into(), INTERNAL_REASON.into()),
        Stopped::Provider { words, .. } => {
            (words.unwrap_or(PROVIDER).into(), PROVIDER_REASON.into())
        }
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
/// to answer. So what is kept once is never asked of another host as well. `keeper` is whose it is to make a
/// change once.
async fn ended(
    ran: Result<Value, Stopped>,
    tells: impl FnOnce(&Value) -> String,
    refuses: impl FnOnce(&str) -> Told,
    keeper: Option<Keeper>,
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
    if matches!(told, Err(Stopped::Relayed)) && keeper.is_none() && room::left_nothing() {
        return Ok(None);
    }
    Ok(Some(match told {
        Ok(told) => Ended {
            told: Told::Result(told),
            outcome: Outcome::Allowed,
            reason: None,
            is_known: true,
        },
        Err(stopped) => {
            // What was done is left open by a failure here and by a provider that gave no clear answer.
            let is_known = !stopped.is_unknown();
            let is_providers = matches!(stopped, Stopped::Provider { .. });
            let is_refused = matches!(stopped, Stopped::Told(_));
            let (words, reason) = described(stopped);
            let (words, reason) = match keeper {
                None => (words, reason),
                Some(Keeper::Owner) if is_refused => (words, NOT_MADE.into()),
                Some(Keeper::Owner) => (words, reason),
                Some(Keeper::Platform) if is_known => (words, reason),
                Some(Keeper::Platform) => {
                    let words = if is_providers {
                        UNCONFIRMED
                    } else {
                        words.as_str()
                    };
                    (format!("{words} {}", kept::UNKNOWN), reason)
                }
            };
            Ended {
                told: refuses(&words),
                outcome: Outcome::Failed,
                reason: Some(reason),
                is_known,
            }
        }
    }))
}

/// `mcpWidgetResourceContent`. `addresses` are those of the shop, for a widget that links to items.
pub fn page(uri: &str, html: &str, description: &str, addresses: Option<Addresses>) -> Value {
    let origins = addresses.map(Addresses::origins);
    let text = match &origins {
        Some(origins) => with_origins(html, origins),
        None => html.to_owned(),
    };
    let csp = json!({ "connectDomains": [], "resourceDomains": origins.unwrap_or_default() });
    json!({
        "uri": uri,
        "mimeType": WIDGET,
        "text": text,
        "_meta": {
            "ui": { "csp": csp, "prefersBorder": true },
            "openai/widgetDescription": description,
        },
    })
}

/// The widget with the origins its links and pictures may have.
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
    use chase_sets_api_mounts::{Access, Acting, Context, Limits, Rule};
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
        let provider = |words, is_unclear| Stopped::Provider {
            words,
            is_unclear,
            why: Failed("status 500".into()),
        };
        for (stopped, words, reason) in [
            (
                Stopped::Told("Item not found.".into()),
                "Item not found.",
                "Item not found.",
            ),
            (failed, INTERNAL, INTERNAL_REASON),
            (provider(None, false), PROVIDER, PROVIDER_REASON),
            (provider(None, true), PROVIDER, PROVIDER_REASON),
            // Nobody knows here whether it has left nothing.
            (Stopped::Relayed, INTERNAL, INTERNAL_REASON),
            (
                provider(Some("Start again."), false),
                "Start again.",
                PROVIDER_REASON,
            ),
            (
                provider(Some("Start again."), true),
                "Start again.",
                PROVIDER_REASON,
            ),
        ] {
            let (is_known, of_provider) = match &stopped {
                Stopped::Told(_) => (true, false),
                Stopped::Failed(_) | Stopped::Relayed => (false, false),
                Stopped::Provider { is_unclear, .. } => (!is_unclear, true),
            };
            let again = || match &stopped {
                Stopped::Told(words) => Stopped::Told(words.clone()),
                Stopped::Failed(Failed(why)) => Stopped::Failed(Failed(why.clone())),
                Stopped::Relayed => Stopped::Relayed,
                Stopped::Provider {
                    words, is_unclear, ..
                } => provider(*words, *is_unclear),
            };
            // Whoever may have changed something by a key the host keeps is told where that leaves them.
            let why = if of_provider { UNCONFIRMED } else { words };
            let unsure = format!("{why} {}", kept::UNKNOWN);
            let of_platform = if is_known { words } else { &unsure };
            let of_owner = if let Stopped::Told(_) = stopped {
                NOT_MADE
            } else {
                reason
            };
            for (keeper, words, reason) in [
                (None, words, reason),
                (Some(Keeper::Owner), words, of_owner),
                (Some(Keeper::Platform), of_platform, reason),
            ] {
                let ran = ended(Err(again()), called, Told::refusal, keeper).await;
                let ran = ran.unwrap().unwrap();
                assert_eq!(ran.told, Told::refusal(words));
                assert_eq!(
                    (ran.outcome, ran.reason.as_deref(), ran.is_known),
                    (Outcome::Failed, Some(reason), is_known)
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
                    ended(ran, called, Told::refusal, Some(Keeper::Platform)).await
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
        for (has_sent, keeper) in [
            (false, None),
            (false, Some(Keeper::Owner)),
            (true, None),
            (true, Some(Keeper::Owner)),
        ] {
            let work = async {
                room::changes_only_databases();
                if has_sent {
                    room::sends();
                }
                ended(Err(Stopped::Relayed), called, Told::refusal, keeper).await
            };
            let (ran, _) = rooms.write(work).await;
            let reason = ran.unwrap().map(|ran| {
                assert_eq!(ran.told, Told::refusal(INTERNAL));
                assert_eq!(ran.outcome, Outcome::Failed);
                ran.reason.unwrap()
            });
            let is_left = !has_sent && keeper.is_none();
            let expected = (!is_left).then_some(INTERNAL_REASON);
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
            keeper: None,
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

    /// What a context's handlers are made of, with databases that never answer and an account at the carrier.
    fn nowhere(context: &Context) -> Hosted {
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
        let settings = [
            ("EASYPOST_API_KEY", "nobody"),
            ("SCRYDEX_API_KEY", "nobody"),
            ("SCRYDEX_TEAM_ID", "nobody"),
            ("DEPLOYMENT_ENVIRONMENT", "staging"),
        ];
        let settings = settings
            .map(|(name, value)| (name, value.to_owned()))
            .into();
        Hosted::new(databases, settings, limits)
    }

    /// The route that a tool of a context names. A change may be one of another context.
    fn the_rule(own: &Context, method: &Method, path: &str) -> &'static Rule {
        let rules = move |of: &'static Context| {
            let rules = of.mount.rules.iter();
            rules.filter(move |it| (&it.method, it.path) == (method, path))
        };
        let (own, others): (Vec<_>, Vec<_>) = crate::CONTEXTS
            .iter()
            .copied()
            .partition(|of| of.mount.name == own.mount.name);
        let mut found: Vec<_> = own.into_iter().flat_map(rules).collect();
        if found.is_empty() && method != Method::GET {
            found = others.into_iter().flat_map(rules).collect();
        }
        assert_eq!(found.len(), 1, "{method} {path} is not one route");
        found[0]
    }

    /// With the route of either context left to the TypeScript API, so is the whole tool.
    #[tokio::test]
    async fn a_tool_of_two_contexts_needs_the_routes_of_both() {
        let inviting = &chase_sets_auth_api::agents::inviting::TOOLS;
        let context = crate::CONTEXTS
            .iter()
            .find(|it| it.mount.name == inviting.context);
        let runs = (inviting.runs)(&nowhere(context.unwrap()));
        for tool in inviting.tools {
            let all: Vec<_> = [tool.same_as.clone()]
                .into_iter()
                .chain(runs.makes_too(tool).unwrap().iter().cloned())
                .collect();
            let has = |routes: Vec<_>| {
                let here = Here {
                    routes,
                    ..Here::default()
                };
                here.runs(tool, &*runs)
            };
            assert!(has(all.clone()), "{}", tool.name);
            assert_eq!(all.len(), 2);
            for left in 0..all.len() {
                let mut some = all.clone();
                some.remove(left);
                assert!(!has(some), "{}", tool.name);
            }
        }
    }

    /// Its route may be another context's, which alone is not enough to build it.
    #[test]
    fn nothing_is_offered_by_a_context_that_is_not_enabled() {
        let inviting = &chase_sets_auth_api::agents::inviting::TOOLS;
        for (context, offered) in [("identity", 0), (inviting.context, inviting.tools.len())] {
            let here = Here {
                contexts: vec![context],
                routes: inviting.tools.iter().map(|it| it.same_as.clone()).collect(),
                streams: None,
            };
            assert_eq!(here.offers(inviting).count(), offered, "{context}");
        }
    }

    /// What is offered does what a route here does. A read stores nothing. A change has a key under which its
    /// context or the host makes it once, and what its caller agreed to.
    ///
    /// This looks at the route alone. Whoever adds a tool has to see that its own code does no more than that.
    #[tokio::test]
    async fn whatever_is_offered_can_be_finished_here() {
        /// What compares them with the TypeScript API.
        const COMPARED: [&str; 33] = [
            include_str!("../../../__tests__/native-parity/agent-calls.ts"),
            include_str!("../../../__tests__/native-parity/agent-carts.ts"),
            include_str!("../../../__tests__/native-parity/agent-catalog-bulk.ts"),
            include_str!("../../../__tests__/native-parity/agent-catalog-changes.ts"),
            include_str!("../../../__tests__/native-parity/agent-catalog-providers.ts"),
            include_str!("../../../__tests__/native-parity/agent-catalog-references.ts"),
            include_str!("../../../__tests__/native-parity/agent-catalog-scopes.ts"),
            include_str!("../../../__tests__/native-parity/agent-catalog-upkeep.ts"),
            include_str!("../../../__tests__/native-parity/agent-catalog.ts"),
            include_str!("../../../__tests__/native-parity/agent-channels.ts"),
            include_str!("../../../__tests__/native-parity/agent-checkout-sessions.ts"),
            include_str!("../../../__tests__/native-parity/agent-economics.ts"),
            include_str!("../../../__tests__/native-parity/agent-fulfillment.ts"),
            include_str!("../../../__tests__/native-parity/agent-fulfillment-changes.ts"),
            include_str!("../../../__tests__/native-parity/agent-identity.ts"),
            include_str!("../../../__tests__/native-parity/agent-identity-changes.ts"),
            include_str!("../../../__tests__/native-parity/agent-kept-keys.ts"),
            include_str!("../../../__tests__/native-parity/agent-inventory.ts"),
            include_str!("../../../__tests__/native-parity/agent-inventory-changes.ts"),
            include_str!("../../../__tests__/native-parity/agent-invitations.ts"),
            include_str!("../../../__tests__/native-parity/agent-marketplace-changes.ts"),
            include_str!("../../../__tests__/native-parity/agent-marketplace.ts"),
            include_str!("../../../__tests__/native-parity/agent-money-at-stripe.ts"),
            include_str!("../../../__tests__/native-parity/agent-money-changes.ts"),
            include_str!("../../../__tests__/native-parity/agent-money.ts"),
            include_str!("../../../__tests__/native-parity/agent-ordering-changes.ts"),
            include_str!("../../../__tests__/native-parity/agent-ordering.ts"),
            include_str!("../../../__tests__/native-parity/agent-payment-methods.ts"),
            include_str!("../../../__tests__/native-parity/agent-pricing.ts"),
            include_str!("../../../__tests__/native-parity/agent-seller-attention.ts"),
            include_str!("../../../__tests__/native-parity/agent-sessions.ts"),
            include_str!("../../../__tests__/native-parity/agent-shipment-changes.ts"),
            include_str!("../../../__tests__/native-parity/agent-support.ts"),
        ];
        /// Asked for as often as an agent likes, as a read is, and what came of it is stored once.
        const POLLED: [&str; 1] = ["payments.confirm-payment-method-setup"];
        /// What only asks, by a route that is sent a body to say what about.
        const ASKS: [&str; 9] = [
            "catalog.preview-bulk-blueprint-lifecycle",
            "catalog.preview-bulk-catalog-item-edit",
            "catalog.preview-bulk-catalog-item-lifecycle",
            "catalog.preview-bulk-category-lifecycle",
            "catalog.preview-bulk-publish-catalog-items",
            "catalog.preview-product-measure-profile",
            "catalog.preview-scope-sync-batch",
            "inventory.preview-stock-cost",
            "ordering.preview-postage-policy",
        ];
        /// What asks for all that it tells of, as its catalog says, and not for the permission of its route's
        /// context, which no agent can be granted.
        const ASKS_OTHERWISE: [&str; 2] = [
            "channels.get-sale-earnings",
            "marketplace.get-seller-attention-queue",
        ];
        /// What a change looks up for itself, for whoever may make it, by a route for those who may only look.
        const SOLD: &str = "/api/marketplace/account/sales/shipments/{id}";
        const LOOKS_UP: [(&str, &str); 7] = [
            (
                "inventory.create-import-batch",
                "/api/inventory/storage-locations",
            ),
            ("fulfillment.advance-shipment", SOLD),
            ("fulfillment.cancel-shipment", SOLD),
            ("fulfillment.dispatch-shipment", SOLD),
            ("fulfillment.purchase-label", SOLD),
            ("fulfillment.raise-shipment-exception", SOLD),
            ("fulfillment.void-label", SOLD),
        ];
        let no_pages = std::path::Path::new("nowhere");
        let catalog = Catalog::new(no_pages, Some(&|_| true));
        let mut names = Vec::new();
        for of in OFFERED {
            let mut contexts = crate::CONTEXTS.iter();
            let context = contexts.find(|it| it.mount.name == of.context).unwrap();
            let hosted = nowhere(context);
            let answers = (context.answers)(&hosted);
            let runs = (of.runs)(&hosted);
            for tool in of.tools {
                let (method, path) = &tool.same_as;
                let rule = the_rule(context, method, path);
                // Nobody gets by a tool what the route would refuse them.
                let offer = catalog.offers().find(|offer| offer.name == tool.name);
                let offer = offer.unwrap_or_else(|| panic!("{} is not let in", tool.name));
                let asked = &offer.boundary;
                let is_get = method == Method::GET;
                assert!(!(is_get && ASKS.contains(&tool.name)), "{}", tool.name);
                let is_read = is_get && !answers.stores(rule);
                let is_read = is_read || ASKS.contains(&tool.name) || POLLED.contains(&tool.name);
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
                    assert_ne!(
                        is_as_strict(read),
                        LOOKS_UP.contains(&(tool.name, *path)),
                        "{} asks for less than {path}, or for no less",
                        tool.name
                    );
                }
                let makes_too = runs.makes_too(tool);
                for (method, path) in
                    makes_too.unwrap_or_else(|| panic!("{} lacks something", tool.name))
                {
                    let made = the_rule(context, method, path);
                    assert!(!asked.is_read, "{} changes something", tool.name);
                    assert!(
                        is_as_strict(made),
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
            assert_eq!(offer.keeper.is_some(), is_change, "{}", offer.name);
            assert_eq!(offer.confirmation.is_some(), is_change, "{}", offer.name);
        }
        // Without anything to run there is nothing to call but the widgets.
        let catalog = Catalog::new(no_pages, Some(&|_| false));
        assert!(
            catalog
                .offers()
                .all(|offer| offer.name.starts_with("ui://"))
        );
        assert_eq!(Catalog::new(no_pages, None).offers().count(), 0);
    }
}
