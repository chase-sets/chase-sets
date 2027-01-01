//! What a request asks of a cart, and how it is answered: the parsers and the answers of `route.ts` of
//! the cart. A body is taken as JavaScript would take it.

use crate::{
    attempts::{CART_TARGET, MOST_COMMANDS},
    cart_state::{Refused, Seen, Wanted},
};
use chase_sets_api_mounts::{Answer, Failed, coerce};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// `MAX_ANONYMOUS_CART_LINES`
pub(crate) const MOST_GUEST_LINES: usize = 50;
pub(crate) const FAILED: &str = "Request failed.";
pub(crate) const CONFLICT: &str =
    "This Buy Cart change was already sent with different details. Nothing new was applied.";
pub(crate) const CHANGED: &str = "Your Buy Cart changed while this update was saving. Nothing was applied; review your cart and try again.";
pub(crate) const AMBIGUOUS: &str =
    "We could not confirm this Buy Cart change. Check your cart before sending it again.";
pub(crate) const FULL: &str =
    "This device has {limit} Buy Cart lines saved. Remove an item before adding another.";
const TOO_MANY_ADDED: &str = "Bulk cart adds are limited to 250 products.";
pub(crate) const TOO_MANY: &str = "A cart write carries 1 to 250 line commands.";

/// Why a request changes nothing.
#[derive(Debug, PartialEq)]
pub enum Stop {
    /// With its code and what its sender reads.
    Refused(&'static str, String),
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl Stop {
    pub fn invalid(refusal: Refused) -> Self {
        Self::Refused("validation_failed", refusal)
    }

    pub fn full() -> Self {
        let message = FULL.replace("{limit}", &MOST_GUEST_LINES.to_string());
        Self::Refused("anonymous_cart_limit_exceeded", message)
    }

    pub fn told(self) -> Result<Answer, Failed> {
        match self {
            Self::Refused(code, message) => {
                Ok(Answer::error(StatusCode::BAD_REQUEST, code, &message))
            }
            Self::Failed(failed) => Err(failed),
        }
    }
}

/// What one command changes.
#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    Add(Add),
    Count {
        line: String,
        quantity: f64,
    },
    Choose {
        line: String,
        wanted: Wanted,
        availability: &'static str,
    },
    Remove {
        line: String,
    },
    /// These copies of a line were ordered, and leave these carts too. No request can ask for it.
    TakeOut {
        line: String,
        copies: f64,
        carts: Vec<String>,
    },
}

/// `CheckoutCartAddCommandInput`. The words and the picture somebody sends are not read.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Add {
    pub item: String,
    pub product: String,
    /// Each dimension and its option, as sent.
    pub options: Vec<(String, String)>,
    pub quantity: f64,
    pub wanted: Wanted,
}

impl Command {
    /// As an attempt records it.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Add(_) => "add",
            Self::Count { .. } => "quantity",
            Self::Choose { .. } => "fulfillment",
            Self::Remove { .. } | Self::TakeOut { .. } => "remove",
        }
    }

    pub fn line(&self) -> Option<&str> {
        match self {
            Self::Add(_) => None,
            Self::Count { line, .. }
            | Self::Choose { line, .. }
            | Self::Remove { line }
            | Self::TakeOut { line, .. } => Some(line),
        }
    }
}

/// The ways to change a cart, each a route.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Way {
    Add,
    AddMany,
    Commands,
    Count,
    Choose,
    Remove,
}

/// One request: `CartAttemptWrite`.
#[derive(Debug, PartialEq)]
pub struct Write {
    pub kind: &'static str,
    pub target: String,
    pub commands: Vec<Command>,
}

/// A conversion that throws in JavaScript, which its sender is told nothing of.
fn unreadable() -> Failed {
    Failed("a value of the request cannot be made a text".into())
}

/// `String(value)`, or none for null and what is not there.
pub(crate) fn text(value: Option<&Value>) -> Result<Option<String>, Failed> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value) => coerce::string(value).map(Some).ok_or_else(unreadable),
    }
}

