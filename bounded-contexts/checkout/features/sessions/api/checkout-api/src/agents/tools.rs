//! What agents call of a buyer's cart at `/mcp`: `cart/api/mcp.ts`. A change is an attempt like any other of
//! the cart, under the key its caller made up, so asking again under it tells what became of the first.

use crate::{
    NAME,
    attempts::CART_TARGET,
    cart::items,
    cart_attempt::{Buyer, hash},
    cart_commands::{Add, Command, Stop, Write, seen},
    cart_state::Wanted,
    routes::{CART, CART_COMMANDS, CART_REMOVE},
};
use chase_sets_api_mounts::{
    Commits,
    agent_tools::{KEY, NotWhole, Running, Runs, Stopped, Tool, ToolCall, Tools, id_of},
    coerce,
};
use chase_sets_event_store::{Context, Pool};
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const GET: &str = "checkout.get-cart";
const ADD: &str = "checkout.add-cart-line";
const UPDATE: &str = "checkout.update-cart-line";
const REMOVE: &str = "checkout.remove-cart-line";
const RESOURCE: &str = "chase-sets://checkout/{accountId}/cart";

pub(crate) const SIGNED_OUT: &str = "An account-scoped actor is required.";
pub(crate) const UNSUPPORTED: &str = "Unsupported checkout cart resource URI.";
pub(crate) const NO_DRY_RUN: &str = "dryRun is not supported for checkout cart MCP writes yet.";
pub(crate) const NOTHING: &str = "quantity or fulfillment fields are required.";
pub(crate) const CONFLICT: &str =
    "checkout_attempt_conflict: this idempotencyKey was already used with different arguments.";
pub(crate) const CHANGED: &str = "cart_changed: the cart kept changing; nothing was applied. Read the cart and retry with a new key.";
pub(crate) const AMBIGUOUS: &str =
    "checkout_attempt_ambiguous: the cart could not confirm this attempt.";
pub(crate) const FAILED: &str = "Cart line could not be updated.";

/// The argument that says once more what somebody agreed to. An attempt is the same one whatever it holds.
const CONFIRMED: &str = "confirmationText";
const AVAILABLE: &str = "available";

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
        tool(GET, Method::GET, CART),
        tool(RESOURCE, Method::GET, CART),
        tool(ADD, Method::POST, CART),
        tool(UPDATE, Method::POST, CART_COMMANDS),
        tool(REMOVE, Method::POST, CART_REMOVE),
    ],
    runs: |hosted| {
        Arc::new(AgentCart {
            db: hosted.database(NAME),
        })
    },
};

struct AgentCart {
    db: Pool,
}

impl Runs for AgentCart {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move {
            let account = call
                .caller
                .as_ref()
                .map(|caller| caller.account_id.as_str());
            let account = account.filter(|account| !account.is_empty());
            let account = account.ok_or_else(|| told(SIGNED_OUT))?;
            let account = &id_of(Some(account.to_owned()), "accountId", "acc")?;
            let write = match call.tool.name {
                GET => return self.read(account).await,
                RESOURCE => {
                    let named = call.arguments.get("accountId").and_then(Value::as_str);
                    if named.is_none_or(str::is_empty) {
                        return Err(told(UNSUPPORTED));
                    }
                    return self.read(account).await;
                }
                _ if call.arguments.get("dryRun") == Some(&Value::Bool(true)) => {
                    return Err(told(NO_DRY_RUN));
                }
                ADD => added(&call)?,
                UPDATE => updated(&call)?,
                _ => {
                    let line = line(&call)?;
                    let target = line.clone();
                    let commands = vec![Command::Remove { line }];
                    Write {
                        kind: "cart.remove-line",
                        target,
                        commands,
                    }
                }
            };
            self.change(&call, account, &write).await
        })
    }
}

