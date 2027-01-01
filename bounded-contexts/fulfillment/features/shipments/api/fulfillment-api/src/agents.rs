//! What agents read of Fulfillment at `/mcp`: the `mcp.ts` of its features. Each tool tells what a route tells, and the
//! read of that route finds it.

use crate::{
    NAME, preferences, returns,
    routes::{BOUGHT, EXPECTED, INTAKE, ONE_BOUGHT, ONE_SOLD, ORDERING, PREFERENCES, SOLD},
    shipments::{self, NOT_FOUND, Side},
};
use chase_sets_api_mounts::{
    Failed,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce::encode_uri_component,
};
use chase_sets_event_store::Pool;
use http::{Method, StatusCode};
use serde_json::{Map, Value, json};
use std::sync::Arc;

const LIST_SHIPMENTS: &str = "fulfillment.list-shipments";
const GET_TRACKING: &str = "fulfillment.get-tracking";
const ONE_SHIPMENT: &str = "chase-sets://fulfillment/{accountId}/shipments/{shipmentId}";
const GET_PREFERENCES: &str = "fulfillment.get-channel-shipping-preferences";
/// Operators' own.
const GET_QUEUE: &str = "fulfillment.get-return-intake-queue";
const RESOLVE: &str = "fulfillment.resolve-return-intake";

/// What is told of an address with nothing in one of its places.
pub(crate) const UNSUPPORTED: &str = "Unsupported fulfillment shipment resource URI.";
pub(crate) const NEITHER_SIDE: &str = "side must be purchase or sale.";

const fn tool(name: &'static str, path: &'static str, reads_too: &'static [&'static str]) -> Tool {
    Tool {
        name,
        same_as: (Method::GET, path),
        answers_once: false,
        reads_too,
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(LIST_SHIPMENTS, BOUGHT, &[SOLD]),
        tool(GET_TRACKING, ONE_BOUGHT, &[ONE_SOLD]),
        tool(ONE_SHIPMENT, ONE_BOUGHT, &[ONE_SOLD]),
        tool(GET_PREFERENCES, PREFERENCES, &[]),
        tool(GET_QUEUE, INTAKE, &[]),
        tool(RESOLVE, EXPECTED, &[]),
    ],
    runs: |hosted| {
        Arc::new(Agents {
            db: hosted.database(NAME),
            ordering: hosted.database(ORDERING),
        })
    },
};

struct Agents {
    db: Pool,
    ordering: Pool,
}

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.answer(&call).await })
    }
}

impl Agents {
    async fn answer(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let db = &self.db;
        match call.tool.name {
            LIST_SHIPMENTS => self.shipments(call).await,
            GET_TRACKING => {
                let account = call.own_account()?;
                let id = call.id("shipmentId", "shp")?;
                let mut shipment = self.shipment(&account, &id).await?;
                Ok(tracking(&account, &id, &mut shipment))
            }
            ONE_SHIPMENT => {
                let part = |name| {
                    let part = call.arguments.get(name).and_then(Value::as_str);
                    let part = part.filter(|part| !part.is_empty());
                    part.ok_or_else(|| Stopped::told(UNSUPPORTED))
                };
                let shipment = self.shipment(part("accountId")?, part("shipmentId")?);
                Ok(shipment.await?.into())
            }
            GET_PREFERENCES => {
                let account = call.own_account()?;
                let answer = preferences::read(db, &self.ordering, &account).await?;
                if answer.status == StatusCode::SERVICE_UNAVAILABLE {
                    // They are told what to do about it too, in one text.
                    let of = |name: &str| answer.body["error"][name].as_str().unwrap_or_default();
                    let words = format!("{} {}", of("message"), of("nextAction"));
                    return Err(Stopped::Told(words));
                }
                let mut told = Map::new();
                told.insert("accountId".into(), account.into());
                if let Value::Object(read) = Stopped::of(answer)? {
                    told.extend(read);
                }
                Ok(told.into())
            }
            GET_QUEUE => {
                let facility = required(call, "facilityId")?;
                let mut told = Map::new();
                told.insert("facilityId".into(), facility.as_str().into());
                told.extend(returns::waiting(db, &facility).await?);
                Ok(told.into())
            }
            RESOLVE => {
                let facility = required(call, "facilityId")?;
                let identifier = required(call, "identifier")?;
                // That there is none, or more than one, is what was found.
                Ok(returns::expected(db, &facility, &identifier).await?.body)
            }
            _ => Err(Failed("a tool nobody runs".into()).into()),
        }
    }

    /// What an account is sent, or what it sends.
    async fn shipments(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let account = call.own_account()?;
        let named = call.text("side");
        let (named, side) = match named.as_deref().unwrap_or("purchase") {
            "purchase" | "buyer" => ("purchase", Side::Buyer),
            "sale" | "seller" => ("sale", Side::Seller),
            _ => return Err(Stopped::told(NEITHER_SIDE)),
        };
        let query = call.asked(50, &[])?;
        let page = Stopped::of(shipments::page(&self.db, side, &account, &query).await?)?;
        Ok(json!({
            "accountId": account,
            "side": named,
            "items": page["items"],
            "total": page["total"],
            "count": page["count"],
        }))
    }

    /// A shipment as whichever side of it the account is on reads it.
    async fn shipment(&self, account: &str, id: &str) -> Result<Map<String, Value>, Stopped> {
        for side in [Side::Buyer, Side::Seller] {
            if let Some(shipment) = shipments::detail(&self.db, side, account, id).await? {
                return Ok(shipment);
            }
        }
        Err(Stopped::told(NOT_FOUND))
    }
}

/// `readRequiredString`
fn required(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| Stopped::Told(format!("{name} is required.")))
}

/// How far a parcel has come.
fn tracking(account: &str, id: &str, shipment: &mut Map<String, Value>) -> Value {
    let mut of = |column: &str| shipment.get_mut(column).map(Value::take);
    json!({
        "accountId": account,
        "shipmentId": id,
        "status": of("status"),
        "carrierName": of("carrier_name"),
        "trackingIdentifier": of("tracking_identifier"),
        "labelStatus": of("label_status"),
        "dispatchedAt": of("dispatched_at"),
        "deliveredAt": of("delivered_at"),
        "returnedAt": of("returned_at"),
        "exceptionRaisedAt": of("exception_raised_at"),
        "currentExceptionType": of("current_exception_type"),
        "currentExceptionNotes": of("current_exception_notes"),
        "providerEvents": of("postage_provider_events"),
        "resourceUri": format!(
            "chase-sets://fulfillment/{}/shipments/{}",
            encode_uri_component(account),
            encode_uri_component(id)
        ),
    })
}
