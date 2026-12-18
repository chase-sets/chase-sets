//! The incumbent handlers' payload reads, as pure plans. Each plan holds the
//! values node-postgres would bind, in read order, up to the first read that
//! stops the fact. The handlers in `postgres` run the incumbent's statements
//! from them, and the decode census plans stored facts with them.
use chase_sets_projection_runner::js;
use serde_json::Value;

/// A value as node-postgres binds it: SQL NULL or its text.
pub type Text = Option<String>;

/// A read that ends a fact before its remaining statements.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// A shape this port does not bind (JSON text, an array literal, or a
    /// string the incumbent iterates by character): the native member stalls
    /// without writing, where the incumbent applies it.
    Stall(&'static str),
    /// A read that throws in the incumbent (a property of null, a value that
    /// is not iterable, a currency that is not a string): both sides poison
    /// the stream.
    Poison(&'static str),
}

/// One line item's binds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Line {
    pub line: Text,
    pub amount: Text,
}

/// `ordering.order.line-item-amounts-published`: the order id, then each line
/// item in order. The order's lines are deleted, then each item is written,
/// so an item's refused write precedes a later item's `stop`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lines {
    pub order: Text,
    pub items: Vec<Line>,
    pub stop: Option<Stop>,
}

/// `payments.payment-created`: the trimmed, lowercased currency, then each
/// order id in order, each written before the next is read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Currencies {
    pub currency: String,
    pub orders: Vec<Text>,
    pub stop: Option<Stop>,
}

/// node-postgres's `prepareValue` for a value read from a JSON payload: a
/// missing or null value is NULL, a string itself, and a number or boolean
/// its JavaScript `toString`. Objects and arrays are not ported.
pub fn bind(value: Option<&Value>, field: &'static str) -> Result<Text, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(n @ Value::Number(_)) => Some(js::stringify(n)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Stall(field)),
    })
}

/// A property read: `undefined` on any non-nullish value without it, and a
/// TypeError on null or undefined.
fn property<'v>(
    value: Option<&'v Value>,
    key: &str,
    field: &'static str,
) -> Result<Option<&'v Value>, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Poison(field)),
        Some(Value::Object(fields)) => Ok(fields.get(key)),
        Some(_) => Ok(None),
    }
}

/// `for ... of` over a payload value: an array's items. A string iterates its
/// characters, which this port does not do; anything else throws.
fn iterate<'v>(value: Option<&'v Value>, field: &'static str) -> Result<&'v [Value], Stop> {
    match value {
        Some(Value::Array(items)) => Ok(items),
        Some(Value::String(_)) => Err(Stop::Stall(field)),
        _ => Err(Stop::Poison(field)),
    }
}

/// The Ordering handler's reads. An error stops the fact before any write.
pub fn lines(payload: &Value) -> Result<Lines, Stop> {
    let data = Some(payload);
    let order = bind(property(data, "orderId", "payload")?, "orderId")?;
    let mut plan = Lines {
        order,
        items: Vec::new(),
        stop: None,
    };
    let items = match property(data, "lineItems", "payload").and_then(|v| iterate(v, "lineItems")) {
        Ok(items) => items,
        Err(stop) => {
            plan.stop = Some(stop);
            return Ok(plan);
        }
    };
    for item in items {
        let item = Some(item);
        let read = (|| {
            Ok(Line {
                line: bind(property(item, "lineId", "lineItem")?, "lineId")?,
                amount: bind(property(item, "amount", "lineItem")?, "amount")?,
            })
        })();
        match read {
            Ok(line) => plan.items.push(line),
            Err(stop) => {
                plan.stop = Some(stop);
                break;
            }
        }
    }
    Ok(plan)
}

/// The Payments handler's reads. An error stops the fact before any write.
pub fn currencies(payload: &Value) -> Result<Currencies, Stop> {
    let data = Some(payload);
    // `currencyCode.trim()` throws unless it is a string.
    let currency = match property(data, "currencyCode", "payload")? {
        Some(Value::String(code)) => js::trim(code).to_lowercase(),
        _ => return Err(Stop::Poison("currencyCode")),
    };
    let mut plan = Currencies {
        currency,
        orders: Vec::new(),
        stop: None,
    };
    let orders = match property(data, "orderIds", "payload").and_then(|v| iterate(v, "orderIds")) {
        Ok(orders) => orders,
        Err(stop) => {
            plan.stop = Some(stop);
            return Ok(plan);
        }
    };
    for order in orders {
        match bind(Some(order), "orderIds") {
            Ok(order) => plan.orders.push(order),
            Err(stop) => {
                plan.stop = Some(stop);
                break;
            }
        }
    }
    Ok(plan)
}
