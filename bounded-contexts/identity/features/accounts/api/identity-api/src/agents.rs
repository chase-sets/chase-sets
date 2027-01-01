//! What agents call of Identity at `/mcp`: the `mcp.ts` of its features. Each tool tells what a route tells,
//! and the handler of that route finds it. All but the account of the caller are for who operates the platform.
//! What those change is in [`changes`].

pub mod changes;

use crate::{
    NAME, accounts, api_keys, hub, invitations, memberships,
    routes::{
        ACCOUNT, ACCOUNTS, HUB_ACCOUNT, HUB_USER, INVITATION, INVITATIONS, KEY, KEYS, MEMBERSHIP,
        MEMBERSHIPS, USERS,
    },
    users,
};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    agent_tools::{NotWhole, Running, Runs, Stopped, Tool, ToolCall, Tools, id_of},
    coerce,
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js::stringify;
use http::Method;
use serde_json::Value;
use std::sync::Arc;

const GET_ACCOUNT: &str = "identity.get-account";
const RESOURCE: &str = "chase-sets://identity/{accountId}/account";
const LIST_ACCOUNTS: &str = "identity.list-accounts";
const LIST_USERS: &str = "identity.list-users";
const LIST_KEYS: &str = "identity.list-api-keys";
const GET_KEY: &str = "identity.get-api-key";
const LIST_INVITATIONS: &str = "identity.list-invitations";
const GET_INVITATION: &str = "identity.get-invitation";
const LIST_MEMBERSHIPS: &str = "identity.list-memberships";
const GET_MEMBERSHIP: &str = "identity.get-membership";
const GET_HUB: &str = "identity.get-account-access-hub";
const GET_LINK: &str = "identity.get-user-account-link";

pub(crate) const SIGNED_OUT: &str = "An account-scoped actor is required.";
pub(crate) const UNSUPPORTED: &str = "Unsupported identity account resource URI.";

const fn tool(name: &'static str, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::GET, path),
        answers_once: false,
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(GET_ACCOUNT, ACCOUNT),
        tool(RESOURCE, ACCOUNT),
        tool(LIST_ACCOUNTS, ACCOUNTS),
        tool(LIST_USERS, USERS),
        tool(LIST_KEYS, KEYS),
        tool(GET_KEY, KEY),
        tool(LIST_INVITATIONS, INVITATIONS),
        tool(GET_INVITATION, INVITATION),
        tool(LIST_MEMBERSHIPS, MEMBERSHIPS),
        tool(GET_MEMBERSHIP, MEMBERSHIP),
        tool(GET_HUB, HUB_ACCOUNT),
        tool(GET_LINK, HUB_USER),
    ],
    runs: |hosted| {
        Arc::new(Agents {
            db: hosted.database(NAME),
        })
    },
};

struct Agents {
    db: Pool,
}

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move {
            let db = &self.db;
            let caller = call.caller.as_ref();
            let caller = caller.filter(|caller| !caller.account_id.is_empty());
            let caller = caller.ok_or_else(|| told(SIGNED_OUT))?;
            // Who is no administrator would be told of their own alone, as by the routes.
            let is_admin = call.is_admins();
            let answer = match call.tool.name {
                GET_ACCOUNT | RESOURCE => {
                    let account = accounts::read(db, &own(&call, &caller.account_id)?).await?;
                    let account = account.ok_or_else(|| told(accounts::NOT_FOUND))?;
                    return Ok(Value::Object(account));
                }
                LIST_ACCOUNTS => {
                    let page = page(held(&call)?, ToolCall::text);
                    accounts::all(db, caller, is_admin, &page).await
                }
                LIST_USERS => users::all(db, caller, is_admin, &page(&call, as_said)).await,
                LIST_KEYS => api_keys::all(db, caller, is_admin, &page(&call, as_said)).await,
                GET_KEY => {
                    let key = call.id("apiKeyId", "key")?;
                    api_keys::one(db, caller, is_admin, &key).await
                }
                LIST_INVITATIONS => {
                    let page = page(held(&call)?, ToolCall::text);
                    invitations::all(db, caller, is_admin, &page).await
                }
                GET_INVITATION => {
                    let invitation = call.id("invitationId", "ivt")?;
                    invitations::one(db, caller, is_admin, &invitation).await
                }
                LIST_MEMBERSHIPS => {
                    let page = page(held(&call)?, ToolCall::text);
                    memberships::all(db, caller, is_admin, &page).await
                }
                GET_MEMBERSHIP => {
                    let membership = call.id("membershipId", "mbr")?;
                    memberships::one(db, caller, is_admin, &membership).await
                }
                GET_HUB => {
                    let account = call.id("accountId", "acc")?;
                    let shown = ["userId", "membershipId", "invitationId", "apiKeyId"];
                    let shown = query(shown.map(|name| (name, as_said(&call, name))));
                    hub::account(db, caller, is_admin, &account, &shown).await
                }
                _ => hub::account_of(db, caller, is_admin, &call.id("userId", "usr")?).await,
            };
            result(answer?)
        })
    }
}

fn told(words: &str) -> Stopped {
    Stopped::Told(words.to_owned())
}

/// What a route answers, for an agent.
fn result(answer: Answer) -> Result<Value, Stopped> {
    if answer.status.is_success() {
        Ok(answer.body)
    } else {
        Err(refusal(&answer))
    }
}

