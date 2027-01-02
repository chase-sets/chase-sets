//! What agents can call at `/mcp`, as a context offers it. Who may, how often, and what is kept of it is
//! the host's to know, which finds the tools by these lists.

use crate::{Acting, Answer, Caller, Failed, Hosted, Query, coerce};
use chase_sets_event_store::Trace;
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Map, Value};
use std::{pin::Pin, sync::Arc};

/// The argument that names whose something is.
const ACCOUNT: &str = "accountId";
/// What a caller without an account is told.
const NO_ACCOUNT: &str = "An account-scoped actor is required.";

/// `Number.MAX_SAFE_INTEGER`
const SAFE: f64 = 9_007_199_254_740_991.0;

/// The argument a change is made once under.
pub const KEY: &str = "idempotencyKey";

/// The tools and resources of a context that this host can answer.
#[derive(Debug)]
pub struct Tools {
    /// The context, as its [`crate::Mount`] names it.
    pub context: &'static str,
    pub tools: &'static [Tool],
    pub runs: fn(&Hosted) -> Arc<dyn Runs>,
}

#[derive(Debug)]
pub struct Tool {
    /// As the catalog of tools has it: `lists.add-line`, or the template of a resource's address.
    pub name: &'static str,
    /// The route that does the same. Where that one is left to the TypeScript API, the tool is too.
    pub same_as: (Method, &'static str),
    /// `repeat`: whether its answer is good only once or for minutes, as a link to a hosted page is. The host keeps
    /// no such answer. A repetition of a call that succeeded runs the tool again, with [`ToolCall::is_repeat`].
    pub answers_once: bool,
    /// The other `GET` routes whose reads it tells. It is left to the TypeScript API with any of them too.
    pub reads_too: &'static [&'static str],
}

/// A call the host has let in.
#[derive(Debug)]
pub struct ToolCall {
    pub tool: &'static Tool,
    /// They fit what the catalog says of the tool. For a resource, what its address names.
    pub arguments: Map<String, Value>,
    pub caller: Option<Caller>,
    pub acting: Option<Acting>,
    /// Whether Identity says that the caller operates the platform, which the host asks for an operators' tool.
    pub is_operators: bool,
    /// Whether the change was made already under this key. The tool then makes the answer anew, and changes nothing
    /// else.
    pub is_repeat: bool,
    /// The origin the caller used.
    pub origin: String,
    /// Where the caller is, if the proxy in front says so, for a limit that counts by it. It is not to be logged or
    /// told.
    pub address: Option<String>,
    pub trace: Option<Trace>,
}

impl ToolCall {
    /// `actsAsPlatformAdmin`: who operates the platform, and besides a person whose role is that.
    pub fn is_admins(&self) -> bool {
        let acting = self.acting.as_ref();
        self.is_operators || acting.is_some_and(Acting::is_platform_admin)
    }

    /// `readMcpStringArgument`
    pub fn text(&self, name: &str) -> Option<String> {
        let text = js::trim(self.arguments.get(name)?.as_str()?);
        (!text.is_empty()).then(|| text.to_owned())
    }

    /// The id its caller made up for a change, so that it is made once: a UUID, as the host has seen, where the
    /// context keeps the keys.
    pub fn key(&self) -> &str {
        let key = self.arguments.get(KEY).and_then(Value::as_str);
        key.unwrap_or_default()
    }

    /// `readMcpTypedIdArgument`: an id, of which only the kind is looked at.
    pub fn id(&self, name: &str, kind: &str) -> Result<String, Stopped> {
        id_of(self.text(name), name, kind)
    }

    /// `readOptionalMcpTypedIdArgument`
    pub fn id_if_any(&self, name: &str, kind: &str) -> Result<Option<String>, Stopped> {
        let id = self.text(name);
        id.map(|id| id_of(Some(id), name, kind)).transpose()
    }

