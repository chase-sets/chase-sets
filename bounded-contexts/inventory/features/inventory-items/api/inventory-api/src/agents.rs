//! What agents read of Inventory at `/mcp`: the `mcp.ts` of its features and `stock-intake-mcp.ts`. Each tool tells what a
//! route tells, and the read of that route finds it.

use crate::{
    NAME, Row, attempts, cards, distinct, imports,
    items::{self, Availability, Narrowed},
    mutations::Stop,
    recovered,
    routes::{
        ATTEMPT, IMPORT, IMPORT_SOURCES, INTAKE_CARDS, INTAKE_COST, ITEM, ITEMS, LOCATIONS,
        PRICING, RECOVERED, RECOVERED_METRICS,
    },
    stock_intake, text,
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const LIST_ITEMS: &str = "inventory.list-items";
const ONE_ITEM: &str = "chase-sets://inventory/{accountId}/items/{inventoryItemId}";
const LIST_SOURCES: &str = "inventory.list-import-sources";
const GET_IMPORT: &str = "inventory.get-import-batch";
const ONE_IMPORT: &str = "chase-sets://inventory/{accountId}/import-batches/{batchId}";
const LIST_CARDS: &str = "inventory.list-intake-cards";
const PREVIEW_COST: &str = "inventory.preview-stock-cost";
const GET_ATTEMPT: &str = "inventory.get-mutation-attempt";
const LIST_RECOVERED: &str = "inventory.list-recovered-items";
const GET_METRICS: &str = "inventory.get-recovered-item-metrics";

/// What is told of an address with nothing in one of its places.
pub(crate) const NO_ITEM: &str = "Unsupported inventory item resource URI.";
pub(crate) const NO_IMPORT: &str = "Unsupported inventory import batch resource URI.";
pub(crate) const NO_AVAILABILITY: &str = "availability must be available, held, or out-of-stock.";

/// Every place of an account, archived ones too, because they may still hold items.
const PLACES: &str = "SELECT storage_location_id, name, is_archived FROM inventory_storage_locations \
    WHERE account_id = $1 ORDER BY is_archived ASC, name ASC";

/// How a tool is told of a place: by its id, or by its name, which another place may have too.
pub(crate) struct Place {
    id: &'static str,
    name: &'static str,
    /// Whether it is to take new stock, which an archived one does not.
    takes_stock: bool,
}

/// Where items are.
const HELD: Place = Place {
    id: "storageLocationId",
    name: "storageLocationName",
    takes_stock: false,
};
/// Where the stock of a file goes that does not say.
pub(crate) const USUAL: Place = Place {
    id: "defaultStorageLocationId",
    name: "defaultStorageLocationName",
    takes_stock: true,
};

const fn tool(
    name: &'static str,
    method: Method,
    path: &'static str,
    reads_too: &'static [&'static str],
) -> Tool {
    Tool {
        name,
        same_as: (method, path),
        answers_once: false,
        reads_too,
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(LIST_ITEMS, Method::GET, ITEMS, &[LOCATIONS]),
        tool(ONE_ITEM, Method::GET, ITEM, &[]),
        tool(LIST_SOURCES, Method::GET, IMPORT_SOURCES, &[]),
        tool(GET_IMPORT, Method::GET, IMPORT, &[]),
        tool(ONE_IMPORT, Method::GET, IMPORT, &[]),
        tool(LIST_CARDS, Method::GET, INTAKE_CARDS, &[]),
        // It is sent what to work out, and stores nothing.
        tool(PREVIEW_COST, Method::POST, INTAKE_COST, &[]),
        tool(GET_ATTEMPT, Method::GET, ATTEMPT, &[]),
        tool(LIST_RECOVERED, Method::GET, RECOVERED, &[]),
        tool(GET_METRICS, Method::GET, RECOVERED_METRICS, &[]),
    ],
    runs: |hosted| {
        Arc::new(Agents {
            db: hosted.database(NAME),
            pricing: hosted.database(PRICING),
        })
    },
};

