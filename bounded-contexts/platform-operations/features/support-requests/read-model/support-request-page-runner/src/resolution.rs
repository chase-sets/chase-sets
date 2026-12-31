//! `normalizeSupportResolutionForReplay`: a decision recorded before cases
//! named who was responsible gets the undetermined finding, and any other
//! passes the finding's own rules again.
use crate::Stop;
use crate::value::{Js, fields, member, set, text, truthy};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const RESPONSIBILITIES: [&str; 6] = [
    "seller",
    "buyer",
    "carrier",
    "platform",
    "shared",
    "undetermined",
];
pub const EVIDENCE_BASES: [&str; 5] = [
    "party-accepted-resolution",
    "deterministic-policy",
    "operator-finding",
    "insufficient-evidence",
    "legacy",
];
const LEGACY_REASON: &str = "legacy-resolution-without-responsibility";
const LEGACY_REFERENCE: &str = "support-event.pre-responsibility-resolution.v1";
/// The reasons every flow has, all undetermined.
const SHARED_REASONS: [&str; 3] = [
    "accepted-resolution-without-cause-finding",
    "seller-response-deadline-expired",
    LEGACY_REASON,
];

type Reasons = &'static [(&'static str, &'static str)];
/// `operatorReasons`: each flow's reason suffixes and who each finds
/// responsible.
const FLOWS: [(&str, Reasons); 12] = [
    (
        "product-not-received",
        &[
            ("seller-did-not-ship", "seller"),
            ("carrier-loss", "carrier"),
            ("platform-tracking-error", "platform"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "product-not-as-described",
        &[
            ("seller-misdescription", "seller"),
            ("buyer-misread-listing", "buyer"),
            ("shared-description-ambiguity", "shared"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "product-damaged",
        &[
            ("seller-inadequate-packaging", "seller"),
            ("buyer-post-delivery-damage", "buyer"),
            ("carrier-damage", "carrier"),
            ("shared-packaging-and-handling", "shared"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "wrong-product-received",
        &[
            ("seller-sent-wrong-product", "seller"),
            ("buyer-selected-wrong-product", "buyer"),
            ("platform-order-routing-error", "platform"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "missing-products",
        &[
            ("seller-omitted-products", "seller"),
            ("buyer-quantity-misunderstanding", "buyer"),
            ("carrier-package-loss", "carrier"),
            ("platform-order-record-error", "platform"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "authenticity-concern",
        &[
            ("seller-authenticity-misrepresentation", "seller"),
            ("platform-verification-error", "platform"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "return-request",
        &[
            ("buyer-remorse", "buyer"),
            ("seller-misdescription", "seller"),
            ("shared-agreed-return", "shared"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "buyer-cancel-request",
        &[
            ("buyer-requested-cancellation", "buyer"),
            ("shared-cancellation-cause", "shared"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "seller-cannot-fulfill",
        &[
            ("seller-unable-to-fulfill", "seller"),
            ("platform-fulfillment-block", "platform"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "refund-status",
        &[
            ("seller-refund-not-initiated", "seller"),
            ("platform-refund-processing-delay", "platform"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "shipping-label-or-tracking",
        &[
            ("seller-shipping-error", "seller"),
            ("carrier-tracking-error", "carrier"),
            ("platform-label-error", "platform"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
    (
        "payment-problem",
        &[
            ("buyer-payment-method-failure", "buyer"),
            ("platform-payment-processing-error", "platform"),
            ("conflicting-evidence", "undetermined"),
        ],
    ),
];

/// `value.trim()`, which throws on anything but a string, and then the
/// caller's check that something is left.
fn required(value: Js<'_>) -> Result<String, Stop> {
    match value {
        Some(Value::String(s)) if !js::trim(s).is_empty() => Ok(js::trim(s).to_owned()),
        _ => Err(Stop::Poison),
    }
}

fn check(holds: bool) -> Result<(), Stop> {
    if holds { Ok(()) } else { Err(Stop::Poison) }
}

/// Who a reason of a flow finds responsible. None for one the flow does not have.
pub fn responsible(flow: &str, code: &str) -> Option<&'static str> {
    let (_, reasons) = FLOWS.iter().find(|(name, _)| *name == flow)?;
    let suffix = code.strip_prefix(flow)?.strip_prefix('.')?;
    let own = reasons.iter().find(|(name, _)| *name == suffix);
    own.map(|(_, responsibility)| *responsibility)
        .or_else(|| SHARED_REASONS.contains(&suffix).then_some("undetermined"))
}

/// `createSupportResponsibilityFact`: the finding, normalized, or the throw.
fn finding(flow: Js<'_>, resolution: Js<'_>) -> Result<(String, Value, String), Stop> {
    let responsibility = required(member(resolution, "responsibility")?)?;
    check(RESPONSIBILITIES.contains(&responsibility.as_str()))?;
    let basis = member(resolution, "evidenceBasis")?;
    let kind = required(member(basis, "type")?)?;
    check(EVIDENCE_BASES.contains(&kind.as_str()))?;
    let reference = required(member(basis, "reference")?)?;
    let code = required(member(resolution, "responsibilityReasonCode")?)?;
    // An array names a flow through its text, which this port does not build.
    let flow = text(flow)?;
    let found = responsible(&flow, &code).ok_or(Stop::Poison)?;
    check(found == responsibility)?;
    check(
        !matches!(kind.as_str(), "insufficient-evidence" | "legacy")
            || responsibility == "undetermined",
    )?;
    check(responsibility != "carrier" || code.contains("carrier-"))?;
    Ok((
        responsibility,
        json!({ "type": kind, "reference": reference }),
        code,
    ))
}

/// The resolution the page keeps.
pub fn normalize(resolution: Js<'_>, flow: Js<'_>) -> Result<Value, Stop> {
    let recorded = truthy(member(resolution, "responsibility")?)
        && truthy(member(resolution, "evidenceBasis")?)
        && truthy(member(resolution, "responsibilityReasonCode")?);
    let (responsibility, basis, code) = if recorded {
        finding(flow, resolution)?
    } else {
        (
            "undetermined".to_owned(),
            json!({ "type": "legacy", "reference": LEGACY_REFERENCE }),
            format!("{}.{LEGACY_REASON}", text(flow)?),
        )
    };
    let mut kept = fields(resolution)?;
    set(&mut kept, "responsibility", Some(&json!(responsibility)));
    set(&mut kept, "evidenceBasis", Some(&basis));
    set(&mut kept, "responsibilityReasonCode", Some(&json!(code)));
    Ok(Value::Object(kept))
}
