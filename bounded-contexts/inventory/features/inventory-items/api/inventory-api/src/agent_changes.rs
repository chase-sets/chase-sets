//! What agents change of Inventory at `/mcp`: the changes of the `mcp.ts` of its features and of `stock-intake-mcp.ts`.
//! Each tool ends in the change of a route, and refuses before it in the order and the words of its `mcp.ts`. What a
//! seller's tool changes is made under the key of the call, as a route's is under the name of an attempt.

use crate::{
    NAME,
    acquired::{self, Acquired},
    adjustments::{self, Change, What},
    agents::{caller, of_a_line},
    collisions::Mode,
    import_commits::{self, NO_NAME},
    mutations::{self, Attempt, Stop},
    recovered_changes,
    reductions::{DECIDERS, OFFLINE},
    routes::{ADJUSTMENTS, IMPORT_COMMIT, INTAKE, MARKETPLACE, RECOVERED_ACTIONS},
    stock_intake::{self, Asked, NOT_CLOSED},
};
use chase_sets_api_mounts::{
    Commits, Failed,
    agent_tools::{KEY, NotWhole, Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce,
};
use chase_sets_event_store::Pool;
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const ADJUST: &str = "inventory.adjust-item";
const ADD: &str = "inventory.add-stock";
const COMMIT: &str = "inventory.commit-import-batch";

/// The argument that the tool for an item does not take.
const CONFIRMED: &str = "confirmed";

pub(crate) const NO_DRY_ITEM: &str = "dryRun is not supported for inventory item MCP writes yet.";
pub(crate) const NO_DRY_STOCK: &str = "dryRun is not supported when adding stock.";
pub(crate) const NO_DRY_IMPORT: &str =
    "dryRun is not supported for inventory import batch MCP writes yet.";
pub(crate) const NO_DELTA: &str = "quantityDelta must be a non-zero integer.";
pub(crate) const NOT_BOUGHT: &str = "Stock reductions cannot claim an acquisition occurrence.";
pub(crate) const ONLY_LESS: &str = "Honor offline is only valid for stock reductions.";
pub(crate) const NOT_THEIRS: &str = "Honor offline requires a manager or owner.";
pub(crate) const UNCONFIRMED: &str =
    "Honor offline requires explicit seller-cannot-fulfill confirmation.";
pub(crate) const NOT_OFFLINE: &str = "Honor offline requires reasonCode sold-offline.";

/// What an operator does with a card that came back: the tool, the intent its route has for it, and the texts it needs
/// in the order they are looked at.
type Action = (&'static str, &'static str, &'static [&'static str]);

const ACTIONS: [Action; 9] = [
    (
        "inventory.identify-recovered-item",
        "identify",
        &["catalogItemId", "productId"],
    ),
    (
        "inventory.inspect-recovered-item",
        "inspect",
        &["conditionGrade"],
    ),
    (
        "inventory.require-recovered-item-authenticity-review",
        "require-authenticity-review",
        &["policyVersion", "reasonCode"],
    ),
    (
        "inventory.complete-recovered-item-authenticity-review",
        "complete-authenticity-review",
        &["outcome", "reviewReference"],
    ),
    (
        "inventory.record-recovered-item-disposition-authority",
        "record-authority",
        &["legalOwner", "authorityKind", "policyVersion"],
    ),
    (
        "inventory.decide-recovered-item-disposition",
        "decide-disposition",
        &["disposition", "policyVersion", "reasonCode"],
    ),
    (
        "inventory.record-recovered-item-value",
        "record-value",
        &[
            "recoveryId",
            "recoveryType",
            "grossAmount",
            "costAmount",
            "currencyCode",
            "policyVersion",
        ],
    ),
    (
        "inventory.correct-recovered-item-source",
        "correct-source",
        &["correctedReturnShipmentId", "reason"],
    ),
    (
        "inventory.merge-recovered-item",
        "merge",
        &["canonicalRecoveredItemId", "reason"],
    ),
];

