//! The Platform Operations public view of its support deadline policy.
//! It cannot change policy documents or rewrite a support request's stamped deadlines.

use chase_sets_native_fresh_policy_window::{
    ACTIVE_ORDERED_SQL, ActivePolicyRow, FreshWindow, OrderedActiveDocuments, WindowError,
    resolve_fresh_window,
};
use serde_json::{Map, Value, json};
use std::{fmt, future::Future};

pub const POLICY_KEY: &str = "platform-operations.support-deadlines";
const MIN: u16 = 4;
const MAX: u16 = 336;

struct Flow {
    name: &'static str,
    seller: Option<u16>,
    support: u16,
    open: Option<u16>,
}

include!("flow_catalog.generated.rs");

#[derive(Debug, PartialEq, Eq)]
pub enum DecodeError {
    NotAnObject,
    MissingFlow(&'static str),
    SellerHours(&'static str),
    StructuralSellerNull(&'static str),
    SupportHours(&'static str),
    CompiledOpenWindow(&'static str),
    Coercion,
}

impl fmt::Display for DecodeError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotAnObject => out.write_str("Support deadline policy value must be an object."),
            Self::MissingFlow(name) => write!(
                out,
                "Support deadline policy value is missing an entry for '{name}'."
            ),
            Self::SellerHours(name) => write!(
                out,
                "'{name}' seller response hours must be a whole number of hours between 4 and 336."
            ),
            Self::StructuralSellerNull(name) => write!(
                out,
                "'{name}' has no seller-response phase; its seller response hours must stay null (a structural property of the flow, not a tunable dial)."
            ),
            Self::SupportHours(name) => write!(
                out,
                "'{name}' support review hours must be a whole number of hours between 4 and 336."
            ),
            Self::CompiledOpenWindow(name) => write!(
                out,
                "'{name}' post-delivery open window is compiled flow behavior."
            ),
            Self::Coercion => out.write_str("Cannot convert object to primitive value"),
        }
    }
}

pub type PublicDeadlineValue = Map<String, Value>;

fn value(flow: &Flow, seller: Option<u16>, support: u16) -> Value {
    json!({"sellerResponseHours":seller, "supportReviewHours":support, "postDeliveryOpenWindowDays":flow.open})
}

pub fn launch() -> PublicDeadlineValue {
    FLOWS
        .iter()
        .map(|flow| (flow.name.into(), value(flow, flow.seller, flow.support)))
        .collect()
}

pub fn decode(raw: Value) -> Result<PublicDeadlineValue, DecodeError> {
    let rows = raw.as_object().ok_or(DecodeError::NotAnObject)?;
    FLOWS
        .iter()
        .map(|flow| {
            let name = flow.name;
            let row = rows
                .get(name)
                .and_then(Value::as_object)
                .ok_or(DecodeError::MissingFlow(name))?;
            let raw_seller = row.get("sellerResponseHours");
            let seller = if flow.seller.is_some() {
                Some(checked_hours(raw_seller, DecodeError::SellerHours(name))?)
            } else {
                if raw_seller.is_some_and(|value| !value.is_null()) {
                    return Err(DecodeError::StructuralSellerNull(name));
                }
                None
            };
            let support = checked_hours(
                row.get("supportReviewHours"),
                DecodeError::SupportHours(name),
            )?;
            if let Some(stored) = row.get("postDeliveryOpenWindowDays") {
                let matches_compiled = match flow.open {
                    Some(days) => stored.as_f64() == Some(f64::from(days)),
                    None => stored.is_null(),
                };
                if !matches_compiled {
                    return Err(DecodeError::CompiledOpenWindow(name));
                }
            }
            Ok((name.into(), value(flow, seller, support)))
        })
        .collect()
}

fn checked_hours(value: Option<&Value>, invalid: DecodeError) -> Result<u16, DecodeError> {
    fn cannot_coerce(value: &Value) -> bool {
        match value {
            Value::Object(object) => object.contains_key("toString"),
            Value::Array(items) => items.iter().any(cannot_coerce),
            _ => false,
        }
    }
    if value.is_some_and(cannot_coerce) {
        return Err(DecodeError::Coercion);
    }
    hours(value).ok_or(invalid)
}

/// The incumbent uses JavaScript Number(). Only an integer between MIN and
/// MAX can survive, so empty/null/bool values and arrays with commas never can.
fn hours(value: Option<&Value>) -> Option<u16> {
    let mut value = value?;
    while let Value::Array(items) = value {
        let [item] = items.as_slice() else {
            return None;
        };
        value = item;
    }
    let number = match value {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => {
            let s = s.trim_matches(|ch| {
                matches!(ch,
                '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
                '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
            });
            if let Some((radix, digits)) = ["0x", "0X", "0b", "0B", "0o", "0O"]
                .into_iter()
                .zip([16, 16, 2, 2, 8, 8])
                .find_map(|(prefix, radix)| s.strip_prefix(prefix).map(|digits| (radix, digits)))
            {
                if digits.is_empty() || !digits.chars().all(|ch| ch.is_digit(radix)) {
                    return None;
                }
                f64::from(u16::from_str_radix(digits.trim_start_matches('0'), radix).ok()?)
            } else {
                s.parse().ok()?
            }
        }
        _ => return None,
    };
    ((f64::from(MIN)..=f64::from(MAX)).contains(&number) && number.fract() == 0.0)
        .then_some(number as u16)
}

pub struct SupportDeadlineRead(());

impl SupportDeadlineRead {
    pub fn statement(&self) -> &'static str {
        ACTIVE_ORDERED_SQL
    }
    pub fn policy_key(&self) -> &'static str {
        POLICY_KEY
    }
}

/// Executes the fixed statement with its one policy key in the bound owner
/// database and returns the rows in PostgreSQL order.
pub trait SupportDeadlineDocuments: Sync {
    type Error: Send;
    fn select(
        &self,
        read: SupportDeadlineRead,
    ) -> impl Future<Output = Result<Vec<ActivePolicyRow<Value>>, Self::Error>> + Send;
}

struct Bound<'a, D>(&'a D);

impl<D: SupportDeadlineDocuments> OrderedActiveDocuments for Bound<'_, D> {
    type Raw = Value;
    type Error = D::Error;

    async fn read_active(&self) -> Result<Vec<ActivePolicyRow<Value>>, Self::Error> {
        self.0.select(SupportDeadlineRead(())).await
    }
}

pub async fn read<D: SupportDeadlineDocuments>(
    documents: &D,
    at: &str,
) -> Result<FreshWindow<PublicDeadlineValue>, WindowError<D::Error, DecodeError>> {
    resolve_fresh_window(&Bound(documents), at, launch, decode).await
}