impl AgentCart {
    /// `readCart`. The host has seen that the account named is the caller's.
    async fn read(&self, account: &str) -> Result<Value, Stopped> {
        let items = items(&self.db, account).await?;
        let total = items.len();
        let mut told = Map::new();
        told.insert("accountId".into(), account.into());
        let items = items.into_iter().map(Value::Object);
        told.insert("items".into(), Value::Array(items.collect()));
        told.insert("total".into(), total.into());
        Ok(told.into())
    }

    async fn change(
        &self,
        call: &ToolCall,
        account: &str,
        write: &Write,
    ) -> Result<Value, Stopped> {
        let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
        let context = Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: account.to_owned(),
            // As in `createActorEventStoreContext`.
            trace: None,
        };
        let buyer = Buyer {
            db: &self.db,
            // An agent is told of no commit: what it is told of the line has its version.
            commits: &Commits::default(),
            context: &context,
            owner: account,
            is_guest: false,
        };
        let result = buyer.execute(write, call.key(), &asked(call)).await;
        let result = result.map_err(|stop| match stop {
            Stop::Refused(_, words) => Stopped::Told(words),
            Stop::Failed(failed) => Stopped::Failed(failed),
        })?;
        let done = done(&result.result)?;
        // A new line has its id from the cart, and what was changed is told by what was asked.
        let (line, status) = match call.tool.name {
            ADD => (&done["lineId"], done["status"].clone()),
            UPDATE => (&call.arguments["cartLineId"], "updated".into()),
            _ => (&call.arguments["cartLineId"], "removed".into()),
        };
        let line = line.as_str().map(js::trim);
        let uri = coerce::encode_uri_component(account);
        let mut told = json!({
            "accountId": account,
            "id": line,
            "cartLineId": line,
            "version": done["version"],
            "status": status,
            "resourceUri": format!("chase-sets://checkout/{uri}/cart"),
        });
        if call.tool.name == UPDATE && quantity(call)?.is_some() {
            told["quantity"] = call.arguments["quantity"].clone();
        }
        Ok(told)
    }
}

pub(super) fn told(words: &str) -> Stopped {
    Stopped::Told(words.to_owned())
}

/// `mcpAttemptRequestHash`
fn asked(call: &ToolCall) -> String {
    let said = call.arguments.iter();
    let said = said.filter(|(name, _)| ![KEY, CONFIRMED].contains(&name.as_str()));
    let said: Map<_, _> = said
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    hash(&said.into())
}

/// `requireSucceededLine`
fn done(result: &Value) -> Result<&Value, Stopped> {
    match result["ownerStatus"].as_str() {
        Some("committed") => {}
        Some("conflict") => return Err(told(CONFLICT)),
        Some("failed-safe") => return Err(told(CHANGED)),
        _ => return Err(told(AMBIGUOUS)),
    }
    let lines = result["vector"].as_array().map(Vec::as_slice);
    let lines = lines.unwrap_or_default();
    if let Some(refused) = lines.iter().find(|line| line["outcome"] != "succeeded") {
        return Err(told(refused["message"].as_str().unwrap_or(FAILED)));
    }
    lines.last().ok_or_else(|| told(FAILED))
}

fn line(call: &ToolCall) -> Result<String, Stopped> {
    call.id("cartLineId", "cli")
}

/// `readOptionalPositiveInteger`
fn quantity(call: &ToolCall) -> Result<Option<f64>, Stopped> {
    let quantity = call.whole("quantity", 1.0);
    quantity.map_err(|NotWhole| told("quantity must be a positive integer."))
}

/// `readFulfillmentMode`
fn wanted(call: &ToolCall) -> Result<Wanted, Stopped> {
    let listing = call.id_if_any("lockedListingId", "lst")?;
    let mode = call.text("fulfillmentMode");
    Ok(Wanted {
        is_locked: listing.is_some() || mode.as_deref() == Some("locked-listing"),
        listing,
        preference: call.text("sellerPreferenceId"),
        seen: None,
    })
}