const fn tool(name: &'static str, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::POST, path),
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(ADJUST, ADJUSTMENTS),
        tool(ADD, INTAKE),
        tool(COMMIT, IMPORT_COMMIT),
        tool(ACTIONS[0].0, RECOVERED_ACTIONS),
        tool(ACTIONS[1].0, RECOVERED_ACTIONS),
        tool(ACTIONS[2].0, RECOVERED_ACTIONS),
        tool(ACTIONS[3].0, RECOVERED_ACTIONS),
        tool(ACTIONS[4].0, RECOVERED_ACTIONS),
        tool(ACTIONS[5].0, RECOVERED_ACTIONS),
        tool(ACTIONS[6].0, RECOVERED_ACTIONS),
        tool(ACTIONS[7].0, RECOVERED_ACTIONS),
        tool(ACTIONS[8].0, RECOVERED_ACTIONS),
    ],
    runs: |hosted| {
        Arc::new(Changes {
            db: hosted.database(NAME),
            marketplace: hosted.database(MARKETPLACE),
        })
    },
};

/// The databases of the changes, as their routes have them.
struct Changes {
    db: Pool,
    marketplace: Pool,
}

impl Runs for Changes {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(&call).await })
    }
}

impl Changes {
    async fn make(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let (dbs, caller) = ([&self.db, &self.marketplace], caller(call)?);
        let commits = &Commits::default();
        match call.tool.name {
            ADJUST => {
                tried(call, NO_DRY_ITEM)?;
                if call.arguments.contains_key(CONFIRMED) {
                    return Err(Stopped::told(NOT_CLOSED));
                }
                let account = call.own_account()?;
                let (attempt, change) = adjustment(call, &account)?;
                let made = adjustments::made(dbs, caller, None, commits, &attempt, &change).await;
                let made = made.map_err(refused)?;
                Ok(adjusted(&account, &made, change.what.delta()))
            }
            ADD => {
                let account = call.own_account()?;
                tried(call, NO_DRY_STOCK)?;
                let (attempt, asked) = delivery(call)?;
                let made = stock_intake::made(dbs, caller, None, commits, &attempt, &asked).await;
                let mut told = Map::from_iter([("accountId".to_owned(), account.into())]);
                if let Value::Object(made) = made.map_err(refused)? {
                    told.extend(made);
                }
                Ok(Value::Object(told))
            }
            COMMIT => {
                tried(call, NO_DRY_IMPORT)?;
                call.own_account()?;
                let batch = call.id("batchId", "imb")?;
                let attempt = named(call.text(KEY))?;
                let made = import_commits::made(dbs, caller, None, commits, &attempt, &batch).await;
                let job = made.map_err(refused)?;
                Ok(json!({
                    "receiptVersion": 1,
                    "jobId": job["jobId"],
                    "batchId": job["payload"]["batchId"],
                    "status": "accepted",
                }))
            }
            name => {
                let action = ACTIONS.iter().find(|(tool, ..)| *tool == name);
                let action = action.ok_or_else(|| Failed("a tool nobody runs".into()))?;
                let id = required(call, "id")?;
                let body = with(action, call)?;
                let done = recovered_changes::done(dbs, caller, None, commits, &body, &id).await?;
                Stopped::of(done)
            }
        }
    }
}

/// `rejectDryRun`: nothing here can only be tried.
fn tried(call: &ToolCall, words: &str) -> Result<(), Stopped> {
    if call.arguments.get("dryRun") == Some(&Value::Bool(true)) {
        return Err(Stopped::told(words));
    }
    Ok(())
}

/// `readRequiredString`
fn required(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| Stopped::Told(format!("{name} is required.")))
}

/// `withInventoryMutationAttempt`
fn named(key: Option<String>) -> Result<Attempt, Stopped> {
    mutations::attempt(key).ok_or_else(|| Stopped::told(NO_NAME))
}

