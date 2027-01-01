//! What agents do with the shipments of a sale at `/mcp`: the changes of `mcp.ts` of `shipments`. The key of a call is the
//! name of its attempt, as at the routes, so both tell the same of it.

use crate::{
    NAME,
    actions::{self, State, is_order_cancelled},
    agents::address,
    changes::{self, Stop},
    label_request::Asked,
    labels::{KEY_USED, Maker},
    next_step::Key,
    packing::{Command, number},
    recovery::{self, FAILED},
    routes::{
        self, BUY_LABEL, CANCEL, DELIVER, DISPATCH, EXCEPTION, ONE_SOLD, PACK, START, VOID_LABEL,
    },
    setup::acting_for,
    shipments::{self, NOT_FOUND, Side},
};
use chase_sets_api_mounts::{
    Commits, Failed,
    agent_tools::{NotWhole, Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_easypost::EasyPost;
use chase_sets_event_store::{Context, Pool};
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const ADVANCE: &str = "fulfillment.advance-shipment";
const BUY: &str = "fulfillment.purchase-label";
const GIVE_BACK: &str = "fulfillment.void-label";
const CALL_OFF: &str = "fulfillment.cancel-shipment";
const SEND: &str = "fulfillment.dispatch-shipment";
const REPORT: &str = "fulfillment.raise-shipment-exception";

pub(crate) const NO_DRY_SHIPPING: &str =
    "dryRun is not supported for fulfillment shipment MCP writes yet.";
pub(crate) const NO_COUNT: &str = "packageCount must be a positive integer.";

/// What the next step can be besides the first one. A key that was used at one of these routes is told its result.
const STEPS: &[(Method, &str)] = &[
    (Method::POST, PACK),
    (Method::POST, BUY_LABEL),
    (Method::POST, VOID_LABEL),
    (Method::POST, CANCEL),
    (Method::POST, DISPATCH),
    (Method::POST, DELIVER),
    (Method::POST, routes::RETURN),
    (Method::POST, EXCEPTION),
];

/// What a tool that only does what its own route does makes besides.
const NO_MORE: &[(Method, &str)] = &[];

/// Each also reads the seller's page of the shipment.
const fn tool(name: &'static str, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::POST, path),
        answers_once: false,
        reads_too: &[ONE_SOLD],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(ADVANCE, START),
        tool(BUY, BUY_LABEL),
        tool(GIVE_BACK, VOID_LABEL),
        tool(CALL_OFF, CANCEL),
        tool(SEND, DISPATCH),
        tool(REPORT, EXCEPTION),
    ],
    runs: |hosted| {
        Arc::new(Shipping {
            db: hosted.database(NAME),
            easypost: routes::account(|setting| hosted.setting(setting.name)),
        })
    },
};

struct Shipping {
    db: Pool,
    /// The account that labels are bought with, where this host has it.
    easypost: Option<EasyPost>,
}

impl Runs for Shipping {
    fn makes_too(&self, tool: &Tool) -> Option<&'static [(Method, &'static str)]> {
        match tool.name {
            ADVANCE => self.easypost.as_ref().map(|_| STEPS),
            BUY | GIVE_BACK => self.easypost.as_ref().map(|_| NO_MORE),
            _ => Some(NO_MORE),
        }
    }

    /// A carrier is asked for a label only after a commit, so the databases know by then that something was sent.
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(&call).await })
    }
}

/// What a call asks for besides the step.
#[derive(Debug, PartialEq)]
struct Request {
    count: f64,
    service: Option<String>,
    sender: Option<Value>,
    recipient: Option<Value>,
    reason: Option<String>,
    package: Option<Value>,
    kind: Option<String>,
    notes: Option<String>,
}

impl Request {
    fn read(call: &ToolCall) -> Result<Self, Stopped> {
        let count = match call.whole("packageCount", 1.0) {
            Ok(count) => count.unwrap_or(1.0),
            Err(NotWhole) => return Err(Stopped::told(NO_COUNT)),
        };
        let given = |name: &str| call.arguments.get(name).filter(|given| !given.is_null());
        Ok(Self {
            count,
            service: call.text("serviceLevel"),
            sender: given("sender").map(postal),
            recipient: given("recipient").map(postal),
            reason: call.text("overrideReason"),
            package: given("package").map(package),
            kind: call.text("exceptionType"),
            notes: call.text("notes"),
        })
    }

    /// As its hash is taken of it. What was not said of a problem is not there.
    fn told(&self) -> Value {
        let mut told = json!({
            "packageCount": number(self.count),
            "serviceLevel": self.service,
            "sender": self.sender,
            "recipient": self.recipient,
            "overrideReason": self.reason,
            "package": self.package,
            "notes": self.notes,
        });
        if let Some(kind) = &self.kind {
            told["exceptionType"] = kind.as_str().into();
        }
        told
    }