struct Agents {
    db: Pool,
    pricing: Pool,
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
            LIST_ITEMS => self.items(call).await,
            ONE_ITEM => {
                let [account, id] = addressed(call, "inventoryItemId", NO_ITEM)?;
                Stopped::of(items::single(db, account, id).await?)
            }
            LIST_SOURCES => {
                call.own_account()?;
                let sources = Stopped::of(imports::sources())?;
                Ok(json!({ "items": sources["items"], "total": sources["total"] }))
            }
            GET_IMPORT => {
                let account = call.own_account()?;
                let id = call.id("batchId", "imb")?;
                import(db, &account, &id).await
            }
            ONE_IMPORT => {
                let [account, id] = addressed(call, "batchId", NO_IMPORT)?;
                import(db, account, id).await
            }
            LIST_CARDS => {
                let account = call.own_account()?;
                let ids = call.arguments.get("catalogItemIds");
                let ids = ids.and_then(Value::as_array).into_iter().flatten();
                let ids = distinct(ids.filter_map(Value::as_str));
                let cards = cards::ways(db, &account, ids).await?;
                let cards = cards.map_err(Stopped::Told)?;
                let count = cards.len();
                Ok(json!({ "accountId": account, "items": cards, "total": count, "count": count }))
            }
            PREVIEW_COST => self.cost(call).await,
            GET_ATTEMPT => {
                // Whatever is wrong, there is one answer.
                let known = attempt(db, call).await.unwrap_or_else(|stopped| {
                    if let Stopped::Failed(why) = stopped {
                        tracing::warn!(%why, "What became of an attempt could not be read.");
                    }
                    None
                });
                known.ok_or_else(|| Stopped::told(attempts::UNAVAILABLE))
            }
            LIST_RECOVERED => {
                let status = call.text("status").unwrap_or_default();
                let query = call.asked(50, &[("status", &status)])?;
                Stopped::of(recovered::list(db, caller(call)?, &query).await?)
            }
            GET_METRICS => Stopped::of(recovered::metrics(db).await?),
            _ => Err(Failed("a tool nobody runs".into()).into()),
        }
    }

    /// The stock of an account, or some of it.
    async fn items(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let db = &self.db;
        let account = call.own_account()?;
        let query = call.asked(50, &[])?;
        let card = call.id_if_any("catalogItemId", "cat")?;
        let product = call.text("productId");
        let place = place(db, call, &account, &HELD).await?;
        let availability = call.text("availability").or_else(|| call.text("status"));
        let availability = match availability.as_deref() {
            None => None,
            Some("available") => Some(Availability::Available),
            Some("held") => Some(Availability::Held),
            Some("out-of-stock") => Some(Availability::Out),
            Some(_) => return Err(Stopped::told(NO_AVAILABILITY)),
        };
        let narrowed = Narrowed {
            card: card.as_deref(),
            product: product.as_deref(),
            place: place.as_deref(),
            availability,
        };
        let items = items::list_of(db, &account, &query, narrowed).await?;
        let items = Stopped::of(items)?;
        Ok(json!({
            "accountId": account,
            "items": items["items"],
            "total": items["total"],
            "count": items["count"],
        }))
    }

    /// What each card of a delivery cost.
    async fn cost(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let account = call.own_account()?;
        let mut body = call.arguments.clone();
        body.shift_remove("accountId");
        let worked_out =
            stock_intake::worked_out(&self.db, &self.pricing, &Value::Object(body)).await;
        let answer = worked_out.map(Answer::ok).or_else(|stop| match stop {
            // Nothing is changed here, so no other change was first: a read was cut off.
            Stop::Overtaken(why) => Err(Failed(why.into_owned())),
            stop => stop.answer(),
        })?;
        if let Some(words) = of_a_line(&answer) {
            return Err(Stopped::Told(words));
        }
        let mut told = Row::from_iter([("accountId".to_owned(), account.into())]);
        if let Value::Object(cost) = Stopped::of(answer)? {
            told.extend(cost);
        }
        Ok(Value::Object(told))
    }
}

/// `lineRefused`: a refusal of one card, by its place in what was sent.
pub(crate) fn of_a_line(answer: &Answer) -> Option<String> {
    let error = &answer.body["error"];
    let at = error["line"]["index"].as_u64()? + 1;
    let card = error["line"]["catalogItemId"].as_str()?;
    let message = error["message"].as_str()?;
    Some(format!("Line {at} ({card}): {message} Nothing was added."))
}

/// An import with the first of its rows.
async fn import(db: &Pool, account: &str, id: &str) -> Result<Value, Stopped> {
    Stopped::of(imports::single(db, account, id, &Query::parse(None)).await?)
}

async fn attempt(db: &Pool, call: &ToolCall) -> Result<Option<Value>, Stopped> {
    call.own_account()?;
    let Some(id) = call.text("attemptId") else {
        return Ok(None);
    };
    Ok(attempts::known(db, caller(call)?, &id).await?)
}

pub(crate) fn caller(call: &ToolCall) -> Result<&Caller, Failed> {
    let caller = call.caller.as_ref();
    caller.ok_or_else(|| Failed("a tool was called by nobody".into()))
}

