//! What agents call of the sign-ins at `/mcp`: `features/sessions/api/mcp.ts`. Each tool does what a route does, for who
//! operates the platform. The host lets in nobody else, and keeps the keys of the changes.

pub mod inviting;

use crate::{
    NAME,
    changes::{self, Changes, Command, Ended, MARKETPLACE, Refused},
    routes::{IDENTITY, REVOKE, SESSION, SESSIONS, SWITCH},
    sessions,
};
use chase_sets_api_mounts::{
    Commits, Failed, Query,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce,
};
use chase_sets_auth_request_actor::Actors;
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js::stringify;
use http::Method;
use serde_json::Value;
use std::sync::Arc;

const LIST: &str = "auth.list-sessions";
const GET: &str = "auth.get-session";
const END: &str = "auth.revoke-session";
const MOVE: &str = "auth.switch-session-account";

const fn tool(name: &'static str, method: Method, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (method, path),
        answers_once: false,
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(LIST, Method::GET, SESSIONS),
        tool(GET, Method::GET, SESSION),
        tool(END, Method::POST, REVOKE),
        tool(MOVE, Method::POST, SWITCH),
    ],
    runs: |hosted| {
        Arc::new(Agents {
            db: hosted.database(NAME),
            marketplace: hosted.database(MARKETPLACE),
            actors: Actors::new(hosted.database(NAME), hosted.database(IDENTITY)),
        })
    },
};

pub(crate) const NOT_ACTIVE: &str = "Only active sessions can change.";
pub(crate) const ACCOUNT_REQUIRED: &str = "Session switch requires an account.";
pub(crate) const ACCOUNT_UNAVAILABLE: &str = "Session cannot switch to an unavailable account.";
pub(crate) const ACCOUNT_CURRENT: &str = "Session is already active for that account.";
pub(crate) const NOT_BEGUN: &str = "Session must be created first.";

struct Agents {
    db: Pool,
    marketplace: Pool,
    actors: Actors,
}

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.answer(&call).await })
    }
}

impl Agents {
    async fn answer(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let caller = call.caller.as_ref();
        let caller = caller.ok_or_else(|| Failed("an operator is nobody".into()))?;
        let whose = (!call.is_admins()).then_some(caller.user_id.as_str());
        if call.tool.name == LIST {
            return Stopped::of(sessions::all(&self.db, whose, &page(call)).await?);
        }
        let id = needed(call, "sessionId")?;
        // Where it is to go is looked at before whether it is there.
        let account = match call.tool.name {
            MOVE => Some(account(call)?),
            _ => None,
        };
        let found = sessions::found(&self.db, whose, &id).await?;
        let found = found.ok_or_else(|| Stopped::told(sessions::NOT_FOUND))?;
        if call.tool.name == GET {
            return Ok(Value::Object(found));
        }
        let command = match &account {
            None => Command::Revoke,
            Some(account) => {
                self.belongs(found.get("user_id"), account).await?;
                Command::Switch(account)
            }
        };
        let changes = Changes {
            db: &self.db,
            marketplace: &self.marketplace,
            // As in `createActorEventStoreContext`.
            context: changes::context(caller, None),
            commits: &Commits::default(),
        };
        let done = changes.carry_out(&id, command).await.map_err(stopped)?;
        Stopped::of(done)
    }

    /// The list a sign-in began with may name an account that its person has left since.
    async fn belongs(&self, user: Option<&Value>, account: &Value) -> Result<(), Stopped> {
        let named = user.and_then(Value::as_str).zip(account.as_str());
        let (user, account) = named.ok_or_else(|| Failed("a sign-in of nobody".into()))?;
        let is_member = self.actors.is_member(user, account).await;
        if is_member.map_err(|why| Failed(why.to_string()))? {
            Ok(())
        } else {
            Err(Stopped::told(ACCOUNT_UNAVAILABLE))
        }
    }
}

/// `readOptionalString`: a text with the spaces around it.
fn said<'a>(call: &'a ToolCall, name: &str) -> Option<&'a str> {
    call.arguments.get(name)?.as_str()
}

/// `readRequiredString`
fn needed(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = said(call, name).filter(|text| !text.is_empty());
    let text = text.ok_or_else(|| Stopped::Told(format!("{name} is required.")))?;
    Ok(text.to_owned())
}

/// `parseTypedId`, which says another thing than the other tools do of an id of another kind.
fn account(call: &ToolCall) -> Result<Value, Stopped> {
    let account = needed(call, "accountId")?;
    if account.starts_with("acc_") {
        Ok(account.into())
    } else {
        Err(Stopped::told("Expected 'acc_' id prefix."))
    }
}

