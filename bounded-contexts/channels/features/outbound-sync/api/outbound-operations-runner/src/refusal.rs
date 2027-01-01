//! What eBay said when it refused to change a listing, as a line for the log
//! (`ebay-publication/api/refusal-log.ts`): the operation itself keeps only one of our own
//! codes. Never says a token, an offer number or an answer that refused nothing.
use crate::offer::{INVENTORY, number, truthy};
use crate::safe_integer;
use chase_sets_channels_ebay::{Answered, Call};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

// eBay decides how much it says.
const MOST: usize = 5;
const LONGEST: usize = 300;

/// The operation that asked.
#[derive(Debug, Clone, Copy)]
pub struct Asking<'a> {
    pub operation: &'a str,
    pub connection: &'a str,
    pub listing: &'a str,
}

/// A call as the log names it.
pub struct Called {
    changes: bool,
    name: String,
}

impl Called {
    pub fn of(call: &Call, path: &str) -> Self {
        let method = match call {
            Call::Get => "GET",
            Call::Put(_) => "PUT",
            Call::Post(_) => "POST",
        };
        let path = path.strip_prefix(INVENTORY).unwrap_or(path);
        let mut parts = path.trim_start_matches('/').splitn(3, '/');
        let mut name = format!("{method} {}", parts.next().unwrap_or_default());
        if parts.next().is_some() {
            name += "/{id}";
        }
        if let Some(rest) = parts.next() {
            name = format!("{name}/{rest}");
        }
        Self {
            changes: !matches!(call, Call::Get),
            name,
        }
    }
}

/// The line for an answer, or for the status of one that could not be read. None where nothing
/// was refused, and for a read that got no answer.
pub fn line(
    asking: Asking<'_>,
    called: &Called,
    answered: Result<&Answered, Option<u16>>,
) -> Option<String> {
    let refused = match answered {
        Ok(answered) if !answered.ok() => {
            let status = f64::from(answered.status);
            Some(vec![part(status, answered.errors(), Value::Null)])
        }
        _ if !called.changes => return None,
        Ok(answered) => refused(answered),
        Err(_) => None,
    };
    if refused.as_ref().is_some_and(Vec::is_empty) {
        return None;
    }
    let what = if refused.is_some() {
        "[channels] eBay refused a change to a listing"
    } else {
        "[channels] eBay's answer to a change of a listing could not be read"
    };
    let mut said = json!({
        "operationId": asking.operation,
        "connectionId": asking.connection,
        "channelListingId": asking.listing,
        "call": called.name,
    });
    if let Some(refused) = refused {
        said["refused"] = refused.into();
    } else if let Some(status) = answered.map_or_else(|status| status, |said| Some(said.status)) {
        said["status"] = status.into();
    }
    Some(format!("{what} {}", js::stringify(&said)))
}

/// `refusedParts` of a success. eBay answers for each part, and a refused part does not make
/// the whole answer an error. None when it does not say whether the change was made.
fn refused(answered: &Answered) -> Option<Vec<Value>> {
    let answer = &answered.body;
    let parts = list(&answer["responses"]);
    if !parts.is_empty() {
        let taken = |part: &Value| {
            let status = part["statusCode"].as_f64();
            status == Some(200.0) || status == Some(204.0)
        };
        let refused = parts.iter().filter(|part| !taken(part)).take(MOST);
        let told = refused.map(|refused| {
            let about = if truthy(&refused["offerId"]) {
                "offer"
            } else {
                "item"
            };
            let status = number(&refused["statusCode"]);
            part(status, &refused["errors"], about.into())
        });
        return Some(told.collect());
    }
    // An ended listing is answered with its number.
    if truthy(&answer["listingId"]) {
        return Some(Vec::new());
    }
    let errors = match &answer["errors"] {
        Value::Null => &answer["warnings"],
        errors => errors,
    };
    let status = f64::from(answered.status);
    (!list(errors).is_empty()).then(|| vec![part(status, errors, Value::Null)])
}

fn part(status: f64, errors: &Value, about: Value) -> Value {
    let errors = list(errors).iter().take(MOST).map(|error| {
        let parameters = list(&error["parameters"]).iter().take(MOST);
        let parameters = parameters.map(|parameter| {
            json!({ "name": short(&parameter["name"]), "value": short(&parameter["value"]) })
        });
        json!({
            "errorId": safe_integer(&error["errorId"]),
            "message": short(&error["message"]),
            "longMessage": short(&error["longMessage"]),
            "parameters": parameters.collect::<Vec<_>>(),
        })
    });
    json!({ "about": about, "status": status, "errors": errors.collect::<Vec<_>>() })
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn short(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => {
            let units: Vec<u16> = text.encode_utf16().take(LONGEST).collect();
            Some(String::from_utf16_lossy(&units))
        }
        Value::Number(_) => Some(js::stringify(value)),
        _ => None,
    }
}