    /// `ensureMcpActorAccount`: the account of the caller, which the call has to name.
    pub fn own_account(&self) -> Result<String, Stopped> {
        let caller = self
            .caller
            .as_ref()
            .map(|caller| caller.account_id.as_str());
        let account = caller.filter(|account| !account.is_empty());
        let account = account.ok_or_else(|| Stopped::told(NO_ACCOUNT))?;
        let named = self.text(ACCOUNT);
        let named = named.ok_or_else(|| Stopped::Told(format!("{ACCOUNT} is required.")))?;
        let named = id_of(Some(named), ACCOUNT, "acc")?;
        if named != account {
            let words = format!("{ACCOUNT} must match the authenticated actor account.");
            return Err(Stopped::Told(words));
        }
        Ok(named)
    }

    /// The page a list is asked for, and what `more` narrows it to, as its route is asked. This is for tools that
    /// take a limit above zero, `usual` without one, and an offset of zero or more. What is above every
    /// number that is counted one by one is asked for as the last of those.
    pub fn asked(&self, usual: u32, more: &[(&str, &str)]) -> Result<Query, Stopped> {
        let number = |name: &str, least, usual, kind| match self.whole(name, least) {
            Ok(number) => Ok(number.unwrap_or(usual).min(SAFE)),
            Err(NotWhole) => Err(Stopped::Told(format!("{name} must be a {kind} integer."))),
        };
        let limit = number("limit", 1.0, usual.into(), "positive")?;
        let offset = number("offset", 0.0, 0.0, "non-negative")?;
        let mut asked = format!("limit={limit}&offset={offset}");
        for (name, value) in more {
            asked += &format!("&{name}={}", coerce::encode_uri_component(value));
        }
        Ok(Query::parse(Some(&asked)))
    }

    /// A whole number of at least `least`. What is not there, or says nothing, is None.
    pub fn whole(&self, name: &str, least: f64) -> Result<Option<f64>, NotWhole> {
        let number = match self.arguments.get(name) {
            None | Some(Value::Null) => return Ok(None),
            Some(Value::String(text)) if text.is_empty() => return Ok(None),
            Some(Value::String(text)) => coerce::number_of(text),
            Some(value) => value.as_f64().unwrap_or(f64::NAN),
        };
        let is_whole = number.is_finite() && number.fract() == 0.0 && number >= least;
        is_whole.then_some(Some(number)).ok_or(NotWhole)
    }
}

/// `parseTypedIdBoundary`: `name` is what its caller calls it.
pub fn id_of(id: Option<String>, name: &str, kind: &str) -> Result<String, Stopped> {
    let is_of_kind = |id: &String| {
        let rest = id.strip_prefix(kind);
        rest.is_some_and(|rest| rest.starts_with('_'))
    };
    let id = id.filter(is_of_kind);
    id.ok_or_else(|| Stopped::Told(format!("{name} must start with {kind}_.")))
}

#[derive(Debug, Eq, PartialEq)]
pub struct NotWhole;

/// Why a call came to nothing.
#[derive(Debug, Eq, PartialEq)]
pub enum Stopped {
    /// The caller is told these words, and they are kept as the reason.
    Told(String),
    /// The caller is told that something failed here, and only the log says what.
    Failed(Failed),
    /// Only the TypeScript API can answer, which is asked instead. This is for tools that change nothing, and for
    /// [`Runs::admit`]: a change that has begun, or a call that sent something that may be stored, has failed here.
    Relayed,
    /// A provider failed. The caller is told these words, or that it did where there are none, and only the log says how.
    /// What is logged has none of the provider's own words, which can hold a secret or a buyer's details.
    Provider {
        words: Option<&'static str>,
        /// Whether it may have done what it was asked, since it did not clearly refuse: `isProviderOutcomeUnknown`.
        is_unclear: bool,
        why: Failed,
    },
}

impl Stopped {
    pub fn told(words: &str) -> Self {
        Self::Told(words.to_owned())
    }

    /// Whether nobody knows if the call changed something. Then its key never runs it again.
    pub fn is_unknown(&self) -> bool {
        match self {
            Self::Told(_) => false,
            Self::Failed(_) | Self::Relayed => true,
            Self::Provider { is_unclear, .. } => *is_unclear,
        }
    }