    /// The label it asks for.
    fn label(&self) -> Asked {
        Asked {
            service: self.service.clone(),
            sender: self.sender.as_ref().map(kept),
            recipient: self.recipient.as_ref().map(kept),
            reason: self.reason.clone().unwrap_or_default(),
            package: self.package.clone(),
        }
    }
}

/// `readAddress`
fn postal(given: &Value) -> Value {
    let text = |names: &[&str], or: &str| {
        let mut given = names.iter().filter_map(|name| given.get(name)?.as_str());
        given.next().unwrap_or(or).to_owned()
    };
    let maybe = |names: &[&str]| {
        let given = names.iter().filter_map(|name| given.get(name)?.as_str());
        let mut given = given.filter(|text| !js::trim(text).is_empty());
        given.next().map(str::to_owned)
    };
    json!({
        "name": text(&["name"], ""),
        "company": maybe(&["company"]),
        "street1": text(&["street1", "line1"], ""),
        "street2": maybe(&["street2", "line2"]),
        "city": text(&["city"], ""),
        "state": text(&["state"], ""),
        "postalCode": text(&["postalCode"], ""),
        "country": text(&["country"], "US"),
        "phone": maybe(&["phone"]),
        "email": maybe(&["email"]),
    })
}

/// An address under the names a shipment keeps.
fn kept(postal: &Value) -> Value {
    let mut kept = postal.clone();
    if let Some(kept) = kept.as_object_mut() {
        for (is, was) in [("line1", "street1"), ("line2", "street2")] {
            let line = kept.remove(was).unwrap_or_default();
            kept.insert(is.to_owned(), line);
        }
    }
    kept
}

/// `readPackage`, whose sizes are numbers.
fn package(given: &Value) -> Value {
    let size = |name: &str| number(given.get(name).and_then(Value::as_f64).unwrap_or(f64::NAN));
    json!({
        "lengthInches": size("lengthInches"),
        "widthInches": size("widthInches"),
        "heightInches": size("heightInches"),
        "weightOunces": size("weightOunces"),
    })
}

/// `ACTION_BY_COMMAND`: what the command of an earlier attempt was, as an action.
pub(crate) fn action_of(command: &str) -> Option<&'static str> {
    Some(match command {
        "start-packing" => "start-packing",
        "prepare-package" => "complete-packing",
        "purchase-usps-label" => "buy-label",
        "void-label" => "void-label",
        "cancel-shipment" => "cancel-shipment",
        "dispatch-shipment" => "dispatch",
        "deliver-shipment" => "record-delivery",
        "return-shipment" => "return",
        "raise-shipment-exception" => "raise-exception",
        _ => return None,
    })
}

impl Shipping {
    async fn make(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let asked = match call.tool.name {
            ADVANCE => None,
            BUY => Some("buy-label"),
            GIVE_BACK => Some("void-label"),
            CALL_OFF => Some("cancel-shipment"),
            SEND => Some("dispatch"),
            REPORT => Some("raise-exception"),
            _ => return Err(Failed("a tool nobody runs".into()).into()),
        };
        if call.arguments.get("dryRun") == Some(&Value::Bool(true)) {
            return Err(Stopped::told(NO_DRY_SHIPPING));
        }
        let caller = call.caller.as_ref();
        let caller = caller.ok_or_else(|| Failed("a change that nobody makes".into()))?;
        let account = call.own_account()?;
        let shipment = call.id("shipmentId", "shp")?;
        let request = Request::read(call)?;
        let context = acting_for(caller, None);
        let step = Step {
            shipping: self,
            context: &context,
            request: &request,
            key: Key {
                tenant: &context.tenant_id,
                seller: &account,
                shipment: &shipment,
                key: call.key(),
            },
        };
        let (action, done) = step.take(asked).await.map_err(refused)?;
        let mut told = json!({
            "accountId": account,
            "id": shipment,
            "shipmentId": shipment,
            "version": done.version,
            "status": actions::result(action),
            "resourceUri": address(&account, &shipment),
            "action": action,
        });
        if let Some(tracking) = done.tracking {
            told["trackingIdentifier"] = tracking.into();
        }
        Ok(told)
    }
}

fn refused(stop: Stop) -> Stopped {
    match stop {
        Stop::Told(words) => Stopped::Told(words.into_owned()),
        Stop::Disputed(words) => Stopped::told(words),
        Stop::Failed(why) => why.into(),
    }
}

/// What a step came to.
struct Done {
    version: Value,
    /// Of a label that was bought.
    tracking: Option<String>,
}

/// `runSellerShipmentAction`
struct Step<'a> {
    shipping: &'a Shipping,
    context: &'a Context,
    request: &'a Request,
    key: Key<'a>,
}