fn trimmed(value: Option<&Value>) -> Result<Option<String>, Failed> {
    let text = text(value)?;
    let text = text.as_deref().map(js::trim);
    Ok(text.filter(|text| !text.is_empty()).map(str::to_owned))
}

/// `Number(value ?? 0)`
fn number(value: Option<&Value>) -> Result<f64, Failed> {
    match value {
        None => Ok(0.0),
        Some(value) => coerce::number(value).ok_or_else(unreadable),
    }
}

/// `parseLineId`
fn line(value: &str) -> Result<String, Stop> {
    let line = js::trim(value);
    if !line.starts_with("cli_") {
        return Err(Stop::invalid("lineId must start with cli_.".into()));
    }
    Ok(line.to_owned())
}

fn is_listed(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

/// `parseVersionSelection`
pub(crate) fn options(value: Option<&Value>) -> Result<Vec<(String, String)>, Failed> {
    let entries = value.and_then(Value::as_array).into_iter().flatten();
    let entries = entries.filter_map(|entry| {
        let entry = entry.as_object()?;
        Some((entry.get("dimensionId")?, entry.get("optionId")?))
    });
    let said = |value| text(Some(value)).map(Option::unwrap_or_default);
    entries
        .map(|(dimension, option)| Ok((said(dimension)?, said(option)?)))
        .collect()
}

/// `parseFulfillmentMode` and `parseSelectedListingSnapshot`
fn wanted(body: &Value) -> Result<Wanted, Failed> {
    let listing = trimmed(body.get("lockedListingId"))?;
    let mode = body.get("fulfillmentMode");
    Ok(Wanted {
        is_locked: listing.is_some() || mode.is_some_and(|mode| mode == "locked-listing"),
        listing,
        preference: trimmed(body.get("sellerPreferenceId"))?,
        seen: match body.get("selectedListingSnapshot") {
            Some(said) if is_listed(said) => seen(said)?,
            _ => None,
        },
    })
}

pub(crate) fn seen(said: &Value) -> Result<Option<Seen>, Failed> {
    let Some(listing) = trimmed(said.get("listingId"))? else {
        return Ok(None);
    };
    let text = |name| text(said.get(name));
    let version = said
        .get("listingStreamVersion")
        .filter(|said| !said.is_null());
    Ok(Some(Seen {
        listing,
        seller: text("sellerAccountId")?,
        seller_name: text("sellerDisplayName")?,
        seller_slug: text("sellerSlug")?,
        amount: text("priceAmount")?,
        currency: text("priceCurrencyCode")?,
        version: version.map(|version| number(Some(version))).transpose()?,
        source: text("source")?,
    }))
}

/// `parseCartLineBody`
fn add(body: &Value) -> Result<Command, Failed> {
    Ok(Command::Add(Add {
        item: text(body.get("catalogItemId"))?.unwrap_or_default(),
        product: text(body.get("productId"))?.unwrap_or_default(),
        options: options(body.get("selectedOptions"))?,
        quantity: number(body.get("quantity"))?,
        wanted: wanted(body)?,
    }))
}

/// `parseFulfillmentCommand`
fn choose(line: String, body: &Value) -> Result<Command, Failed> {
    const STATES: [&str; 3] = ["unavailable", "changed", "waiting-for-supply"];
    let state = body.get("availabilityState").and_then(Value::as_str);
    let known = STATES.into_iter().find(|known| state == Some(known));
    Ok(Command::Choose {
        line,
        wanted: wanted(body)?,
        availability: known.unwrap_or("available"),
    })
}

fn count(line: String, body: &Value) -> Result<Command, Failed> {
    let quantity = number(body.get("quantity"))?;
    Ok(Command::Count { line, quantity })
}

/// `parseCartCommand`
fn command(said: &Value) -> Result<Command, Stop> {
    if !is_listed(said) {
        return Err(Stop::invalid("Cart commands must be objects.".into()));
    }
    let of_line = || line(&text(said.get("lineId"))?.unwrap_or_default());
    match said.get("type").and_then(Value::as_str) {
        Some("add") => Ok(add(said)?),
        Some("quantity") => Ok(count(of_line()?, said)?),
        Some("fulfillment") => Ok(choose(of_line()?, said)?),
        Some("remove") => Ok(Command::Remove { line: of_line()? }),
        _ => Err(Stop::invalid(
            "Cart command type must be add, quantity, fulfillment or remove.".into(),
        )),
    }
}

/// `readJsonBody`: what is no object asks nothing.
pub fn body(bytes: &[u8]) -> Value {
    let body = coerce::parse(bytes).filter(Value::is_object);
    body.unwrap_or_else(|| Map::new().into())
}

impl Way {
    /// What a body asks. `named` is the line in the path.
    pub fn write(self, body: &Value, named: &str) -> Result<Write, Stop> {
        let cart = |kind, commands| {
            let target = CART_TARGET.to_owned();
            Write {
                kind,
                target,
                commands,
            }
        };
        let of_line = |kind, command: fn(String, &Value) -> Result<Command, Failed>| {
            let target = line(named)?;
            let commands = vec![command(target.clone(), body)?];
            Ok(Write {
                kind,
                target,
                commands,
            })
        };
        let listed = |name: &str, too_many: &str| {
            let list = body.get(name).and_then(Value::as_array);
            let list = list.map(Vec::as_slice).unwrap_or_default();
            if list.len() > MOST_COMMANDS {
                return Err(Stop::Refused("cart_attempt_too_large", too_many.to_owned()));
            }
            Ok(list)
        };
        match self {
            Self::Add => Ok(cart("cart.add-line", vec![add(body)?])),
            Self::AddMany => {
                let lines = listed("lines", TOO_MANY_ADDED)?.iter();
                let commands = lines.filter(|line| is_listed(line)).map(add);
                Ok(cart("cart.add-lines", commands.collect::<Result<_, _>>()?))
            }
            Self::Commands => {
                let commands = listed("commands", TOO_MANY)?.iter().map(command);
                Ok(cart("cart.commands", commands.collect::<Result<_, _>>()?))
            }
            Self::Count => of_line("cart.set-quantity", count),
            Self::Choose => of_line("cart.set-fulfillment", choose),
            Self::Remove => of_line("cart.remove-line", |line, _| Ok(Command::Remove { line })),
        }
    }

    /// What its sender reads of an attempt's result: `unresolvedAttemptResponse`, and the answers of
    /// each route.
    pub fn told(self, result: Value) -> Answer {
        let refused = |code: &str, message: &Value, status, result| {
            let error = json!({ "code": code, "message": message });
            Answer::new(status, json!({ "error": error, "attempt": result }))
        };
        let unresolved = match result["ownerStatus"].as_str() {
            Some("committed") => None,
            Some("conflict") => Some(("checkout_attempt_conflict", CONFLICT)),
            Some("failed-safe") => Some(("cart_changed", CHANGED)),
            _ => Some(("checkout_attempt_ambiguous", AMBIGUOUS)),
        };
        if let Some((code, message)) = unresolved {
            return refused(code, &message.into(), StatusCode::CONFLICT, result);
        }
        let (status, named) = match self {
            Self::AddMany => return Answer::ok(added(result)),
            Self::Commands => {
                return Answer::ok(json!({ "status": "completed", "attempt": result }));
            }
            Self::Add => (StatusCode::CREATED, "added"),
            Self::Count => (StatusCode::OK, "quantity-updated"),
            Self::Choose => (StatusCode::OK, "fulfillment-updated"),
            Self::Remove => (StatusCode::OK, "removed"),
        };
        let line = result["vector"][0].clone();
        if line["outcome"] == "succeeded" {
            let (id, version) = (&line["lineId"], &line["version"]);
            let told = json!({ "id": id, "version": version, "status": named, "attempt": result });
            return Answer::new(status, told);
        }
        let message = match &line["message"] {
            Value::Null => FAILED.into(),
            message => message.clone(),
        };
        if line["outcome"] == "conflict" {
            return refused("cart_line_conflict", &message, StatusCode::CONFLICT, result);
        }
        refused(
            "validation_failed",
            &message,
            StatusCode::BAD_REQUEST,
            result,
        )
    }
}

/// `bulkAddResponse`
fn added(result: Value) -> Value {
    let lines = result["vector"].as_array().map(Vec::as_slice);
    let lines = lines.unwrap_or_default().iter().map(|line| {
        let is_done = line["outcome"] == "succeeded";
        let or = |value: &Value, other: Value| if is_done { value.clone() } else { other };
        json!({
            "index": line["index"],
            "lineId": or(&line["lineId"], Value::Null),
            "status": or(&line["status"], "failed".into()),
            "message": if is_done { &Value::Null } else { &line["message"] },
        })
    });
    let lines: Vec<Value> = lines.collect();
    let count = |status: &str| lines.iter().filter(|line| line["status"] == status).count();
    json!({
        "status": "completed",
        "requestedLineCount": lines.len(),
        "addedLineCount": count("added"),
        "mergedLineCount": count("merged"),
        "failedLineCount": count("failed"),
        "lines": lines,
        "attempt": result,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refusal<T: std::fmt::Debug>(told: Result<T, Stop>) -> (&'static str, String) {
        match told.unwrap_err() {
            Stop::Refused(code, message) => (code, message),
            Stop::Failed(failed) => ("failed", failed.0),
        }
    }

    #[test]
    fn a_line_is_read_as_javascript_reads_it() {
        let body = json!({
            "catalogItemId": 7, "productId": null, "quantity": "0x10", "lockedListingId": " lst_1 ",
            "selectedOptions": [null, "x", [], { "dimensionId": "form" }, { "dimensionId": null, "optionId": 3 }],
            "selectedListingSnapshot": { "listingId": " lst_1", "listingStreamVersion": "2", "priceAmount": 3.5 },
        });
        let Write {
            kind,
            target,
            commands,
        } = Way::Add.write(&body, "").unwrap();
        assert_eq!((kind, target.as_str()), ("cart.add-line", "cart"));
        let [Command::Add(add)] = &commands[..] else {
            panic!("one line");
        };
        assert_eq!((add.item.as_str(), add.product.as_str()), ("7", ""));
        assert_eq!(add.quantity, 16.0);
        assert_eq!(add.options, [(String::new(), "3".to_owned())]);
        assert!(add.wanted.is_locked);
        let seen = add.wanted.seen.as_ref().unwrap();
        assert_eq!(
            (seen.version, seen.amount.as_deref()),
            (Some(2.0), Some("3.5"))
        );
        for none in [
            json!("lst_1"),
            json!({}),
            json!({ "listingId": " " }),
            json!([]),
            Value::Null,
        ] {
            let body = json!({ "selectedListingSnapshot": none });
            assert_eq!(wanted(&body).unwrap().seen, None);
        }
        let Command::Add(empty) = add_of(&json!({})) else {
            panic!("a line");
        };
        assert_eq!(empty, Add::default());
        let odd = json!({ "catalogItemId": { "toString": 1 } });
        assert_eq!(refusal(Way::Add.write(&odd, "")).0, "failed");
    }

    fn add_of(body: &Value) -> Command {
        add(body).unwrap()
    }

    #[test]
    fn a_list_of_changes_is_whole_or_refused() {
        let write = |body: Value| Way::Commands.write(&body, "");
        let told = write(json!({ "commands": [
            { "type": "quantity", "lineId": " cli_1", "quantity": 2 },
            { "type": "fulfillment", "lineId": "cli_1", "availabilityState": "changed" },
            { "type": "remove", "lineId": "cli_1" },
            { "type": "add" },
        ] }));
        let names: Vec<_> = told.unwrap().commands.iter().map(Command::name).collect();
        assert_eq!(names, ["quantity", "fulfillment", "remove", "add"]);
        let kind = "Cart command type must be add, quantity, fulfillment or remove.";
        for (commands, message) in [
            (json!([null]), "Cart commands must be objects."),
            (json!(["add"]), "Cart commands must be objects."),
            (json!([[]]), kind),
            (json!([{ "type": "checkout" }]), kind),
            (
                json!([{ "type": "remove", "lineId": "sll_1" }]),
                "lineId must start with cli_.",
            ),
            (
                json!([{ "type": "remove" }]),
                "lineId must start with cli_.",
            ),
        ] {
            let told = refusal(write(json!({ "commands": commands })));
            assert_eq!(told, ("validation_failed", message.to_owned()));
        }
        assert!(
            write(json!({ "commands": "add" }))
                .unwrap()
                .commands
                .is_empty()
        );
        let many = vec![json!({}); MOST_COMMANDS + 1];
        let told = refusal(write(json!({ "commands": many })));
        assert_eq!(told, ("cart_attempt_too_large", TOO_MANY.to_owned()));
        let told = refusal(Way::AddMany.write(&json!({ "lines": many }), ""));
        assert_eq!(told, ("cart_attempt_too_large", TOO_MANY_ADDED.to_owned()));
        let lines = json!({ "lines": [1, null, {}, []] });
        assert_eq!(Way::AddMany.write(&lines, "").unwrap().commands.len(), 2);
        assert_eq!(
            refusal(Way::Remove.write(&json!({}), "x")).0,
            "validation_failed"
        );
    }

    #[test]
    fn a_result_is_told_as_each_route_tells_it() {
        let result = |outcome: &str, status: Value, message: Value| {
            json!({ "ownerStatus": "committed", "vector": [{ "index": 0, "command": "add", "outcome": outcome,
                "lineId": "cli_1", "status": status, "message": message, "version": 3 }] })
        };
        let merged = result("succeeded", "merged".into(), Value::Null);
        let told = Way::Add.told(merged.clone());
        assert_eq!(told.status, StatusCode::CREATED);
        assert_eq!(
            (
                &told.body["id"],
                &told.body["status"],
                &told.body["version"]
            ),
            (&json!("cli_1"), &json!("added"), &json!(3))
        );
        let told = Way::AddMany.told(merged.clone()).body;
        assert_eq!(
            (&told["mergedLineCount"], &told["failedLineCount"]),
            (&json!(1), &json!(0))
        );
        assert_eq!(
            told["lines"],
            json!([{ "index": 0, "lineId": "cli_1", "status": "merged", "message": null }])
        );
        assert_eq!(Way::Commands.told(merged).body["status"], "completed");
        let failed = result("error", Value::Null, "No.".into());
        let told = Way::Count.told(failed.clone());
        assert_eq!(
            (told.status, &told.body["error"]["message"]),
            (StatusCode::BAD_REQUEST, &json!("No."))
        );
        let told = Way::AddMany.told(failed).body;
        assert_eq!(
            told["lines"],
            json!([{ "index": 0, "lineId": null, "status": "failed", "message": "No." }])
        );
        let gone = result("conflict", Value::Null, "Gone.".into());
        let told = Way::Remove.told(gone);
        assert_eq!(
            (told.status, &told.body["error"]["code"]),
            (StatusCode::CONFLICT, &json!("cart_line_conflict"))
        );
        for (status, code) in [
            ("conflict", "checkout_attempt_conflict"),
            ("failed-safe", "cart_changed"),
            ("ambiguous", "checkout_attempt_ambiguous"),
        ] {
            let told = Way::Commands.told(json!({ "ownerStatus": status }));
            assert_eq!(
                (told.status, &told.body["error"]["code"]),
                (StatusCode::CONFLICT, &json!(code))
            );
        }
    }

    #[test]
    fn a_body_that_is_no_object_asks_nothing() {
        for bytes in [&b""[..], b"[1]", b"null", b"{", b"\"a\""] {
            assert_eq!(body(bytes), json!({}));
        }
        assert_eq!(body(br#"{"a":1}"#), json!({ "a": 1 }));
    }
}
