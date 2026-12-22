//! `deriveReportedContentResponse`: a target's response state from its
//! reports, last action, removal and acknowledgements.
use crate::policy::{self, Due, INCOMPLETE, ROLE, Severity};
use crate::time::{self, Parsed};
use serde_json::Value;

/// Actions after which a later report reopens the target.
const REOPENABLE: [&str; 4] = [
    "dismiss",
    "contact-seller",
    "contact-account",
    "escalate-account-suspension",
];

/// The refresh read's columns the derivation uses.
#[derive(Clone, Debug)]
pub struct Row {
    pub status: String,
    pub reports: Value,
    pub last_action: Option<String>,
    /// `last_action_at::text` and `response_removed_at::text`.
    pub last_action_at: Option<String>,
    pub removed_at: Option<String>,
    pub acknowledgements: Value,
    pub prior_dispositions: i32,
}

/// The derived columns, as the compare-and-swap update binds them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Response {
    pub severity: &'static str,
    pub policy_revision: Option<&'static str>,
    pub policy_code: Option<&'static str>,
    pub started_at: Option<String>,
    pub acknowledged_at: Option<String>,
    pub acknowledge_due_at: Option<String>,
    pub disposition_due_at: Option<String>,
    pub accountable_role: &'static str,
    pub open: bool,
    pub status: String,
}

/// A stored value whose reading this port does not carry: a report or
/// acknowledgement that is not the shape the handlers write, a time outside
/// the evaluated forms, or a start before the zone's current rule.
#[derive(Debug, PartialEq, Eq)]
pub struct Unread;

fn millis(text: &str) -> Result<i64, Unread> {
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN | Parsed::Unknown => Err(Unread),
    }
}

/// Each entry's two named texts, the first a time.
fn entries<'a>(
    stored: &'a Value,
    time: &str,
    other: &str,
) -> Result<Vec<(i64, &'a str, &'a str)>, Unread> {
    stored
        .as_array()
        .ok_or(Unread)?
        .iter()
        .map(|entry| {
            let text = |key: &str| entry.get(key).and_then(Value::as_str).ok_or(Unread);
            let at = text(time)?;
            Ok((millis(at)?, at, text(other)?))
        })
        .collect()
}

pub fn derive(row: &Row) -> Result<Response, Unread> {
    let mut reports = entries(&row.reports, "submittedAt", "reason")?;
    // `sort` is stable, as JavaScript's is.
    reports.sort_by_key(|(at, ..)| *at);
    let acted = row.last_action_at.as_deref().map(millis).transpose()?;
    let removed_at = row.removed_at.as_deref().map(millis).transpose()?;
    let reopening = acted.filter(|_| {
        row.last_action
            .as_deref()
            .is_some_and(|action| REOPENABLE.contains(&action))
    });
    let later = reopening.and_then(|acted| reports.iter().find(|(at, ..)| *at > acted));
    let reopened = later.is_some();
    let started = later.or(reports.first());
    let removed = removed_at.is_some_and(|removed| acted.is_none_or(|acted| removed >= acted));
    let open = !removed && (acted.is_none() || reopened);
    let mut acknowledged = None;
    for (at, _, acknowledged_at) in entries(&row.acknowledgements, "startedAt", "acknowledgedAt")? {
        let acknowledged_ms = millis(acknowledged_at)?;
        // The earliest acknowledgement of this start; the first of a tie.
        if started.is_some_and(|(start, ..)| *start == at)
            && acknowledged.is_none_or(|(earliest, _)| acknowledged_ms < earliest)
        {
            acknowledged = Some((acknowledged_ms, acknowledged_at));
        }
    }
    let severity = policy::severity(
        reports.iter().map(|(_, _, reason)| *reason),
        row.prior_dispositions,
    );
    let due = policy::due_times(started.map(|(at, ..)| *at), severity).map_err(|_| Unread)?;
    let unnamed_reason = reports
        .iter()
        .any(|(_, _, reason)| policy::reason_severity(reason).is_none());
    let (severity, policy_revision, deadlines) = match due {
        Due::By {
            acknowledge,
            disposition,
        } => (
            severity,
            Some(policy::REVISION),
            Some((iso(acknowledge)?, iso(disposition)?)),
        ),
        Due::Incomplete => (Severity::Critical, None, None),
    };
    let incomplete = unnamed_reason || deadlines.is_none();
    let (acknowledge_due, disposition_due) = deadlines.unzip();
    Ok(Response {
        severity: severity.text(),
        policy_revision,
        policy_code: incomplete.then_some(INCOMPLETE),
        started_at: started.map(|(_, at, _)| (*at).to_owned()),
        acknowledge_due_at: acknowledge_due.filter(|_| open && acknowledged.is_none()),
        acknowledged_at: acknowledged.map(|(_, at)| at.to_owned()),
        disposition_due_at: disposition_due.filter(|_| open),
        accountable_role: ROLE,
        open,
        status: if removed {
            "manually-unlisted".to_owned()
        } else if reopened {
            "needs-review".to_owned()
        } else {
            row.status.clone()
        },
    })
}

fn iso(ms: i64) -> Result<String, Unread> {
    time::iso(ms).ok_or(Unread)
}
