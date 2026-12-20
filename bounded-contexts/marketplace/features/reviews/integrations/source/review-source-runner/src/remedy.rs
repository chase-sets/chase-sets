//! `normalizeSupportRequestRemedyAuthorizedV1` and the handler's
//! `parseTypedId` checks: every check either passes or throws, so the fact
//! is written only when all of them pass.
use crate::time::{self, Parsed};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};

/// `MONEY_AMOUNT_MAX_CENTS`.
pub const MONEY_MAX_CENTS: u64 = 999_999_999_999;
/// `buyerRemedyKinds`.
pub const REMEDY_KINDS: [&str; 2] = ["full-refund", "partial-refund"];
/// `liabilityFundingKinds`.
pub const FUNDING_KINDS: [&str; 3] = ["seller-funded", "platform-funded", "split"];
/// `returnDirectives`.
pub const RETURN_DIRECTIVES: [&str; 3] = ["return-to-seller", "return-to-platform", "no-return"];
/// `refundTriggers`.
pub const REFUND_TRIGGERS: [&str; 5] = [
    "immediate",
    "carrier-accepted",
    "delivered",
    "facility-intake",
    "operator-release",
];

/// The normalized members the handler writes.
#[derive(Debug, PartialEq, Eq)]
pub struct Remedy {
    pub support_request_id: String,
    pub remedy_id: String,
    pub coverage_id: Option<String>,
    pub kind: String,
    pub occurred_at: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// The incumbent throws.
    Throw,
    /// Every check passes but `occurredAt` is a form `time::parse` does
    /// not evaluate.
    Time,
}

/// `assertNonEmpty`: a string whose JavaScript trim is not empty. Anything
/// else throws (a non-string has no `trim`).
fn non_empty(value: Option<&Value>) -> Option<String> {
    let trimmed = js::trim(value?.as_str()?);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn member<'a>(data: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    data.get(key).filter(|v| !v.is_null())
}

/// A member of a value the incumbent reads with `.`: undefined and null
/// throw, an object yields its member and any other value yields undefined.
fn read<'a>(value: Option<&'a Value>, key: &str) -> Result<Option<&'a Value>, ()> {
    match value {
        None | Some(Value::Null) => Err(()),
        Some(Value::Object(fields)) => Ok(fields.get(key)),
        Some(_) => Ok(None),
    }
}

/// `normalizePlatformCoverageCurrencyCode`.
fn currency(value: Option<&Value>) -> Option<String> {
    let code = js::trim(value?.as_str()?).to_lowercase();
    (code.len() == 3 && code.bytes().all(|b| b.is_ascii_lowercase())).then_some(code)
}

/// `moneyToCents`: a trimmed `^\d+(?:\.\d{1,2})?$` (ASCII digits) at or
/// below the cap.
pub fn cents(value: Option<&Value>) -> Option<u64> {
    let text = js::trim(value?.as_str()?);
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    if whole.is_empty()
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || (text.contains('.') && !(1..=2).contains(&fraction.len()))
        || !fraction.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    // More than twelve significant whole digits is over the cap.
    if whole.len() > 12 {
        return None;
    }
    let whole: u64 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let fraction: u64 = format!("{fraction:0<2}").parse().ok()?;
    Some(whole * 100 + fraction).filter(|c| *c <= MONEY_MAX_CENTS)
}

fn one_of(value: Option<&Value>, list: &[&str]) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|v| list.contains(&v))
}

/// The payload's checks in the incumbent's terms, or the refusal.
pub fn normalize(data: &Map<String, Value>) -> Result<Remedy, Refused> {
    let throw = |_| Refused::Throw;
    // normalizeEnvelope.
    let version_ok = data
        .get("factSchemaVersion")
        .and_then(Value::as_f64)
        .is_some_and(|v| v == 1.0);
    let support_request_id = non_empty(data.get("supportRequestId"));
    let remedy_id = non_empty(data.get("remedyId"));
    let idempotency_ok = non_empty(data.get("idempotencyKey")).is_some();
    let causation_ok =
        member(data, "causationId").is_none() || non_empty(data.get("causationId")).is_some();
    let policy_ok = non_empty(data.get("policyVersion")).is_some();
    let occurred_at = non_empty(data.get("occurredAt"));
    let occurred = occurred_at.as_deref().map(time::parse);
    // normalizeBuyerRemedy.
    let remedy = data.get("remedy");
    let kind = read(remedy, "kind").map_err(throw)?;
    let kind_ok = one_of(kind, &REMEDY_KINDS);
    let remedy_currency = currency(read(remedy, "currencyCode").map_err(throw)?);
    let remedy_cents = cents(read(remedy, "amount").map_err(throw)?).filter(|c| *c > 0);
    // normalizeLiabilityAllocationForRemedy, then normalizeAllocationFact.
    let allocation = data.get("allocation");
    let allocation_currency = currency(read(allocation, "currencyCode").map_err(throw)?);
    let seller = cents(read(allocation, "sellerFundedAmount").map_err(throw)?);
    let platform = cents(read(allocation, "platformFundedAmount").map_err(throw)?);
    let declared_kind = read(allocation, "fundingKind").map_err(throw)?;
    let (Some(remedy_cents), Some(seller), Some(platform)) = (remedy_cents, seller, platform)
    else {
        return Err(Refused::Throw);
    };
    let funding = if platform == 0 {
        "seller-funded"
    } else if seller == 0 {
        "platform-funded"
    } else {
        "split"
    };
    let allocation_ok = allocation_currency.is_some()
        && allocation_currency == remedy_currency
        // addMoneyAmounts refuses a sum over the cap before comparing.
        && seller + platform <= MONEY_MAX_CENTS
        && seller + platform == remedy_cents
        && !declared_kind
            .and_then(Value::as_str)
            .is_some_and(|d| FUNDING_KINDS.contains(&d) && d != funding);
    // reconcileCoverageId over `input.coverageId ?? null`.
    let coverage = member(data, "coverageId");
    let coverage_id = if funding == "seller-funded" {
        match coverage {
            None => Ok(None),
            Some(Value::String(c)) if js::trim(c).is_empty() => Ok(None),
            Some(_) => Err(Refused::Throw),
        }
    } else {
        coverage.map_or(Err(Refused::Throw), |c| {
            non_empty(Some(c)).map(Some).ok_or(Refused::Throw)
        })
    }?;
    let rest_ok = one_of(data.get("returnDirective"), &RETURN_DIRECTIVES)
        && one_of(data.get("refundTrigger"), &REFUND_TRIGGERS)
        && non_empty(data.get("reasonCode")).is_some();
    // The handler's parseTypedId checks.
    let ids_ok = remedy_id.as_deref().is_some_and(|r| r.starts_with("rmd_"))
        && coverage_id.as_deref().is_none_or(|c| c.starts_with("cov_"));
    let (Some(support_request_id), Some(remedy_id), Some(occurred_at), Some(occurred)) =
        (support_request_id, remedy_id, occurred_at, occurred)
    else {
        return Err(Refused::Throw);
    };
    if !(version_ok
        && idempotency_ok
        && causation_ok
        && policy_ok
        && kind_ok
        && remedy_currency.is_some()
        && allocation_ok
        && rest_ok
        && ids_ok)
        || occurred == Parsed::NaN
    {
        return Err(Refused::Throw);
    }
    if occurred == Parsed::Unknown {
        return Err(Refused::Time);
    }
    Ok(Remedy {
        support_request_id,
        remedy_id,
        coverage_id,
        kind: kind.and_then(Value::as_str).unwrap_or_default().to_owned(),
        occurred_at,
    })
}
