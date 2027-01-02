//! What an agent that shops does with a checkout: `create_checkout`, `update_checkout`, `complete_checkout` and
//! `cancel_checkout` of `checkout.ts`. None takes a payment. An agent begins a checkout for its buyer, who goes
//! on with it at the page it is told of.

use super::{AgentCheckouts, Found, LASTS, Untold, let_in, refused_as};
use crate::{
    Row,
    session_cancel::cancelled,
    session_change::Chooser,
    session_entry::{Card, Entry},
    session_start::{self, Handed},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_agent_documents_api::envelope::{Message, error};
use chase_sets_api_mounts::{Caller, Commits, Failed, launch::Checkout};
use chase_sets_event_store::{Context, Trace};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

const MANAGE: &str = "orders.manage";
const NOT_YET: &str = "Checkout is closed until public launch.";

/// The codes of what an agent asks for that there is no checkout of.
const INVALID: &str = "invalid_request";
const TOO_MANY: &str = "multiple_line_items_unsupported";
const UNCOUNTED: &str = "invalid_quantity";
const OTHER_UNIT: &str = "quantity_unit_mismatch";
const UNKEYED: &str = "checkout_attempt_required";
const GONE: &str = "item_unavailable";
const OVER: &str = "checkout_expired";
const NOT_CHANGED: &str = "line_items_update_unsupported";

/// A checkout an agent wants to begin.
#[derive(Debug)]
pub struct Begin {
    listing: String,
    quantity: f64,
    entry: Entry,
    /// What its key is known by.
    key: String,
    session: String,
}

impl Begin {
    fn new(listing: String, quantity: f64, buyer: &str, key: &str) -> Result<Self, Failed> {
        let source = json!({ "type": "buy-now", "listingId": listing, "quantity": quantity });
        let named = js::stringify(&json!([buyer, key, listing]));
        let named = Sha256::digest(named);
        let named: String = named.iter().map(|byte| format!("{byte:02x}")).collect();
        Ok(Self {
            entry: Entry::told(&json!({ "source": source }), None)?,
            key: URL_SAFE_NO_PAD.encode(Sha256::digest(key)),
            session: format!("chk_{}", &named[..28]),
            listing,
            quantity,
        })
    }

    pub fn listing(&self) -> &str {
        &self.listing
    }
}

fn refused(code: &'static str) -> Untold {
    Untold::Refused(refused_as(code))
}

impl AgentCheckouts {
    fn is_open(&self) -> Result<(), Untold> {
        match self.checkout {
            Checkout::Closed => Err(Untold::Refused(error(Message::error(
                "checkout_closed",
                NOT_YET,
            )))),
            _ => Ok(()),
        }
    }

    /// `expiredWrite`: what an agent is told that goes on with a checkout which is over. Whatever else is
    /// wrong is told once its key is known.
    pub async fn is_over(&self, id: &str, caller: Option<&Caller>) -> Option<Value> {
        let found = self.load(id, caller?).await.ok()?;
        match goes_on(&found) {
            Err(Untold::Refused(told)) => Some(told),
            _ => None,
        }
    }

    /// `create_checkout`, up to where it asks what there is. `key` is the one its request came with.
    pub fn wants(
        &self,
        asked: &Value,
        key: &str,
        caller: Option<&Caller>,
    ) -> Result<Begin, Untold> {
        let caller = let_in(caller, MANAGE)?;
        self.is_open()?;
        let lines = lines(asked).map_err(refused)?;
        let [(listing, quantity)] = &lines[..] else {
            return Err(refused(TOO_MANY));
        };
        if key.is_empty() {
            return Err(refused(UNKEYED));
        }
        let begin = Begin::new(listing.clone(), *quantity, &caller.account_id, key);
        begin.map_err(Untold::Failed)
    }

    /// What the same key has begun before.
    pub async fn begun(&self, begin: &Begin, caller: &Caller) -> Result<Option<Found>, Untold> {
        let context = by(caller, None);
        let commits = Commits::default();
        let who = self.chooser("", caller, &context, &commits);
        let session = session_start::begun(&who, &begin.entry, &begin.key).await?;
        match session {
            Some(session) => (self.session(&session, &caller.account_id).await).map(Some),
            None => Ok(None),
        }
    }

    /// Begins it with a Listing as Discovery has it, if anybody may still buy as many. Beside the checkout it
    /// tells what Ordering said it comes to.
    pub async fn begin(
        &self,
        begin: Begin,
        listing: Option<Row>,
        caller: &Caller,
        trace: Option<Trace>,
    ) -> Result<(Found, Value), Untold> {
        let listing = listing.filter(|listing| {
            let left = listing.get("visible_quantity").and_then(Value::as_f64);
            left.is_some_and(|left| left >= begin.quantity)
        });
        let listing = listing.ok_or_else(|| refused(GONE))?;
        let text = |name: &str| {
            let text = listing.get(name).and_then(Value::as_str);
            text.map(str::to_owned).unwrap_or_default()
        };
        let card = Card {
            item: text("catalog_catalog_item_id"),
            product: text("product_id"),
            options: options(listing.get("selected_options")),
            quantity: begin.quantity,
        };
        let context = by(caller, trace);
        // Nobody is told of a commit: the answer has the checkout as it is now.
        let commits = Commits::default();
        let who = self.chooser("", caller, &context, &commits);
        let handed = Handed {
            entry: &begin.entry,
            listing: &text("listing_id"),
            card: &card,
            key: &begin.key,
            session: begin.session,
            lasts: LASTS,
        };
        let (session, preview) = session_start::hand_over(&who, &self.others, handed).await?;
        let found = self.session(&session, &caller.account_id).await?;
        Ok((found, preview))
    }

    /// `update_checkout`: what a checkout is of cannot be changed, only said again.
    pub async fn said_again(
        &self,
        id: &str,
        asked: &Value,
        caller: Option<&Caller>,
    ) -> Result<Found, Untold> {
        let found = self.gone_on(id, caller).await?;
        let lines = lines(asked).map_err(refused)?;
        let known = found.lines();
        let is_same = |((listing, quantity), known): (&(String, f64), &Value)| {
            known["listingId"] == **listing && known["quantity"].as_f64() == Some(*quantity)
        };
        if lines.len() == known.len() && lines.iter().zip(known).all(is_same) {
            Ok(found)
        } else {
            Err(refused(NOT_CHANGED))
        }
    }

    /// `complete_checkout`: its buyer pays at the page they are told of, so nothing changes here.
    pub async fn gone_on(&self, id: &str, caller: Option<&Caller>) -> Result<Found, Untold> {
        let caller = let_in(caller, MANAGE)?;
        self.is_open()?;
        let found = self.load(id, caller).await?;
        goes_on(&found)?;
        Ok(found)
    }

    /// `cancel_checkout`. An agent that has signed nothing is only told how the checkout stands.
    pub async fn cancelled(
        &self,
        id: &str,
        is_signed: bool,
        caller: Option<&Caller>,
        trace: Option<Trace>,
    ) -> Result<Found, Untold> {
        let caller = let_in(caller, MANAGE)?;
        let found = self.load(id, caller).await?;
        if found.is_cancelled() || !is_signed {
            return Ok(found);
        }
        let context = by(caller, trace);
        let commits = Commits::default();
        let who = self.chooser(id, caller, &context, &commits);
        let trace = context.trace.clone();
        let ended = cancelled(&who, caller, &self.others.holds, trace).await?;
        Ok(Found::now(ended.session, &caller.account_id))
    }

    fn chooser<'a>(
        &'a self,
        session: &'a str,
        caller: &'a Caller,
        context: &'a Context,
        commits: &'a Commits,
    ) -> Chooser<'a> {
        Chooser {
            db: &self.db,
            commits,
            context,
            session,
            buyer: &caller.account_id,
        }
    }
}

