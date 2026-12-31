//! Support diagnostics for a terminal sync run. Stored errors and outcome
//! reasons are untrusted; only fixed messages or field roots are emitted, and
//! the refusals of `import_credits`, which are matched whole.

use crate::{ChildStatus, RunStatus, import_credits::is_refusal};

const EXTENSION_UNAVAILABLE: &str = "extension-unavailable";
const EXTENSION_FAILURES: [&str; 5] = [
    EXTENSION_UNAVAILABLE,
    "provider-request-failed",
    "provider-response-unqualified",
    "extension-request-stale",
    "provider-collection-incomplete",
];

/// Take these identifiers from the stored plan, never from a provider error.
pub struct PlannedUnit<'a> {
    provider: &'a str,
    unit: &'a str,
}

impl<'a> PlannedUnit<'a> {
    pub fn from_plan(provider: &'a str, unit: &'a str) -> Option<Self> {
        let identifier = |key: &str| {
            !key.is_empty()
                && key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'.' | b'_' | b'-'))
        };
        (identifier(provider) && identifier(unit)).then_some(Self { provider, unit })
    }
}

pub struct FailureChild<'a> {
    pub status: ChildStatus,
    pub planned_unit: Option<PlannedUnit<'a>>,
    pub link_error: Option<&'a str>,
    pub job_error: Option<&'a str>,
    pub result: Option<FailureResult<'a>>,
}

pub struct FailureResult<'a> {
    pub failed: u64,
    /// Only failed outcome reasons, in their stored order.
    pub failed_reasons: &'a [&'a str],
}

pub fn terminal_failure_diagnostic(
    status: RunStatus,
    run_error: Option<&str>,
    children: &[FailureChild<'_>],
) -> Option<String> {
    let run_state = match status {
        RunStatus::Failed => "failed",
        RunStatus::Partial => "partial",
        RunStatus::Cancelled => "cancelled",
        _ => return None,
    };
    if let Some(refused) = refusal(children) {
        return Some(refused.to_owned());
    }
    if children
        .iter()
        .any(|child| child.job_error == Some(EXTENSION_UNAVAILABLE))
    {
        return Some(EXTENSION_UNAVAILABLE.to_owned());
    }
    if let Some(known) = run_error.and_then(known_http_status) {
        return Some(known);
    }
    let mut summary = None;
    for child in children {
        let child_state = match child.status {
            ChildStatus::Failed => "failed",
            ChildStatus::Partial => "partial",
            ChildStatus::Cancelled => "cancelled",
            _ => continue,
        };
        if let Some(known) = EXTENSION_FAILURES
            .iter()
            .find(|code| child.job_error == Some(**code))
        {
            return Some((*known).to_owned());
        }
        if let Some(known) = child
            .link_error
            .and_then(known_http_status)
            .or_else(|| child.job_error.and_then(known_http_status))
        {
            return Some(known);
        }
        if let Some(result) = &child.result {
            for reason in result.failed_reasons {
                if let Some(known) = known_http_status(reason) {
                    return Some(known);
                }
                if child
                    .planned_unit
                    .as_ref()
                    .is_some_and(|unit| unit.provider == "scrydex")
                {
                    if let Some(root) = scrydex_normalization_field(reason) {
                        return Some(format!("source-observation-normalization-failed: {root}"));
                    }
                }
            }
        }
        if summary.is_none() {
            if let Some(plan) = &child.planned_unit {
                // from_plan accepts ASCII only, so byte slicing is safe.
                let provider = &plan.provider[..plan.provider.len().min(64)];
                let unit = &plan.unit[..plan.unit.len().min(256)];
                let failed = child
                    .result
                    .as_ref()
                    .map_or_else(String::new, |result| format!(", {} failed", result.failed));
                summary = Some(format!(": {provider} / {unit} ({child_state}{failed})"));
            }
        }
    }
    Some(format!(
        "Scope Sync Run ended {run_state}{}.",
        summary.unwrap_or_default()
    ))
}

/// Why the first import was not asked for, if nothing went wrong but that imports were refused for
/// want of credits.
fn refusal<'a>(children: &[FailureChild<'a>]) -> Option<&'a str> {
    let mut ended = children.iter().filter(|child| {
        matches!(
            child.status,
            ChildStatus::Failed | ChildStatus::Partial | ChildStatus::Cancelled
        )
    });
    let refused = |child: &FailureChild<'a>| {
        let has_job = child.job_error.is_some() || child.result.is_some();
        child
            .link_error
            .filter(|words| !has_job && is_refusal(words))
    };
    let first = refused(ended.next()?)?;
    ended.all(|child| refused(child).is_some()).then_some(first)
}

fn known_http_status(message: &str) -> Option<String> {
    let (adapter, code) = message.split_once(" request failed with HTTP ")?;
    let code = code.strip_suffix('.')?;
    if matches!(
        adapter,
        "LorcanaJSON" | "Lorcast" | "MTGJSON" | "Scryfall" | "YGOPRODeck" | "YGOJSON"
    ) && code.len() == 3
        && code.bytes().all(|b| b.is_ascii_digit())
    {
        Some(format!("{adapter} request failed with HTTP {code}."))
    } else {
        None
    }
}

fn scrydex_normalization_field(reason: &str) -> Option<&'static str> {
    const ROOTS: [&str; 17] = [
        "sourceObservation.observationId",
        "sourceObservation.externalKey",
        "sourceObservation.sourceUrl",
        "sourceObservation.sourceUpdatedAt",
        "sourceObservation.sourcePayload",
        "normalizedObservation.languageCode",
        "normalizedObservation.fields.name",
        "normalizedObservation.fields.cardNumber",
        "normalizedObservation.fields.setId",
        "normalizedObservation.fields.setCode",
        "normalizedObservation.fields.setName",
        "normalizedObservation.fields.imageUrls",
        "normalizedObservation.fields.tcg",
        "normalizedObservation.fields.sealedProductForm",
        "normalizedObservation.fields.mergeIdentity",
        "normalizedObservation.fields.externalCatalogItemReferences",
        "normalizedObservation.fields.externalProductReferences",
    ];
    let fields = reason
        .strip_prefix("Catalog provider 'scrydex' source observation normalization failed at ")?
        .split(": ")
        .next()?;
    fields
        .strip_suffix('.')
        .unwrap_or(fields)
        .split(", ")
        .find_map(|path| {
            ROOTS.into_iter().find(|root| {
                path == *root
                    || path
                        .strip_prefix(*root)
                        .and_then(|tail| tail.strip_prefix('.'))
                        .is_some_and(|tail| {
                            !tail.is_empty()
                                && tail
                                    .bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.'))
                        })
            })
        })
}