/// The list as its route is asked for it.
fn page(call: &ToolCall) -> Query {
    let text = |name| said(call, name).map(str::to_owned);
    let number = |name| call.arguments.get(name).map(stringify);
    let asked = [
        ("search", text("search")),
        ("status", text("status")),
        ("limit", number("limit")),
        ("offset", number("offset")),
    ];
    let asked = asked.into_iter().filter_map(|(name, value)| {
        let value = value?;
        Some(format!("{name}={}", coerce::encode_uri_component(&value)))
    });
    Query::parse(Some(&asked.collect::<Vec<_>>().join("&")))
}

/// Why a sign-in was not changed, in the words of `decideSession`. The routes have their own.
fn stopped(ended: Ended) -> Stopped {
    let words = match ended {
        Ended::Refused(Refused::NotActive) => NOT_ACTIVE,
        Ended::Refused(Refused::AccountRequired) => ACCOUNT_REQUIRED,
        Ended::Refused(Refused::AccountUnavailable) => ACCOUNT_UNAVAILABLE,
        Ended::Refused(Refused::AccountCurrent) => ACCOUNT_CURRENT,
        Ended::NotBegun => NOT_BEGUN,
        Ended::Conflict(words) => return Stopped::Told(words),
        Ended::Unconfirmed(words) => return Failed(words).into(),
        Ended::Failed(failed) => return failed.into(),
        Ended::Over | Ended::SignedOut | Ended::NotEligible => {
            return Failed("a change that lets nobody in".into()).into();
        }
    };
    Stopped::told(words)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::StoreError;
    use chase_sets_owner_writes::{Failure, Step};
    use serde_json::json;

    fn call(name: &str, arguments: Value) -> ToolCall {
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        let mut tools = TOOLS.tools.iter();
        ToolCall {
            tool: tools.find(|tool| tool.name == name).unwrap(),
            arguments,
            caller: None,
            acting: None,
            is_operators: true,
            is_repeat: false,
            origin: String::new(),
            address: None,
            trace: None,
        }
    }

    #[test]
    fn a_list_is_asked_as_its_route_is() {
        let given =
            json!({ "search": " 50% + a&b=\u{e9} ", "status": "", "limit": 0, "offset": -7 });
        let asked = page(&call(LIST, given));
        assert_eq!(asked.decoded("search"), Some(" 50% + a&b=\u{e9} "));
        assert_eq!(asked.decoded("status"), Some(""));
        assert_eq!(asked.decoded("limit"), Some("0"));
        assert_eq!(asked.decoded("offset"), Some("-7"));
        let asked = page(&call(LIST, json!({ "limit": 1e300 })));
        assert_eq!(coerce::number_of(asked.decoded("limit").unwrap()), 1e300);
        assert_eq!(asked.decoded("search"), None);
    }

    #[test]
    fn what_is_needed_is_taken_as_it_is_said() {
        let of = |given| call(MOVE, given);
        let spaced = json!({ "sessionId": " ses_1 ", "accountId": "acc_1 " });
        assert_eq!(
            needed(&of(spaced.clone()), "sessionId"),
            Ok(" ses_1 ".into())
        );
        assert_eq!(account(&of(spaced)), Ok(json!("acc_1 ")));
        for given in [json!({}), json!({ "accountId": "" })] {
            let missing = Err(Stopped::told("accountId is required."));
            assert_eq!(account(&of(given)), missing);
        }
        for given in [" acc_1", "acc", "usr_1", " "] {
            let other = Err(Stopped::told("Expected 'acc_' id prefix."));
            assert_eq!(account(&of(json!({ "accountId": given }))), other);
        }
    }

    #[test]
    fn what_went_wrong_is_told_or_is_a_failure() {
        let told = |words: &str| Stopped::told(words);
        assert_eq!(
            stopped(Ended::Refused(Refused::NotActive)),
            told(NOT_ACTIVE)
        );
        assert_eq!(stopped(Ended::NotBegun), told(NOT_BEGUN));
        let overtaken = Ended::from(StoreError::Conflict);
        assert_eq!(stopped(overtaken), told(changes::OVERTAKEN));
        let late = Failure::TimedOut(Step::Query);
        assert_eq!(stopped(Ended::from(late.clone())), told(&late.to_string()));
        for ended in [
            Ended::from(StoreError::History),
            Ended::from(Failure::TimedOut(Step::Commit)),
            Ended::Over,
            Ended::SignedOut,
        ] {
            assert!(matches!(stopped(ended), Stopped::Failed(_)));
        }
    }
}