/// `readSelectedListingSnapshot`, into what is wanted.
fn with_seen(call: &ToolCall, mut wanted: Wanted) -> Result<Wanted, Stopped> {
    if let Some(said) = call.arguments.get("selectedListingSnapshot") {
        wanted.seen = seen(said)?;
    }
    if let Some(seen) = &mut wanted.seen {
        let listing = std::mem::take(&mut seen.listing);
        seen.listing = id_of(Some(listing), "selectedListingSnapshot.listingId", "lst")?;
    }
    Ok(wanted)
}

fn required(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| Stopped::Told(format!("{name} is required.")))
}

/// `readSelectedOptions`
fn options(call: &ToolCall) -> Vec<(String, String)> {
    let options = call
        .arguments
        .get("selectedOptions")
        .and_then(Value::as_array);
    let said =
        |option: &Value, name: &str| js::trim(option[name].as_str().unwrap_or_default()).to_owned();
    let options = options.into_iter().flatten();
    options
        .map(|option| (said(option, "dimensionId"), said(option, "optionId")))
        .collect()
}

fn added(call: &ToolCall) -> Result<Write, Stopped> {
    let wanted = wanted(call)?;
    let add = Add {
        item: call.id("catalogItemId", "cat")?,
        product: required(call, "productId")?,
        options: options(call),
        quantity: quantity(call)?.ok_or_else(|| told("quantity must be a positive integer."))?,
        wanted: with_seen(call, wanted)?,
    };
    Ok(Write {
        kind: "cart.add-line",
        target: CART_TARGET.into(),
        commands: vec![Command::Add(add)],
    })
}