fn by(caller: &Caller, trace: Option<Trace>) -> Context {
    Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace,
    }
}

/// `assertHandoffLive`
fn goes_on(found: &Found) -> Result<(), Untold> {
    if !found.is_cancelled() && found.is_expired() {
        return Err(refused(OVER));
    }
    Ok(())
}

/// What a tool's arguments say a checkout is of, as the body of a route would: `normalizeLineItems`. Null
/// where they say something else.
pub fn said_of(arguments: &Map<String, Value>) -> Value {
    let is_only = arguments
        .keys()
        .all(|name| name == "id" || name == "checkout");
    let checkout = arguments.get("checkout").filter(|_| is_only);
    checkout.cloned().unwrap_or_default()
}

/// `normalizeLineItems`: the Listing of each line and how many of it, or the code of what is wrong.
fn lines(asked: &Value) -> Result<Vec<(String, f64)>, &'static str> {
    let asked = asked.as_object().ok_or(INVALID)?;
    let is_only = asked.keys().all(|name| name == "line_items");
    let lines = asked.get("line_items").and_then(Value::as_array);
    let lines = lines.filter(|_| is_only).ok_or(INVALID)?;
    lines.iter().map(line).collect()
}

fn line(line: &Value) -> Result<(String, f64), &'static str> {
    let listing = text(&line["item"]["id"]).ok_or(INVALID)?;
    let quantity = line["quantity"].as_f64();
    let quantity = quantity.filter(|quantity| quantity.fract() == 0.0 && *quantity >= 1.0);
    let quantity = quantity.ok_or(UNCOUNTED)?;
    let is_known = |unit: &Value| {
        unit.is_object() && unit["unit"] == "C62" && unit["scale"].as_f64() == Some(0.0)
    };
    if line
        .get("quantity_unit")
        .is_some_and(|unit| !is_known(unit))
    {
        return Err(OTHER_UNIT);
    }
    Ok((listing, quantity))
}

/// `readString`
fn text(value: &Value) -> Option<String> {
    let text = js::trim(value.as_str()?);
    (!text.is_empty()).then(|| text.to_owned())
}

