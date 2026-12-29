//! The closed payload readers these handlers call before they write:
//! `parseIdentityAccountProfileReportSubmittedPayload`, the Marketplace report
//! and unlisting readers, the Platform Operations action audit and
//! `parseReportedContentAcknowledgement`. Each refusal is a throw in the
//! incumbent handler, so it quarantines the stream on both sides.
use crate::time::{self, Parsed};
use crate::{Stop, bind};
use chase_sets_projection_runner::js;
use chase_sets_reported_content_facts::{Unread, instant};
pub use chase_sets_reported_content_facts::{
    account_id, action_recorded, action_status, strict_ulid, support_request_id,
};
use serde_json::{Map, Value};

type Data = Map<String, Value>;

/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
/// `identityAccountProfileReportDetailsMaxLength`, in UTF-16 units.
const PROFILE_DETAILS_MAX: usize = 1000;
const PROFILE_REASONS: [&str; 7] = [
    "impersonation-or-deception",
    "harassment-or-abuse",
    "hate-or-discrimination",
    "sexual-exploitation",
    "personal-information",
    "spam-or-manipulation",
    "other",
];
/// One report against its target, as `projectReport` takes it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Report {
    pub target_type: String,
    pub target_id: String,
    pub owner: Option<String>,
    pub report_id: String,
    pub reporter_kind: String,
    pub reporter_key: String,
    pub reporter_account_id: Option<String>,
    pub reason: String,
    pub details: Option<String>,
    pub submitted_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Acknowledgement {
    pub target_type: String,
    pub target_id: String,
    pub started_at: String,
    pub acknowledged_at: String,
    pub operator: Option<String>,
}

/// An automatic unlisting's binds. A historical one carries no enforcement
/// and is bound unread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutoUnlisted {
    pub at: Option<String>,
    pub report_id: Option<String>,
    pub threshold: Option<String>,
    pub enforcement: Option<Enforcement>,
}

/// The `listingEnforcement` record of an unlisting.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Enforcement {
    pub action_id: String,
    pub account_id: String,
    pub source_action_id: String,
    pub occurred_at: String,
}

impl From<Unread> for Stop {
    fn from(unread: Unread) -> Self {
        match unread {
            Unread::Refused => Self::Poison,
            Unread::Time => Self::Time,
        }
    }
}

fn refuse(refused: bool) -> Result<(), Stop> {
    if refused { Err(Stop::Poison) } else { Ok(()) }
}

/// A record of exactly these members.
pub fn closed(data: &Data, keys: &[&str]) -> Result<(), Stop> {
    refuse(data.len() != keys.len() || keys.iter().any(|key| !data.contains_key(*key)))
}

/// [`closed`], and the record Marketplace adds to a fact sent as an attempt.
fn closed_or_recovered(data: &Data, keys: &[&str]) -> Result<(), Stop> {
    match data.get("recovery") {
        None => closed(data, keys),
        Some(recovery) => {
            refuse(!recovery.is_object() || data.len() != keys.len() + 1)?;
            refuse(keys.iter().any(|key| !data.contains_key(*key)))
        }
    }
}

fn text<'a>(data: &'a Data, key: &str) -> Result<&'a str, Stop> {
    data.get(key).and_then(Value::as_str).ok_or(Stop::Poison)
}

/// Null, or a string the check accepts.
fn nullable(data: &Data, key: &str, check: fn(&str) -> bool) -> Result<Option<String>, Stop> {
    match data.get(key) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(text)) if check(text) => Ok(Some(text.clone())),
        _ => Err(Stop::Poison),
    }
}

fn nonempty(text: &str) -> bool {
    !text.is_empty()
}

/// Nonempty text that `trim` leaves as it is.
fn unpadded(text: &str) -> bool {
    nonempty(text) && js::trim(text) == text
}

fn checked<'a>(data: &'a Data, key: &str, check: fn(&str) -> bool) -> Result<&'a str, Stop> {
    let text = text(data, key)?;
    refuse(!check(text))?;
    Ok(text)
}

fn ulid<'a>(data: &'a Data, key: &str, prefix: &str) -> Result<&'a str, Stop> {
    let text = text(data, key)?;
    refuse(!strict_ulid(text, prefix))?;
    Ok(text)
}

fn instant_text(data: &Data, key: &str) -> Result<String, Stop> {
    let text = text(data, key)?;
    instant(text)?;
    Ok(text.to_owned())
}

pub fn profile_report(data: &Data) -> Result<Report, Stop> {
    closed(
        data,
        &[
            "version",
            "reportId",
            "targetType",
            "targetId",
            "reporterAccountId",
            "reason",
            "details",
            "submittedAt",
        ],
    )?;
    refuse(!version_one(data))?;
    refuse(text(data, "targetType")? != "account-profile")?;
    let report_id = ulid(data, "reportId", "rpt")?;
    let target_id = checked(data, "targetId", account_id)?;
    let reporter = checked(data, "reporterAccountId", account_id)?;
    refuse(reporter == target_id)?;
    let reason = text(data, "reason")?;
    refuse(!PROFILE_REASONS.contains(&reason))?;
    let details = nullable(data, "details", |text| {
        unpadded(text) && js::length(text) <= PROFILE_DETAILS_MAX
    })?;
    Ok(Report {
        target_type: "account-profile".to_owned(),
        target_id: target_id.to_owned(),
        owner: Some(target_id.to_owned()),
        report_id: report_id.to_owned(),
        reporter_kind: "account".to_owned(),
        reporter_key: format!("account:{reporter}"),
        reporter_account_id: Some(reporter.to_owned()),
        reason: reason.to_owned(),
        details,
        submitted_at: instant_text(data, "submittedAt")?,
    })
}