/// A refusal has the words of its route, and where that has none, its code. Nobody knows whether what is
/// unconfirmed was stored, so that failed.
fn refusal(answer: &Answer) -> Stopped {
    if answer.is_unconfirmed() {
        return Failed("the end of a change was not confirmed".into()).into();
    }
    let error = &answer.body["error"];
    let words = error["message"].as_str().or_else(|| error["code"].as_str());
    words.map_or_else(|| Failed("a refusal has no words".into()).into(), told)
}

/// `ensureMcpActorAccount`. The host has seen that an account that is named is the caller's.
fn own(call: &ToolCall, account: &str) -> Result<String, Stopped> {
    let named = call.text("accountId");
    let missing = if call.tool.name == RESOURCE {
        UNSUPPORTED
    } else {
        "accountId is required."
    };
    let named = named.ok_or_else(|| told(missing))?;
    let named = id_of(Some(named), "accountId", "acc")?;
    if named != account {
        return Err(told(
            "accountId must match the authenticated actor account.",
        ));
    }
    Ok(named)
}

/// `optionalInteger`: a call whose page is of whole numbers, none below zero.
fn held(call: &ToolCall) -> Result<&ToolCall, Stopped> {
    for name in ["limit", "offset"] {
        let number = call.whole(name, 0.0);
        number
            .map_err(|NotWhole| Stopped::Told(format!("{name} must be a non-negative integer.")))?;
    }
    Ok(call)
}

/// A text with the spaces around it.
fn as_said(call: &ToolCall, name: &str) -> Option<String> {
    let text = call.arguments.get(name)?.as_str()?;
    Some(text.to_owned())
}

/// The page of a list that is asked for, as its route is asked. A route takes a limit of 0 as none, and these tools
/// as one. Only for keys it is none here too.
fn page(call: &ToolCall, text: fn(&ToolCall, &str) -> Option<String>) -> Query {
    let number = |name| call.arguments.get(name).map(stringify);
    let limit = number("limit").map(|limit| match limit.as_str() {
        "0" if call.tool.name != LIST_KEYS => "1".to_owned(),
        _ => limit,
    });
    query([
        ("search", text(call, "search")),
        ("status", text(call, "status")),
        ("limit", limit),
        ("offset", number("offset")),
    ])
}

fn query<const N: usize>(asked: [(&str, Option<String>); N]) -> Query {
    let asked = asked.into_iter().filter_map(|(name, value)| {
        let value = value?;
        Some(format!("{name}={}", coerce::encode_uri_component(&value)))
    });
    Query::parse(Some(&asked.collect::<Vec<_>>().join("&")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::StatusCode;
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
        let given = json!({ "search": " 50% + a&b=é ", "status": "", "limit": 1e300, "offset": 7 });
        let call = call(LIST_USERS, given);
        let asked = page(&call, as_said);
        assert_eq!(asked.decoded("search"), Some(" 50% + a&b=é "));
        assert_eq!(asked.decoded("status"), Some(""));
        assert_eq!(coerce::number_of(asked.decoded("limit").unwrap()), 1e300);
        assert_eq!(asked.decoded("offset"), Some("7"));
        let asked = page(&call, ToolCall::text);
        assert_eq!(asked.decoded("search"), Some("50% + a&b=é"));
        assert_eq!(asked.decoded("status"), None);
    }

    #[test]
    fn a_page_of_none_is_of_one_but_for_keys() {
        for (name, limit) in [(LIST_USERS, "1"), (LIST_ACCOUNTS, "1"), (LIST_KEYS, "0")] {
            for none in [json!({ "limit": 0 }), json!({ "limit": -0.0 })] {
                assert_eq!(
                    page(&call(name, none), as_said).decoded("limit"),
                    Some(limit)
                );
            }
        }
    }

    #[test]
    fn a_page_is_of_whole_numbers() {
        let words = |given| match held(&call(LIST_ACCOUNTS, given)) {
            Err(Stopped::Told(words)) => words,
            _ => String::new(),
        };
        assert_eq!(words(json!({ "limit": 0, "offset": 3 })), "");
        let limit = "limit must be a non-negative integer.";
        assert_eq!(words(json!({ "limit": -1, "offset": -1 })), limit);
        let offset = "offset must be a non-negative integer.";
        assert_eq!(words(json!({ "offset": 1.5 })), offset);
    }

    #[test]
    fn an_account_is_the_callers_own() {
        let named = |name, given: Value| own(&call(name, given), "acc_1");
        let ours = json!({ "accountId": " acc_1 " });
        assert_eq!(named(GET_ACCOUNT, ours), Ok("acc_1".into()));
        for (name, given, words) in [
            (
                GET_ACCOUNT,
                json!({ "accountId": " " }),
                "accountId is required.",
            ),
            (RESOURCE, json!({}), UNSUPPORTED),
            (
                GET_ACCOUNT,
                json!({ "accountId": "usr_1" }),
                "accountId must start with acc_.",
            ),
            (
                GET_ACCOUNT,
                json!({ "accountId": "acc_2" }),
                "accountId must match the authenticated actor account.",
            ),
        ] {
            assert_eq!(named(name, given), Err(told(words)));
        }
    }

    #[test]
    fn a_refusal_has_the_words_of_its_route() {
        assert_eq!(result(Answer::ok(json!([1]))), Ok(json!([1])));
        let refused = crate::found(None, memberships::NOT_FOUND);
        assert_eq!(result(refused), Err(told("Membership not found.")));
        let silent = Answer::new(StatusCode::CONFLICT, Value::Null);
        assert!(matches!(result(silent), Err(Stopped::Failed(_))));
        let unsure = crate::found(None, memberships::NOT_FOUND).unconfirmed();
        assert!(matches!(result(unsure), Err(Stopped::Failed(_))));
    }
}