/// A quantity and where a line is bought from are one attempt of two commands.
fn updated(call: &ToolCall) -> Result<Write, Stopped> {
    const STATES: [&str; 4] = [AVAILABLE, "unavailable", "changed", "waiting-for-supply"];
    let line = line(call)?;
    let quantity = quantity(call)?;
    let state = call.text("availabilityState");
    let chooses = ["fulfillmentMode", "lockedListingId", "sellerPreferenceId"]
        .into_iter()
        .any(|name| call.text(name).is_some())
        || (call.arguments.get("selectedListingSnapshot")).is_some_and(|said| !said.is_null())
        || state.is_some();
    if quantity.is_none() && !chooses {
        return Err(told(NOTHING));
    }
    let mut commands = Vec::new();
    if let Some(quantity) = quantity {
        let line = line.clone();
        commands.push(Command::Count { line, quantity });
    }
    if chooses {
        let state = STATES
            .into_iter()
            .find(|known| state.as_deref() == Some(known));
        commands.push(Command::Choose {
            line: line.clone(),
            wanted: with_seen(call, wanted(call)?)?,
            availability: state.unwrap_or(AVAILABLE),
        });
    }
    Ok(Write {
        kind: "cart.update-line",
        target: line,
        commands,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(at: usize, arguments: Value) -> ToolCall {
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        ToolCall {
            tool: &TOOLS.tools[at],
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

    fn refusal<T: std::fmt::Debug>(told: Result<T, Stopped>) -> String {
        match told.unwrap_err() {
            Stopped::Told(words) => words,
            Stopped::Failed(failed) | Stopped::Provider { why: failed, .. } => failed.0,
            Stopped::Relayed => "relayed".into(),
        }
    }

    #[test]
    fn a_new_line_is_read_from_its_arguments() {
        let line = json!({
            "catalogItemId": " cat_1 ", "productId": " cat_1::a:b ", "quantity": 2,
            "selectedOptions": [{ "dimensionId": " a ", "optionId": "b" }],
            "lockedListingId": "lst_1", "fulfillmentMode": "optimize", "sellerPreferenceId": " ",
            "selectedListingSnapshot": { "listingId": " lst_1 ", "sellerSlug": "", "listingStreamVersion": 3 },
        });
        let write = added(&call(2, line.clone())).unwrap();
        assert_eq!(
            (write.kind, write.target.as_str()),
            ("cart.add-line", "cart")
        );
        let [Command::Add(add)] = &write.commands[..] else {
            panic!("one line")
        };
        assert_eq!(
            (add.item.as_str(), add.product.as_str()),
            ("cat_1", "cat_1::a:b")
        );
        assert_eq!(add.options, [("a".to_owned(), "b".to_owned())]);
        assert_eq!(add.quantity, 2.0);
        assert!(add.wanted.is_locked && add.wanted.preference.is_none());
        let seen = add.wanted.seen.as_ref().unwrap();
        assert_eq!((seen.listing.as_str(), seen.version), ("lst_1", Some(3.0)));
        assert_eq!(seen.seller_slug.as_deref(), Some(""));
        for (name, value, words) in [
            (
                "catalogItemId",
                json!("itm_1"),
                "catalogItemId must start with cat_.",
            ),
            ("productId", json!(" "), "productId is required."),
            ("quantity", json!(0), "quantity must be a positive integer."),
            (
                "lockedListingId",
                json!("1"),
                "lockedListingId must start with lst_.",
            ),
            (
                "selectedListingSnapshot",
                json!({ "listingId": "1" }),
                "selectedListingSnapshot.listingId must start with lst_.",
            ),
        ] {
            let mut line = line.clone();
            line[name] = value;
            assert_eq!(refusal(added(&call(2, line))), words);
        }
    }

    #[test]
    fn a_change_of_a_line_is_one_or_two_and_never_none() {
        let write = |arguments| updated(&call(3, arguments));
        let both =
            write(json!({ "cartLineId": " cli_1", "quantity": 3, "availabilityState": "changed" }));
        let both = both.unwrap();
        assert_eq!(
            (both.kind, both.target.as_str()),
            ("cart.update-line", "cli_1")
        );
        let names: Vec<_> = both.commands.iter().map(Command::name).collect();
        assert_eq!(names, ["quantity", "fulfillment"]);
        let empty = json!({ "cartLineId": "cli_1", "selectedListingSnapshot": {} });
        let [
            Command::Choose {
                wanted,
                availability,
                ..
            },
        ] = &write(empty).unwrap().commands[..]
        else {
            panic!("one change")
        };
        assert_eq!((wanted, *availability), (&Wanted::default(), AVAILABLE));
        for (arguments, words) in [
            (json!({ "cartLineId": "cli_1" }), NOTHING),
            (
                json!({ "cartLineId": "cli_1", "fulfillmentMode": " " }),
                NOTHING,
            ),
            (
                json!({ "cartLineId": "1", "quantity": 0 }),
                "cartLineId must start with cli_.",
            ),
            (
                json!({ "cartLineId": "cli_1", "quantity": 0 }),
                "quantity must be a positive integer.",
            ),
        ] {
            assert_eq!(refusal(write(arguments)), words);
        }
    }

    #[test]
    fn a_result_is_its_last_line_unless_one_was_refused() {
        let result = |lines: Value| json!({ "ownerStatus": "committed", "vector": lines });
        let good = |version: i64| json!({ "outcome": "succeeded", "version": version });
        let both = result(json!([good(1), good(2)]));
        assert_eq!(done(&both).unwrap()["version"], 2);
        let refused = result(json!([{ "outcome": "error", "message": "No." }, good(2)]));
        assert_eq!(refusal(done(&refused)), "No.");
        let silent = result(json!([{ "outcome": "conflict", "message": null }]));
        assert_eq!(refusal(done(&silent)), FAILED);
        for (status, words) in [
            ("conflict", CONFLICT),
            ("failed-safe", CHANGED),
            ("x", AMBIGUOUS),
        ] {
            assert_eq!(refusal(done(&json!({ "ownerStatus": status }))), words);
        }
    }

    #[test]
    fn the_key_and_the_confirmation_are_no_part_of_what_is_asked() {
        let hash = |more: Value| {
            let mut arguments = json!({ "cartLineId": "cli_1", "confirmed": true });
            for (name, value) in more.as_object().unwrap() {
                arguments[name] = value.clone();
            }
            asked(&call(4, arguments))
        };
        let plain = hash(json!({}));
        assert_eq!(plain, hash(json!({ KEY: "a", CONFIRMED: "b" })));
        assert_ne!(plain, hash(json!({ "reason": "a" })));
    }
}
