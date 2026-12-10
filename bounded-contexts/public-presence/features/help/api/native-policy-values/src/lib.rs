//! The Public Presence projection and uninstalled read route. Policy storage
//! and decoding remain with the policy owners.

use serde_json::{Map, Value, json};
use std::{collections::BTreeSet, sync::OnceLock};

mod http;
mod owner_read;
pub use http::{POLICY_VALUES_PATH, app};
pub use owner_read::{
    CommercialTermsPolicy, FreshPolicyWindow, OwnedPolicyWindows, OwnerReadError,
    PlatformOperationsPolicy, PublicPolicyReadError, SettlementPolicy, read,
};

pub const CACHE_CONTROL: &str = "no-store";
const PROPAGATION_SECONDS: u16 = 360;
const CHANGE_CALLOUT_DAYS: u8 = 30;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum ProjectionError {
    InvalidPermissions,
    MissingSource,
    InvalidValue,
}

struct Permission {
    key: String,
    policy: String,
    kind: String,
    currency: Option<String>,
    selector: Value,
}

fn permissions() -> Result<&'static [Permission], ProjectionError> {
    static PERMISSIONS: OnceLock<Option<Vec<Permission>>> = OnceLock::new();
    PERMISSIONS
        .get_or_init(|| {
            let mut keys = BTreeSet::new();
            let rows: Vec<Permission> = include_str!("../permissions.generated.txt")
                .lines()
                .map(|line| {
                    let row: Value = serde_json::from_str(line).ok()?;
                    let key = row["key"].as_str()?.to_owned();
                    if !keys.insert(key.clone()) {
                        return None;
                    }
                    Some(Permission {
                        key,
                        policy: row["policyKey"].as_str()?.to_owned(),
                        kind: row["type"].as_str()?.to_owned(),
                        currency: match row.get("currency") {
                            Some(currency) => Some(currency.as_str()?.to_owned()),
                            None => None,
                        },
                        selector: row.get("selector")?.clone(),
                    })
                })
                .collect::<Option<_>>()?;
            (!rows.is_empty()).then_some(rows)
        })
        .as_deref()
        .ok_or(ProjectionError::InvalidPermissions)
}

/// Project one already-resolved snapshot per required policy. The caller must
/// bind every owner's read to the supplied server-selected time.
fn project(snapshots: &Map<String, Value>, resolved_at: &str) -> Result<Value, ProjectionError> {
    let mut values = Map::new();
    for permission in permissions()? {
        let policy = snapshots
            .get(&permission.policy)
            .ok_or(ProjectionError::MissingSource)?;
        let current = record(&policy["current"])?;
        let current_at = effective_at(current.get("effectiveFrom"), true)?;
        let current_value = select(field(current, "value")?, &permission.selector)?;
        let upcoming = policy["upcoming"]
            .as_array()
            .ok_or(ProjectionError::InvalidValue)?
            .iter()
            .map(|candidate| {
                Ok(json!({
                    "value": select(&candidate["value"], &permission.selector)?,
                    "effectiveFrom": effective_at(candidate.get("effectiveFrom"), false)?,
                }))
            })
            .collect::<Result<Vec<_>, ProjectionError>>()?;
        let mut entry = Map::from_iter([
            ("type".into(), json!(permission.kind)),
            ("value".into(), current_value),
            ("effectiveFrom".into(), current_at),
            ("upcoming".into(), json!(upcoming)),
        ]);
        if let Some(currency) = &permission.currency {
            entry.insert("currency".into(), json!(currency));
        }
        values.insert(permission.key.clone(), Value::Object(entry));
    }
    Ok(json!({
        "values": values,
        "resolvedAt": resolved_at,
        "propagationSeconds": PROPAGATION_SECONDS,
        "changeCalloutDays": CHANGE_CALLOUT_DAYS,
    }))
}

fn effective_at(at: Option<&Value>, nullable: bool) -> Result<Value, ProjectionError> {
    match at {
        Some(value) if value.is_string() || (nullable && value.is_null()) => Ok(value.clone()),
        _ => Err(ProjectionError::InvalidValue),
    }
}

fn record(value: &Value) -> Result<&Map<String, Value>, ProjectionError> {
    value.as_object().ok_or(ProjectionError::InvalidValue)
}

