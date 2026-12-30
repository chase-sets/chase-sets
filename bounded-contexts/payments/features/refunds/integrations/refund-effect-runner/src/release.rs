//! A released remedy refund (`normalizeSupportRequestRefundReleasedV1`), and what the refund
//! it releases says of who pays (`normalizeRefundCausation`).
use crate::{Data, Stop, cents, money};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Value, json};

/// `REMEDY_REFUND_RELEASED_REASON_CODE`.
pub const REASON: &str = "platform-coverage-remedy-refund-released";
/// `liabilityFundingKinds`.
pub const FUNDING_KINDS: [&str; 3] = ["seller-funded", "platform-funded", "split"];
/// `refundTriggers`.
pub const TRIGGERS: [&str; 5] = [
    "immediate",
    "carrier-accepted",
    "delivered",
    "facility-intake",
    "operator-release",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    pub request: String,
    pub remedy: String,
    pub cents: i64,
    pub at: String,
    coverage: Option<String>,
    seller: i64,
    platform: i64,
    funding: &'static str,
    currency: String,
    trigger: String,
    cause: Option<String>,
    policy: String,
}

/// What the request's effect row held when a release was read. Without a row, nothing.
#[derive(Debug, Clone, Copy, Default)]
pub struct Held<'a> {
    pub order: Option<&'a str>,
    pub refund: Option<&'a str>,
    pub status: Option<&'a str>,
}

/// `assertNonEmpty`: a value that is not text has no `trim`, so it throws too.
fn told(value: Option<&Value>) -> Result<String, Stop> {
    let text = value.and_then(Value::as_str).map(js::trim);
    text.filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or(Stop::Poison)
}

fn given<'a>(data: &'a Data, field: &str) -> Option<&'a Value> {
    data.get(field).filter(|value| !value.is_null())
}

fn amount(data: &Data, field: &str) -> Result<i64, Stop> {
    let text = data.get(field).and_then(Value::as_str);
    text.and_then(cents).ok_or(Stop::Poison)
}

impl Release {
    /// Every check of the incumbent's either passes or throws.
    pub fn read(data: &Data) -> Result<Self, Stop> {
        let version = data.get("factSchemaVersion").and_then(Value::as_f64);
        if version != Some(1.0) {
            return Err(Stop::Poison);
        }
        let request = told(data.get("supportRequestId"))?;
        let remedy = told(data.get("remedyId"))?;
        told(data.get("idempotencyKey"))?;
        let cause = given(data, "causationId").map(|cause| told(Some(cause)));
        let cause = cause.transpose()?;
        let policy = told(data.get("policyVersion"))?;
        let at = told(data.get("occurredAt"))?;
        let parsed = time::parse(&at);
        if parsed == Parsed::NaN {
            return Err(Stop::Poison);
        }
        let currency = told(data.get("currencyCode"))?.to_lowercase();
        if currency.len() != 3 || !currency.bytes().all(|of| of.is_ascii_lowercase()) {
            return Err(Stop::Poison);
        }
        let cents = amount(data, "refundAmount")?;
        let allocation = data.get("allocation").and_then(Value::as_object);
        let allocation = allocation.ok_or(Stop::Poison)?;
        let seller = amount(allocation, "sellerFundedAmount")?;
        let platform = amount(allocation, "platformFundedAmount")?;
        let funding = match (seller, platform) {
            (_, 0) => "seller-funded",
            (0, _) => "platform-funded",
            _ => "split",
        };
        if seller + platform != cents {
            return Err(Stop::Poison);
        }
        // reconcileCoverageId.
        let coverage = given(data, "coverageId");
        let coverage = if funding != "seller-funded" {
            Some(told(coverage)?)
        } else {
            match coverage {
                None => None,
                Some(Value::String(text)) if js::trim(text).is_empty() => None,
                Some(_) => return Err(Stop::Poison),
            }
        };
        let declared = allocation.get("fundingKind").and_then(Value::as_str);
        if declared.is_some_and(|kind| FUNDING_KINDS.contains(&kind) && kind != funding) {
            return Err(Stop::Poison);
        }
        let trigger = data.get("refundTrigger").and_then(Value::as_str);
        let trigger = trigger.filter(|trigger| TRIGGERS.contains(trigger));
        let trigger = trigger.ok_or(Stop::Poison)?.to_owned();
        if parsed == Parsed::Unknown {
            return Err(Stop::Time);
        }
        Ok(Self {
            request,
            remedy,
            cents,
            at,
            coverage,
            seller,
            platform,
            funding,
            currency,
            trigger,
            cause,
            policy,
        })
    }

    /// What an operator reads of its refund that was not made (`recordRemedyRefundNotMade`).
    pub fn not_made(&self, held: Held<'_>, reason: &str) -> Result<Value, Stop> {
        Ok(json!({
            "support_request_id": self.request,
            "order_id": held.order,
            "remedy_id": self.remedy,
            "coverage_id": self.coverage,
            "refund_amount": money(self.cents)?,
            "seller_funded_amount": money(self.seller)?,
            "platform_funded_amount": money(self.platform)?,
            "currency_code": self.currency,
            "refund_id": held.refund,
            "effect_status": held.status,
            "reason": reason,
        }))
    }

    /// The causation of its refund of `cents` in `currency`.
    pub fn causation(&self, cents: i64, currency: &str) -> Result<Value, Stop> {
        if self.currency != currency || self.seller + self.platform != cents {
            return Err(Stop::Poison);
        }
        Ok(json!({
            "remedyId": self.remedy,
            "coverageId": self.coverage,
            "allocation": {
                "sellerFundedAmount": money(self.seller)?,
                "platformFundedAmount": money(self.platform)?,
                "currencyCode": self.currency,
                "fundingKind": self.funding,
            },
            "reasonCode": REASON,
            "refundTrigger": self.trigger,
            "refundTriggerEvidenceRef": self.cause,
            "policyVersion": self.policy,
        }))
    }
}