/// `resolveStorageLocationId` and `resolveDefaultStorageLocationId`: the id of the place a call names, if it names one.
pub(crate) async fn place(
    db: &Pool,
    call: &ToolCall,
    account: &str,
    asked: &Place,
) -> Result<Option<String>, Stopped> {
    if let Some(id) = call.id_if_any(asked.id, "loc")? {
        return Ok(Some(id));
    }
    let Some(name) = call.text(asked.name) else {
        return Ok(None);
    };
    let places = rows::all(db, PLACES, &[Bind::Text(account)]).await?;
    called(&places, &name, asked).map(Some)
}

fn called(places: &[Row], name: &str, asked: &Place) -> Result<String, Stopped> {
    let folded = |name: &str| js::trim(name).to_lowercase();
    let mut found = Vec::new();
    for place in places {
        if asked.takes_stock && place.get("is_archived") != Some(&Value::Bool(false)) {
            continue;
        }
        let (id, its) = (text(place, "storage_location_id")?, text(place, "name")?);
        if folded(its) == folded(name) {
            found.push((id, its));
        }
    }
    match found.as_slice() {
        [(id, _)] => Ok((*id).to_owned()),
        [] => Err(Stopped::Told(format!(
            "No {}storage location named \"{name}\" was found for this account.",
            if asked.takes_stock { "active " } else { "" }
        ))),
        found => {
            let found = found.iter().map(|(id, its)| format!("{id} ({its})"));
            let found = found.collect::<Vec<_>>().join(", ");
            Err(Stopped::Told(format!(
                "Multiple storage locations are named \"{name}\": {found}. Provide {} to disambiguate.",
                asked.id
            )))
        }
    }
}

/// Whose something is and which, as an address names them. The host has seen that the account is the caller's.
fn addressed<'a>(
    call: &'a ToolCall,
    name: &str,
    unsupported: &str,
) -> Result<[&'a str; 2], Stopped> {
    let part = |name| {
        let part = call.arguments.get(name).and_then(Value::as_str);
        let part = part.filter(|part| !part.is_empty());
        part.ok_or_else(|| Stopped::told(unsupported))
    };
    Ok([part("accountId")?, part(name)?])
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::StatusCode;

    #[test]
    fn a_place_is_found_by_a_name_only_it_has() {
        let place = |id: &str, name: &str| {
            let is_archived = id == "loc_3";
            let place =
                json!({ "storage_location_id": id, "name": name, "is_archived": is_archived });
            place.as_object().unwrap().clone()
        };
        let places = [
            place("loc_1", "Main"),
            place("loc_2", " BOX \u{c9} "),
            place("loc_3", "main "),
            place("loc_4", "Box \u{e9}"),
        ];
        let held = |name| called(&places[..3], name, &HELD);
        assert_eq!(held("box \u{e9}"), Ok("loc_2".into()));
        let several = "Multiple storage locations are named \"MAIN\": loc_1 (Main), loc_3 (main ). \
            Provide storageLocationId to disambiguate.";
        assert_eq!(held("MAIN"), Err(Stopped::told(several)));
        let none = "No storage location named \"Attic\" was found for this account.";
        assert_eq!(held("Attic"), Err(Stopped::told(none)));
        let usual = |name| called(&places, name, &USUAL);
        assert_eq!(usual("MAIN"), Ok("loc_1".into()));
        let several = "Multiple storage locations are named \"box \u{e9}\": loc_2 ( BOX \u{c9} ), loc_4 (Box \u{e9}). \
            Provide defaultStorageLocationId to disambiguate.";
        assert_eq!(usual("box \u{e9}"), Err(Stopped::told(several)));
        let none = "No active storage location named \"Attic\" was found for this account.";
        assert_eq!(usual("Attic"), Err(Stopped::told(none)));
        let odd = called(&[Row::new()], "Main", &HELD);
        assert!(matches!(odd, Err(Stopped::Failed(_))));
    }

    #[test]
    fn a_card_that_is_refused_is_named_by_its_place() {
        let refused = |error| Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }));
        let line = json!({
            "code": "stock_intake_line_refused",
            "message": "Count between 1 and 10000 copies.",
            "line": { "index": 2, "catalogItemId": "cat_1" },
        });
        let words = "Line 3 (cat_1): Count between 1 and 10000 copies. Nothing was added.";
        assert_eq!(of_a_line(&refused(line)).as_deref(), Some(words));
        let whole = json!({ "code": "validation_failed", "message": "Invalid receipt cost." });
        assert_eq!(of_a_line(&refused(whole)), None);
    }
}
