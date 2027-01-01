//! What agents can call at `/mcp`, as a context offers it. Who may, how often, and what is kept of it is
//! the host's to know, which finds the tools by these lists.

use crate::{Acting, Caller, Failed, Hosted, coerce};
use chase_sets_event_store::Trace;
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Map, Value};
use std::{pin::Pin, sync::Arc};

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
    /// Only the TypeScript API can answer, which is asked instead. This is for tools that change nothing: a change,
    /// or a call that sent something that may be stored, has failed here.
    Relayed,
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

    /// Refuses a call before its key counts as used. It stores nothing and asks nobody but the databases.
    fn admit<'a>(&'a self, _call: &'a ToolCall) -> Admitting<'a> {
        Box::pin(std::future::ready(Ok(())))
    }

    fn run(self: Arc<Self>, call: ToolCall) -> Running;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    static TOOL: Tool = Tool {
        name: "lists.add-line",
        same_as: (Method::POST, "/api/lists/{listId}/lines"),
        answers_once: false,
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
