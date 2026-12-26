//! The incumbent's `buildInstrumentProjection`: the statements that replace a
//! buyer's payment methods with those Payments published, and the binds
//! node-postgres sends for them.
use crate::{PUBLISHED, Stop};
use chase_sets_projection_runner::Fact;
use serde_json::Value;

/// The buyer's publication. The incumbent stops when it changes no row: an
/// older or repeated publication leaves the copy, and is not recorded.
pub const SNAPSHOT: &str = "INSERT INTO marketplace_buyer_payment_instrument_snapshots (account_id, published_at, last_stream_version)
         VALUES ($1,$2,$3) ON CONFLICT (account_id) DO UPDATE SET
           published_at = EXCLUDED.published_at, last_stream_version = EXCLUDED.last_stream_version
         WHERE marketplace_buyer_payment_instrument_snapshots.last_stream_version < EXCLUDED.last_stream_version";
pub const CLEAR: &str = "DELETE FROM marketplace_buyer_payment_instruments WHERE account_id = $1";
pub const INSTRUMENT: &str = "INSERT INTO marketplace_buyer_payment_instruments
             (account_id, instrument_id, category, readiness, checkout_eligible, display_label, removed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)";

/// The members of a payment method the incumbent binds, in placeholder order
/// after the account.
pub const INSTRUMENT_MEMBERS: [&str; 6] = [
    "instrumentId",
    "paymentMethodCategory",
    "readiness",
    "checkoutEligible",
    "displayLabel",
    "removedAt",
];

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// The buyer's publication, or `None` for another type.
pub fn snapshot(row: &Fact) -> Result<Option<Statement>, Stop> {
    if row.kind != PUBLISHED {
        return Ok(None);
    }
    Ok(Some(Statement {
        sql: SNAPSHOT,
        values: vec![
            bind(member(row, "accountId")?)?,
            bind(member(row, "publishedAt")?)?,
            Some(row.version.to_string()),
        ],
    }))
}

/// The clear of the buyer's payment methods, once the publication is newer.
pub fn clear(row: &Fact) -> Result<Statement, Stop> {
    Ok(Statement {
        sql: CLEAR,
        values: vec![bind(member(row, "accountId")?)?],
    })
}

/// The elements the incumbent's `for...of` visits. It throws on a value it
/// cannot iterate and on a null element, whatever it wrote before. A string
/// iterates its code points, which have none of the members.
pub fn instruments(row: &Fact) -> Result<Vec<Value>, Stop> {
    let items = match member(row, "savedCheckoutInstruments")? {
        Some(Value::Array(items)) => items.clone(),
        Some(Value::String(text)) => text.chars().map(|c| Value::from(c.to_string())).collect(),
        _ => return Err(Stop::Poison),
    };
    if items.iter().any(Value::is_null) {
        return Err(Stop::Poison);
    }
    Ok(items)
}

/// One payment method's insert. A member of an element that is no object is
/// undefined.
pub fn instrument(row: &Fact, item: &Value) -> Result<Statement, Stop> {
    let mut values = vec![bind(member(row, "accountId")?)?];
    for name in INSTRUMENT_MEMBERS {
        values.push(bind(item.get(name))?);
    }
    Ok(Statement {
        sql: INSTRUMENT,
        values,
    })
}

fn member<'a>(row: &'a Fact, name: &str) -> Result<Option<&'a Value>, Stop> {
    Ok(row.payload.as_object().ok_or(Stop::Data)?.get(name))
}

/// node-postgres's `prepareValue`: undefined and null bind NULL, a string as
/// itself, a number or boolean through `String`.
fn bind(value: Option<&Value>) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(Value::Bool(flag)) => Some(flag.to_string()),
        Some(Value::Number(n)) => {
            let n = n.as_f64().unwrap_or(f64::NAN);
            Some(ryu_js::Buffer::new().format(n).to_owned())
        }
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind),
    })
}