/// `input.version === 1`.
pub fn version_one(data: &Data) -> bool {
    data.get("version").and_then(Value::as_f64) == Some(1.0)
}

pub fn marketplace_report(data: &Data) -> Result<Report, Stop> {
    closed_or_recovered(
        data,
        &[
            "reportId",
            "targetType",
            "targetId",
            "targetOwnerAccountId",
            "reporterKind",
            "reporterKey",
            "reporterAccountId",
            "reporterUserId",
            "reason",
            "details",
            "sourceRoutePath",
            "submittedAt",
        ],
    )?;
    let target_type = text(data, "targetType")?;
    refuse(!matches!(target_type, "listing" | "review"))?;
    let reporter_kind = text(data, "reporterKind")?;
    refuse(!matches!(reporter_kind, "account" | "visitor"))?;
    checked(data, "sourceRoutePath", nonempty)?;
    nullable(data, "reporterUserId", nonempty)?;
    Ok(Report {
        target_type: target_type.to_owned(),
        target_id: checked(data, "targetId", nonempty)?.to_owned(),
        owner: nullable(data, "targetOwnerAccountId", nonempty)?,
        report_id: checked(data, "reportId", nonempty)?.to_owned(),
        reporter_kind: reporter_kind.to_owned(),
        reporter_key: checked(data, "reporterKey", nonempty)?.to_owned(),
        reporter_account_id: nullable(data, "reporterAccountId", nonempty)?,
        reason: checked(data, "reason", nonempty)?.to_owned(),
        details: nullable(data, "details", nonempty)?,
        submitted_at: instant_text(data, "submittedAt")?,
    })
}

/// `parseMarketplaceListingEnforcementData` for one source.
fn enforcement(data: &Data, source: &str, prefix: &str) -> Result<Enforcement, Stop> {
    let data = data
        .get("listingEnforcement")
        .and_then(Value::as_object)
        .ok_or(Stop::Poison)?;
    closed(
        data,
        &[
            "version",
            "listingEnforcementActionId",
            "accountId",
            "source",
            "sourceActionId",
            "occurredAt",
        ],
    )?;
    refuse(!version_one(data))?;
    let action_id = ulid(data, "listingEnforcementActionId", "lea")?;
    let account_id = checked(data, "accountId", unpadded)?;
    refuse(text(data, "source")? != source)?;
    Ok(Enforcement {
        action_id: action_id.to_owned(),
        account_id: account_id.to_owned(),
        source_action_id: ulid(data, "sourceActionId", prefix)?.to_owned(),
        occurred_at: instant_text(data, "occurredAt")?,
    })
}

/// `parseMarketplaceListingOperatorUnlistedPayload`.
pub fn operator_unlisted(data: &Data) -> Result<Enforcement, Stop> {
    closed(data, &["listingEnforcement"])?;
    enforcement(data, "operator-unlist", "rca")
}

pub fn auto_unlisted(data: &Data) -> Result<AutoUnlisted, Stop> {
    if !data.contains_key("listingEnforcement") {
        return Ok(AutoUnlisted {
            at: bind(data.get("autoUnlistedAt"), "autoUnlistedAt")?,
            report_id: bind(data.get("reportId"), "reportId")?,
            threshold: bind(data.get("threshold"), "threshold")?,
            enforcement: None,
        });
    }
    closed(
        data,
        &[
            "reportId",
            "reportCount",
            "threshold",
            "autoUnlistedAt",
            "listingEnforcement",
        ],
    )?;
    let report_id = ulid(data, "reportId", "rpt")?;
    let count = |key: &str| {
        data.get(key)
            .filter(|value| value.is_number())
            .and_then(Value::as_f64)
            .filter(|n| n.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(n))
            .ok_or(Stop::Poison)
    };
    refuse(count("reportCount")? < count("threshold")?)?;
    let at = text(data, "autoUnlistedAt")?;
    // The enforcement's time must equal this one, so its reader decides both.
    let enforcement = enforcement(data, "automatic-report-threshold", "rpt")?;
    refuse(enforcement.source_action_id != report_id || enforcement.occurred_at != at)?;
    Ok(AutoUnlisted {
        at: Some(enforcement.occurred_at.clone()),
        report_id: Some(report_id.to_owned()),
        threshold: bind(data.get("threshold"), "threshold")?,
        enforcement: Some(enforcement),
    })
}

fn target_type(data: &Data) -> Result<&str, Stop> {
    let target = text(data, "targetType")?;
    refuse(!matches!(target, "listing" | "review" | "account-profile"))?;
    Ok(target)
}

/// `parseReportedContentAcknowledgement`: an open record whose times are any
/// text `Date.parse` reads. A form this port does not evaluate stalls, unless
/// another member already refuses the record.
pub fn acknowledged(data: &Data) -> Result<Acknowledgement, Stop> {
    let target_type = target_type(data)?;
    let target_id = checked(data, "targetId", |text| !js::trim(text).is_empty())?;
    let operator = nullable(data, "operatorUserId", |_| true)?;
    let times = [text(data, "startedAt")?, text(data, "acknowledgedAt")?];
    let parsed = times.map(time::parse);
    refuse(parsed.contains(&Parsed::NaN))?;
    if parsed.contains(&Parsed::Unknown) {
        return Err(Stop::Time);
    }
    Ok(Acknowledgement {
        target_type: target_type.to_owned(),
        target_id: target_id.to_owned(),
        started_at: times[0].to_owned(),
        acknowledged_at: times[1].to_owned(),
        operator,
    })
}