impl Step<'_> {
    /// Takes the step that is asked for, or the next one. The key decides what is done, and the page only what a new
    /// key may start.
    async fn take(&self, asked: Option<&'static str>) -> Result<(&'static str, Done), Stop> {
        let (db, key) = (&self.shipping.db, &self.key);
        let page = shipments::detail(db, Side::Seller, key.seller, key.shipment).await?;
        let page = page.ok_or(Stop::told(NOT_FOUND))?;
        let text = |column: &str| page.get(column).and_then(Value::as_str);
        let conflicts = page.get("conflicts").and_then(Value::as_array);
        let state = State {
            status: text("status").unwrap_or_default(),
            label: text("label_status").unwrap_or("not-purchased"),
            is_cancelled: conflicts.is_some_and(|all| all.iter().any(is_order_cancelled)),
            hold: text("payment_hold"),
        };
        // Read after the page: when that shows already what this key did, its result is found here.
        let prior = recovery::found(db, [key.tenant, key.seller], key.shipment, key.key).await;
        let prior = prior.map_err(|words| match words {
            FAILED => Failed("what became of an earlier attempt could not be read".into()).into(),
            words => Stop::told(words),
        })?;
        let is_finished = prior["receiptKind"] != "absent";
        let done = prior["commandKind"].as_str().and_then(action_of);
        let next = || match (is_finished, done, state.next()) {
            (true, Some(done), _) => Ok(done),
            (true, None, _) => Err(Stop::told(KEY_USED)),
            (false, _, Some(next)) => Ok(next),
            (false, _, None) => Err(state.held().unwrap_or_else(|| {
                let words = format!(
                    "Shipment status {} has no seller next action.",
                    state.status
                );
                Stop::Told(words.into())
            })),
        };
        let (action, chosen) = match asked {
            // A key that was sent for the next step keeps the one it chose, also when that was never made.
            None => {
                let request = self.request.told();
                let action = key.choose(db, self.context, &request, next).await?;
                (action, Some(action))
            }
            Some(asked) => (asked, key.chosen(db).await?),
        };
        let is_other = chosen.is_some_and(|chosen| chosen != action);
        if is_other || (is_finished && done != Some(action)) {
            return Err(Stop::told(KEY_USED));
        }
        if !is_finished {
            state.allows(action)?;
        }
        Ok((action, self.act(action).await?))
    }

    async fn act(&self, action: &str) -> Result<Done, Stop> {
        let (shipping, key) = (self.shipping, &self.key);
        let request = self.request;
        let command = match action {
            "buy-label" | "void-label" => {
                let easypost = shipping.easypost.as_ref();
                let easypost =
                    easypost.ok_or_else(|| Failed("no account at the carrier".into()))?;
                let maker = Maker::new(
                    &shipping.db,
                    easypost,
                    self.context,
                    key.shipment,
                    key.key,
                    Commits::default(),
                );
                let (version, tracking) = if action == "buy-label" {
                    let (version, tracking) = maker.buy(&request.label()).await?;
                    (version, Some(tracking))
                } else {
                    (maker.void().await?, None)
                };
                return Ok(Done {
                    version: version.into(),
                    tracking,
                });
            }
            "start-packing" => Command::Start,
            "complete-packing" => Command::Pack(request.count),
            "cancel-shipment" => Command::Cancel,
            "dispatch" => Command::Dispatch,
            "record-delivery" => Command::Deliver,
            "return" => Command::Return(None),
            _ => Command::Except {
                kind: request.kind.clone().unwrap_or_else(|| "other".into()),
                notes: request.notes.clone(),
            },
        };
        let (db, commits) = (&shipping.db, Commits::default());
        let made = changes::made(db, self.context, key.shipment, key.key, commits, &command);
        Ok(Done {
            version: made.await?,
            tracking: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The value is that of `next-step-choice.ts` for the same request.
    #[test]
    fn a_request_is_told_by_all_it_says() {
        let address = json!({
            "name": "Ann",
            "line1": "1 Main St",
            "line2": " ",
            "city": "Austin",
            "state": "TX",
            "postalCode": "78701",
            "country": "US",
            "phone": "",
        });
        let size = json!({ "lengthInches": 6.5, "widthInches": 4, "heightInches": 0.75, "weightOunces": 3.2 });
        let request = Request {
            count: 2.0,
            service: Some("Priority".into()),
            sender: Some(postal(&address)),
            recipient: Some(postal(&address)),
            reason: Some("Moved".into()),
            package: Some(package(&size)),
            kind: Some("lost".into()),
            notes: Some("caf\u{e9}".into()),
        };
        let key = Key {
            tenant: "tnt_1",
            seller: "acc_1",
            shipment: "shp_1",
            key: "3f0c2a5e-1b7d-4c9a-8e21-0a1b2c3d4e5f",
        };
        assert_eq!(
            key.hash(&request.told()),
            "117b5b9abdd9e424542ee2b6d8cd0a11b4aad0833a5154f4581592a89e36f91f"
        );
        let label = request.label();
        let sender = label.sender.unwrap();
        assert_eq!(sender["line1"], "1 Main St");
        assert_eq!(sender["line2"], Value::Null);
        assert!(sender.get("street1").is_none());
    }
}