/// Why a change was not made, in the words of its route. The card it stopped at is named by its place.
fn refused(stop: Stop) -> Stopped {
    let answer = match stop.answer() {
        Ok(answer) => answer,
        Err(failed) => return failed.into(),
    };
    if let Some(words) = of_a_line(&answer) {
        return Stopped::Told(words);
    }
    let made = |_| Failed("what was stopped is told as made".into()).into();
    Stopped::of(answer).map_or_else(|stopped| stopped, made)
}

/// What an action is done with, as its route is sent it.
fn with((_, intent, needed): &Action, call: &ToolCall) -> Result<Value, Stopped> {
    for name in *needed {
        required(call, name)?;
    }
    // Only a card has options, and they are looked at once it and its product are named.
    let options = call.arguments.get("selectedOptions");
    let options = options.and_then(Value::as_array);
    for option in options.into_iter().flatten() {
        for name in ["dimensionId", "optionId"] {
            let text = option.get(name).and_then(Value::as_str);
            if text.is_none_or(|text| js::trim(text).is_empty()) {
                return Err(Stopped::Told(format!("{name} is required.")));
            }
        }
    }
    let mut body = call.arguments.clone();
    body.insert("intent".into(), (*intent).into());
    Ok(Value::Object(body))
}

/// More or less of an item, under the name of the change.
fn adjustment(call: &ToolCall, account: &str) -> Result<(Attempt, Change), Stopped> {
    let given = |name: &str| call.arguments.contains_key(name);
    let attempt = named(Some(required(call, KEY)?))?;
    let delta = call.whole("quantityDelta", f64::MIN);
    let delta = delta.map_err(|NotWhole| Stopped::told(NO_DELTA))?;
    let delta = delta.filter(|delta| *delta != 0.0);
    let delta = delta.ok_or_else(|| Stopped::told(NO_DELTA))?;
    if delta < 0.0 && given("acquisitionOccurredAt") {
        return Err(Stopped::told(NOT_BOUGHT));
    }
    let item = call.id("inventoryItemId", "inv")?;
    let mut code = call.text("reasonCode");
    let mode = match call.text("collisionMode").as_deref() {
        Some("honor-offline") => Mode::HonorOffline,
        _ => Mode::ProtectOrders,
    };
    let role = call.acting.as_ref().map(|acting| acting.role_key.as_str());
    if mode == Mode::HonorOffline {
        let confirmed = call.arguments.get("confirmSellerCannotFulfill");
        let refusal = if delta > 0.0 {
            Some(ONLY_LESS)
        } else if !role.is_some_and(|role| DECIDERS.contains(&role)) {
            Some(NOT_THEIRS)
        } else if confirmed != Some(&Value::Bool(true)) {
            Some(UNCONFIRMED)
        } else if code.as_deref().is_some_and(|code| code != OFFLINE) {
            Some(NOT_OFFLINE)
        } else {
            None
        };
        if let Some(words) = refusal {
            return Err(Stopped::told(words));
        }
        code = Some(OFFLINE.to_owned());
    }
    let reason = required(call, "reason")?;
    let note = given("note").then(|| call.text("note"));
    let what = what(call, delta, mode, role).map_err(refused)?;
    let change = Change {
        account: account.to_owned(),
        item,
        reason,
        code,
        note,
        source: Value::Null,
        what,
    };
    Ok((attempt, change))
}

fn what(call: &ToolCall, delta: f64, mode: Mode, role: Option<&str>) -> Result<What, Stop> {
    let written = acquired::written(call.arguments.get("acquisitionOccurredAt"))?;
    let quantity = whole(&json!(delta)).ok_or(Stop::refused(adjustments::NOT_WHOLE))?;
    if quantity < 0 {
        return Ok(What::Less {
            quantity: -quantity,
            mode,
            role: role.map(str::to_owned),
        });
    }
    Ok(What::More {
        quantity,
        cost: None,
        acquired: Acquired::read(written)?,
    })
}