    /// What a route answers, for an agent, who is refused in the same words. What failed there failed here, and so did
    /// what may be stored although it was refused: a refusal is kept under the key of its call.
    pub fn of(answer: Answer) -> Result<Value, Self> {
        if answer.is_relayed() {
            return Err(Self::Relayed);
        }
        if answer.status.is_success() {
            return Ok(answer.body);
        }
        if answer.is_unconfirmed() {
            return Err(Failed("nobody knows whether a change was stored".into()).into());
        }
        let words = answer.body["error"]["message"].as_str();
        let words = words.filter(|_| answer.status.is_client_error());
        Err(words.map_or_else(|| Failed("a route had no answer".into()).into(), Self::told))
    }
}

impl From<Failed> for Stopped {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

pub type Running = Pin<Box<dyn Future<Output = Result<Value, Stopped>> + Send>>;
pub type Admitting<'a> = Pin<Box<dyn Future<Output = Result<(), Stopped>> + Send + 'a>>;

/// Runs a context's tools. Once a tool has begun, no other server is asked, unless it found no room here and
/// has sent nothing that may be stored. The databases know what was sent to them. A tool that asks anybody
/// else for something calls `chase_sets_event_store::room::sends` first.
///
/// The host has seen that a change has a key. Where the catalog names the context as the authority of keys, it
/// is the one that makes the change once under that key. For every other change the host keeps the key, and
/// calls this once, and again only for a tool that [`Tool::answers_once`].
pub trait Runs: Send + Sync {
    /// The routes whose changes a tool may make besides that of [`Tool::same_as`]. It is left to the TypeScript
    /// API with any of them. None where this host lacks what the tool needs, which leaves it there too.
    ///
    /// This is asked once, when the host starts, and not for a call.
    fn makes_too(&self, _tool: &Tool) -> Option<&'static [(Method, &'static str)]> {
        Some(&[])
    }

    /// Whether these tools may take longer than others, as [`crate::Answers::is_slow`] says it of routes.
    fn is_slow(&self) -> bool {
        false
    }

    /// Refuses a call before its key counts as used, or leaves it to the TypeScript API. It stores nothing and asks
    /// nobody but the databases.
    fn admit<'a>(&'a self, _call: &'a ToolCall) -> Admitting<'a> {
        Box::pin(std::future::ready(Ok(())))
    }

    fn run(self: Arc<Self>, call: ToolCall) -> Running;
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::StatusCode;
    use serde_json::json;

    static TOOL: Tool = Tool {
        name: "lists.add-line",
        same_as: (Method::POST, "/api/lists/{listId}/lines"),
        answers_once: false,
        reads_too: &[],
    };

    fn call(arguments: Value) -> ToolCall {
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        ToolCall {
            tool: &TOOL,
            arguments,
            caller: None,
            acting: None,
            is_operators: false,
            is_repeat: false,
            origin: String::new(),
            address: None,
            trace: None,
        }
    }

    #[test]
    fn arguments_are_read_as_the_typescript_reads_them() {
        let call = call(json!({
            "said": " \u{feff}x ", "blank": " ", "none": null, "empty": "", "number": 7,
            "two": 2.0, "text": "3", "half": 1.5, "less": -1, "list": [1], "huge": 1e300,
        }));
        assert_eq!(call.text("said").as_deref(), Some("x"));
        for name in ["blank", "none", "empty", "number", "missing"] {
            assert_eq!(call.text(name), None, "{name}");
        }
        for (name, expected) in [
            ("missing", Ok(None)),
            ("none", Ok(None)),
            ("empty", Ok(None)),
            ("two", Ok(Some(2.0))),
            ("text", Ok(Some(3.0))),
            ("huge", Ok(Some(1e300))),
            ("half", Err(NotWhole)),
            ("less", Err(NotWhole)),
            ("said", Err(NotWhole)),
        ] {
            assert_eq!(call.whole(name, 1.0), expected, "{name}");
        }
        assert_eq!(call.whole("less", -1.0), Ok(Some(-1.0)));
    }

    #[test]
    fn an_account_is_the_callers_own() {
        let named = |account: Value, own: &str| {
            let mut call = call(json!({ "accountId": account }));
            call.caller = Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: own.into(),
                permissions: Vec::new(),
            });
            call.own_account()
        };
        assert_eq!(named(json!(" acc_1 "), "acc_1"), Ok("acc_1".into()));
        for (account, own, words) in [
            (json!("acc_1"), "", NO_ACCOUNT),
            (json!(" "), "acc_1", "accountId is required."),
            (json!("usr_1"), "acc_1", "accountId must start with acc_."),
            (
                json!("acc_2"),
                "acc_1",
                "accountId must match the authenticated actor account.",
            ),
        ] {
            assert_eq!(named(account, own), Err(Stopped::told(words)));
        }
        let nobody = call(json!({ "accountId": "acc_1" }));
        assert_eq!(nobody.own_account(), Err(Stopped::told(NO_ACCOUNT)));
    }

    #[test]
    fn a_page_is_asked_for_as_its_route_is() {
        let asked = |given: Value| {
            let query = call(given).asked(25, &[("card", "50% & é")])?;
            let said = |name| query.get(name).unwrap_or_default().to_owned();
            Ok::<_, Stopped>([said("limit"), said("offset"), said("card")])
        };
        let page = |limit: &str, offset: &str| Ok([limit, offset, "50% & é"].map(str::to_owned));
        assert_eq!(asked(json!({})), page("25", "0"));
        assert_eq!(asked(json!({ "limit": 3, "offset": 7.0 })), page("3", "7"));
        let last = "9007199254740991";
        let above = json!({ "limit": 1e300, "offset": 9_007_199_254_740_993_i64 });
        assert_eq!(asked(above), page(last, last));
        let limit = "limit must be a positive integer.";
        let offset = "offset must be a non-negative integer.";
        for (given, words) in [
            (json!({ "limit": 0, "offset": -1 }), limit),
            (json!({ "limit": 1.5 }), limit),
            (json!({ "offset": -1 }), offset),
            (json!({ "offset": 0.5 }), offset),
        ] {
            assert_eq!(asked(given), Err(Stopped::told(words)));
        }
    }

    #[test]
    fn a_refusal_has_the_words_of_its_route() {
        assert_eq!(Stopped::of(Answer::ok(json!([1]))), Ok(json!([1])));
        let refused = Answer::error(StatusCode::NOT_FOUND, "not_found", "Not here.");
        assert_eq!(
            Stopped::of(refused.clone()),
            Err(Stopped::told("Not here."))
        );
        let unconfirmed = refused.clone().unconfirmed();
        assert_eq!(
            (unconfirmed.status, &unconfirmed.body),
            (refused.status, &refused.body)
        );
        assert!(matches!(Stopped::of(unconfirmed), Err(Stopped::Failed(_))));
        for (status, body) in [
            (StatusCode::CONFLICT, Value::Null),
            (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": { "message": "Later." } }),
            ),
        ] {
            let failed = Stopped::of(Answer::new(status, body));
            assert!(matches!(failed, Err(Stopped::Failed(_))));
        }
    }

    #[test]
    fn an_id_is_of_the_kind_it_is_asked_for_as() {
        let call = call(
            json!({ "one": " lst_1 ", "other": "lstx_1", "short": "lst", "blank": " ", "number": 5 }),
        );
        assert_eq!(call.id("one", "lst"), Ok("lst_1".into()));
        assert_eq!(call.id_if_any("one", "lst"), Ok(Some("lst_1".into())));
        let refused = |name: &str| Stopped::Told(format!("{name} must start with lst_."));
        for name in ["other", "short"] {
            assert_eq!(call.id(name, "lst"), Err(refused(name)));
            assert_eq!(call.id_if_any(name, "lst"), Err(refused(name)));
        }
        for name in ["blank", "number", "missing"] {
            assert_eq!(call.id(name, "lst"), Err(refused(name)));
            assert_eq!(call.id_if_any(name, "lst"), Ok(None));
        }
    }
}