fn field<'a>(record: &'a Map<String, Value>, key: &str) -> Result<&'a Value, ProjectionError> {
    record.get(key).ok_or(ProjectionError::InvalidValue)
}

fn scalar(value: &Value) -> Result<&Value, ProjectionError> {
    (value.is_number() || value.is_string())
        .then_some(value)
        .ok_or(ProjectionError::InvalidValue)
}

fn select(value: &Value, selector: &Value) -> Result<Value, ProjectionError> {
    if let Some(path) = selector["path"].as_array() {
        let mut selected = value;
        for segment in path {
            let segment = segment
                .as_str()
                .ok_or(ProjectionError::InvalidPermissions)?;
            selected = record(selected)?
                .get(segment)
                .ok_or(ProjectionError::InvalidValue)?;
        }
        return scalar(selected).cloned();
    }
    if let Some(method) = selector["checkoutMethod"].as_str() {
        let base = record(&value["base"])?;
        let mut matched = None;
        for adjustment in value["methodAdjustments"]
            .as_array()
            .ok_or(ProjectionError::InvalidValue)?
        {
            let adjustment = record(adjustment)?;
            if adjustment
                .get("paymentMethodCategory")
                .and_then(Value::as_str)
                == Some(method)
            {
                matched = Some(adjustment);
                break;
            }
        }
        let adjustment = matched.ok_or(ProjectionError::InvalidValue)?;
        return match selector["component"].as_str() {
            Some("percentageBps") => numeric(
                number(field(base, "percentageBps")?)?
                    + number(field(adjustment, "percentageBpsDelta")?)?,
            ),
            Some("fixedAmount") => add_money(
                field(base, "fixedAmount")?,
                field(adjustment, "fixedAmountDelta")?,
            )
            .map(Value::String),
            _ => Err(ProjectionError::InvalidPermissions),
        };
    }
    if let Some(surface) = selector["rateLimitSurface"].as_str() {
        let surfaces = record(&value["surfaces"])?;
        let defaults = record(&selector["defaults"])?;
        let override_values = surfaces
            .get(surface)
            .filter(|value| match value {
                Value::Null | Value::Bool(false) => false,
                Value::String(s) => !s.is_empty(),
                Value::Number(n) => n.as_f64() != Some(0.0),
                _ => true,
            })
            .map(record)
            .transpose()?;
        let effective = |key: &str| {
            number(
                override_values
                    .and_then(|row| row.get(key))
                    .filter(|value| !value.is_null())
                    .or_else(|| defaults.get(key))
                    .ok_or(ProjectionError::InvalidPermissions)?,
            )
        };
        let multiplier = number(&value["incidentMultiplier"])?;
        return match selector["component"].as_str() {
            Some("max") if multiplier > 0.0 => {
                numeric(js_round(effective("max")? / multiplier).max(1.0))
            }
            Some("windowMs") => numeric(effective("windowMs")?),
            Some("max") => Err(ProjectionError::InvalidValue),
            _ => Err(ProjectionError::InvalidPermissions),
        };
    }
    Err(ProjectionError::InvalidPermissions)
}

fn number(value: &Value) -> Result<f64, ProjectionError> {
    match scalar(value)? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse().ok()
            }
        }
        _ => None,
    }
    .filter(|n| n.is_finite())
    .ok_or(ProjectionError::InvalidValue)
}

fn numeric(n: f64) -> Result<Value, ProjectionError> {
    if n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
        Ok(json!(n as i64))
    } else {
        serde_json::Number::from_f64(n)
            .map(Value::Number)
            .ok_or(ProjectionError::InvalidValue)
    }
}

fn js_round(n: f64) -> f64 {
    let floor = n.floor();
    if n - floor >= 0.5 { floor + 1.0 } else { floor }
}

fn add_money(left: &Value, right: &Value) -> Result<String, ProjectionError> {
    let total = js_round(number(left)? * 100.0) + js_round(number(right)? * 100.0);
    if !total.is_finite() || total.abs() > 9_007_199_254_740_991.0 {
        return Err(ProjectionError::InvalidValue);
    }
    let sign = if total < 0.0 { "-" } else { "" };
    let cents = total.abs() as u64;
    Ok(format!("{sign}{}.{:02}", cents / 100, cents % 100))
}