/// `itemReceipt`
fn adjusted(account: &str, made: &Value, delta: i64) -> Value {
    let id = made["itemId"].as_str().unwrap_or_default();
    let [whose, which] = [account, id].map(coerce::encode_uri_component);
    let collision = made.get("collision").filter(|plan| !plan.is_null());
    let status = collision.map_or("adjusted", |_| "hold-collision-recorded");
    let mut told = json!({
        "accountId": account,
        "id": id,
        "inventoryItemId": id,
        "version": made["version"],
        "status": status,
        "resourceUri": format!("chase-sets://inventory/{whose}/items/{which}"),
        "quantityDelta": delta,
    });
    if let Some(collision) = collision {
        told["collision"] = collision.clone();
    }
    told
}

/// The cards to count in, under the name of the change.
fn delivery(call: &ToolCall) -> Result<(Attempt, Asked), Stopped> {
    let mut body = call.arguments.clone();
    for name in ["accountId", KEY, "confirmationText", "dryRun"] {
        body.shift_remove(name);
    }
    let mut asked = Asked::checked(&Value::Object(body)).map_err(refused)?;
    asked.place = call.id("storageLocationId", "loc")?;
    Ok((named(Some(required(call, KEY)?))?, asked))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Acting, Answer, Caller};
    use http::StatusCode;

    const NAMED: &str = "0f8fad5b-d9cb-4a3b-8c1d-7072656d6961";

    fn call(name: &str, role: &str, arguments: Value) -> ToolCall {
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        let acting = Acting {
            membership_id: "mbr_1".into(),
            role_key: role.into(),
            session_id: None,
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        };
        ToolCall {
            tool: TOOLS.tools.iter().find(|tool| tool.name == name).unwrap(),
            arguments,
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: Vec::new(),
            }),
            acting: Some(acting),
            is_operators: false,
            origin: String::new(),
            trace: None,
        }
    }

    /// The arguments of a change, with others in the place of some.
    fn with_others(mut given: Value, others: &Value) -> Value {
        let others = others.as_object().unwrap().clone();
        given.as_object_mut().unwrap().extend(others);
        given
    }

    #[test]
    fn a_change_of_an_item_says_the_first_thing_that_is_wrong() {
        let asked = |role: &str, others: Value| {
            let given = json!({
                "inventoryItemId": "inv_1", "quantityDelta": -2, "reason": " Gone. ", KEY: NAMED,
            });
            adjustment(&call(ADJUST, role, with_others(given, &others)), "acc_1")
        };
        let (_, change) = asked("viewer", json!({})).unwrap();
        assert_eq!((change.reason.as_str(), change.what.delta()), ("Gone.", -2));
        assert_eq!((change.code, change.note), (None, None));
        let (_, change) = asked("viewer", json!({ "quantityDelta": 3, "note": " " })).unwrap();
        assert_eq!((change.what.delta(), change.note), (3, Some(None)));
        let sold = json!({ "collisionMode": "honor-offline", "confirmSellerCannotFulfill": true });
        let (_, change) = asked("manager", sold.clone()).unwrap();
        assert_eq!(change.code.as_deref(), Some(OFFLINE));
        for (role, others, words) in [
            ("owner", json!({ KEY: " " }), "idempotencyKey is required."),
            ("owner", json!({ KEY: "one" }), NO_NAME),
            (
                "owner",
                json!({ "quantityDelta": 0, "inventoryItemId": "" }),
                NO_DELTA,
            ),
            (
                "owner",
                json!({ "acquisitionOccurredAt": "", "inventoryItemId": "" }),
                NOT_BOUGHT,
            ),
            (
                "viewer",
                with_others(sold.clone(), &json!({ "inventoryItemId": "one" })),
                "inventoryItemId must start with inv_.",
            ),
            (
                "viewer",
                with_others(sold.clone(), &json!({ "quantityDelta": 1 })),
                ONLY_LESS,
            ),
            (
                "viewer",
                with_others(
                    sold.clone(),
                    &json!({ "confirmSellerCannotFulfill": false }),
                ),
                NOT_THEIRS,
            ),
            (
                "owner",
                with_others(
                    sold.clone(),
                    &json!({ "confirmSellerCannotFulfill": false, "reasonCode": "lost" }),
                ),
                UNCONFIRMED,
            ),
            (
                "owner",
                with_others(
                    sold.clone(),
                    &json!({ "reasonCode": "lost", "reason": " " }),
                ),
                NOT_OFFLINE,
            ),
            ("owner", json!({ "reason": " " }), "reason is required."),
            (
                "owner",
                json!({ "quantityDelta": 1e300, "reason": "More." }),
                adjustments::NOT_WHOLE,
            ),
        ] {
            let refused = asked(role, others.clone()).map(|_| ());
            assert_eq!(refused, Err(Stopped::told(words)), "{others}");
        }
    }

    #[test]
    fn a_change_is_told_with_the_address_of_its_item() {
        let made = json!({ "itemId": "inv 1", "version": 4, "collision": null });
        let told = adjusted("acc_1", &made, -2);
        assert_eq!(
            told,
            json!({
                "accountId": "acc_1", "id": "inv 1", "inventoryItemId": "inv 1", "version": 4,
                "status": "adjusted", "resourceUri": "chase-sets://inventory/acc_1/items/inv%201",
                "quantityDelta": -2,
            })
        );
        let made = json!({ "itemId": "inv_1", "version": 4, "collision": { "collisionId": "c" } });
        let told = adjusted("acc_1", &made, -2);
        assert_eq!(told["status"], "hold-collision-recorded");
        assert_eq!(told["collision"], made["collision"]);
    }

    #[test]
    fn an_action_needs_its_texts_in_their_order() {
        let sent = |name: &str, given: Value| {
            let action = ACTIONS.iter().find(|(tool, ..)| *tool == name).unwrap();
            with(action, &call(name, "platform-admin", given))
        };
        let identify = ACTIONS[0].0;
        let card = json!({ "catalogItemId": "cat_1", "productId": "p" });
        let sends = sent(identify, card.clone()).unwrap();
        assert_eq!(
            sends,
            with_others(card.clone(), &json!({ "intent": "identify" }))
        );
        let of = |options: Value| with_others(card.clone(), &json!({ "selectedOptions": options }));
        assert!(
            sent(
                identify,
                of(json!([{ "dimensionId": "a", "optionId": "b" }]))
            )
            .is_ok()
        );
        for (given, name) in [
            (
                of(json!([{ "dimensionId": "a", "optionId": " " }])),
                "optionId",
            ),
            (of(json!([{ "optionId": " " }])), "dimensionId"),
            (
                json!({ "productId": " ", "selectedOptions": [{}] }),
                "catalogItemId",
            ),
            (
                json!({ "catalogItemId": "c", "selectedOptions": [{}] }),
                "productId",
            ),
        ] {
            let words = format!("{name} is required.");
            assert_eq!(sent(identify, given), Err(Stopped::Told(words)));
        }
    }

    #[test]
    fn a_refusal_names_the_card_it_is_of() {
        assert_eq!(refused(Stop::refused(NO_DELTA)), Stopped::told(NO_DELTA));
        let failed = refused(Failed("no database".into()).into());
        assert!(matches!(failed, Stopped::Failed(_)));
        let line = json!({ "index": 1, "catalogItemId": "cat_2" });
        let error = json!({ "message": "It is not there.", "line": line });
        let answer = Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }));
        let words = of_a_line(&answer).unwrap();
        assert_eq!(words, "Line 2 (cat_2): It is not there. Nothing was added.");
    }
}