/// `readSelectedOptions`
fn options(value: Option<&Value>) -> Vec<(String, String)> {
    let options = value.and_then(Value::as_array).into_iter().flatten();
    let options = options.filter_map(Value::as_object).map(|option| {
        let said = |names: [&str; 2]| {
            let mut said = names.iter().filter_map(|name| option.get(*name));
            let said = said.find(|said| !said.is_null());
            said.and_then(text).unwrap_or_default()
        };
        (
            said(["dimensionId", "dimension_id"]),
            said(["optionId", "option_id"]),
        )
    });
    options.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tool_is_told_of_a_checkout_as_a_route_is() {
        let line = json!({ "line_items": [{ "item": { "id": "lst_1" }, "quantity": 1 }] });
        let of = |arguments: Value| lines(&said_of(arguments.as_object().unwrap()));
        let one = Ok(vec![("lst_1".to_owned(), 1.0)]);
        assert_eq!(of(json!({ "checkout": line })), one);
        assert_eq!(of(json!({ "id": 1, "checkout": line })), one);
        for wrong in [
            json!({}),
            json!({ "id": "chk_1" }),
            json!({ "checkout": line, "more": 1 }),
            json!({ "checkout": [] }),
            line,
        ] {
            assert_eq!(of(wrong.clone()), Err(INVALID), "{wrong}");
        }
    }

    #[test]
    fn a_line_is_a_listing_and_how_many_of_it() {
        let of = |line: Value| lines(&json!({ "line_items": [line] }));
        let one = |quantity: Value| json!({ "item": { "id": " lst_1 " }, "quantity": quantity });
        assert_eq!(of(one(json!(2))), Ok(vec![("lst_1".into(), 2.0)]));
        assert_eq!(of(one(json!(2.0))), Ok(vec![("lst_1".into(), 2.0)]));
        for quantity in [json!(0), json!(-1), json!(1.5), json!("1"), json!(null)] {
            assert_eq!(of(one(quantity.clone())), Err(UNCOUNTED), "{quantity}");
        }
        for (unit, is_right) in [
            (json!({ "unit": "C62", "scale": 0 }), true),
            (json!({ "unit": "C62", "scale": -0.0, "more": 1 }), true),
            (json!({ "unit": "C62" }), false),
            (json!({ "unit": "C62", "scale": "0" }), false),
            (json!({ "unit": "KGM", "scale": 0 }), false),
            (json!([]), false),
            (json!(null), false),
        ] {
            let mut line = one(json!(1));
            line["quantity_unit"] = unit.clone();
            let told = of(line);
            assert_eq!(told.is_ok(), is_right, "{unit}");
            assert!(is_right || told == Err(OTHER_UNIT), "{unit}");
        }
        for wrong in [
            json!({ "quantity": 1 }),
            json!({ "item": "lst_1", "quantity": 1 }),
            json!({ "item": { "id": " " }, "quantity": 1 }),
            json!("lst_1"),
            json!(null),
        ] {
            assert_eq!(of(wrong.clone()), Err(INVALID), "{wrong}");
        }
        for wrong in [
            json!([]),
            json!({}),
            json!({ "line_items": {} }),
            json!({ "id": "chk_1", "line_items": [] }),
        ] {
            assert_eq!(lines(&wrong), Err(INVALID), "{wrong}");
        }
        assert_eq!(lines(&json!({ "line_items": [] })), Ok(vec![]));
    }

    #[test]
    fn a_key_opens_one_session_for_each_buyer_and_listing() {
        let of = |listing: &str, quantity, buyer, key| {
            Begin::new(listing.into(), quantity, buyer, key).unwrap()
        };
        let begin = of("lst_1", 1.0, "acc_1", "key 1");
        // `sessionIdOverride` and `entryAttempt.attemptId` of the same.
        assert_eq!(begin.session, "chk_014a82282c977f855054acd5ca82");
        assert_eq!(begin.key, "Inul8sbJEJ_lxEoGlvOTN5YHSTo3f1Iu4n2aeuMifYk");
        let more = of("lst_1", 2.0, "acc_1", "key 1");
        assert_eq!((&more.session, &more.key), (&begin.session, &begin.key));
        assert_ne!(more.entry.hash(), begin.entry.hash());
        for other in [
            of("lst_2", 1.0, "acc_1", "key 1"),
            of("lst_1", 1.0, "acc_2", "key 1"),
            of("lst_1", 1.0, "acc_1", "key 2"),
        ] {
            assert_ne!(other.session, begin.session);
        }
    }

    #[test]
    fn options_are_read_under_either_name() {
        let given = json!([
            { "dimensionId": " a ", "optionId": "1" },
            { "dimension_id": "b", "option_id": "2" },
            { "dimensionId": null, "dimension_id": "c", "optionId": 3 },
            "none",
        ]);
        let expected = [("a", "1"), ("b", "2"), ("c", "")];
        let expected = expected.map(|(one, other)| (one.to_owned(), other.to_owned()));
        assert_eq!(options(Some(&given)), expected);
        assert_eq!(options(Some(&json!({}))), []);
        assert_eq!(options(None), []);
    }
}
