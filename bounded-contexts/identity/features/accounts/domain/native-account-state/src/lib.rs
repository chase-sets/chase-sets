//! Identity's `evolveAccount`, for the native reactions that decide over an
//! account's stream. See the README for what it keeps.
use chase_sets_reported_content_facts::{strict_ulid, support_request_id};
use serde_json::{Map, Value};

#[cfg(test)]
mod tests;

/// The badge a founder claim assigns.
pub const FOUNDING: &str = "founding-account";

/// `accountEnforcementReasonCodes`.
const REASONS: [&str; 6] = [
    "policy-violation",
    "fulfillment-failure",
    "payment-risk",
    "identity-verification",
    "seller-requested",
    "operator-other",
];
/// `accountEnforcementReversalReasonCodes`.
const REVERSAL_REASONS: [&str; 4] = [
    "appeal-upheld",
    "issue-resolved",
    "operator-error",
    "operator-other",
];

/// A stored history this port does not fold.
#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// The incumbent's fold throws.
    Throws,
    /// A badge that is not text.
    Unported,
}

fn refuse(refused: bool) -> Result<(), Refused> {
    if refused {
        Err(Refused::Throws)
    } else {
        Ok(())
    }
}

/// `state.status`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Active,
    Suspended,
    Closed,
}

/// One enforcement action. A closed reference holds only its support request.
#[derive(Debug, PartialEq, Eq)]
struct Enforcement<'a> {
    /// The status it sets, which also tells its kind.
    status: Status,
    id: &'a str,
    reason: &'a str,
    request: Option<&'a str>,
}

/// `state.foundersWindow`, with its times as stored.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Window<'a> {
    pub started_at: Option<&'a Value>,
    pub ends_at: Option<&'a Value>,
}

/// The parts of `AccountState` a native command or read looks at.
#[derive(Debug, PartialEq, Eq)]
pub struct Account<'a> {
    /// `state.id` and `state.name` as stored, `None` where that is undefined.
    pub id: Option<&'a Value>,
    pub name: Option<&'a Value>,
    /// `state.accountType` and `state.displayName`, the same way.
    pub account_type: Option<&'a Value>,
    pub display_name: Option<&'a Value>,
    pub status: Status,
    /// `state.badges`, each once and in order.
    pub badges: Vec<&'a str>,
    /// `state.founderNumber`, `None` where that is null.
    pub founder_number: Option<&'a Value>,
    pub window: Option<Window<'a>>,
    /// Whether `state.foundersWindow` is set.
    pub founders_window: bool,
    /// Whether `state.badges` holds `founding-account`.
    pub founding: bool,
    last: Option<Enforcement<'a>>,
    used: Vec<&'a str>,
}

/// A plain object with exactly these members.
fn closed<'a>(value: &'a Value, keys: &[&str]) -> Result<&'a Map<String, Value>, Refused> {
    value
        .as_object()
        .filter(|data| data.len() == keys.len() && keys.iter().all(|key| data.contains_key(*key)))
        .ok_or(Refused::Throws)
}

/// `parseAccountEnforcementEventData`: `None` for an event with no members,
/// which predates enforcement records.
fn enforcement(data: &Value, status: Status) -> Result<Option<Enforcement<'_>>, Refused> {
    if data.as_object().is_some_and(Map::is_empty) {
        return Ok(None);
    }
    let record = &closed(data, &["enforcement"])?["enforcement"];
    let record = closed(
        record,
        &["version", "enforcementActionId", "reason", "reference"],
    )?;
    refuse(record["version"].as_f64() != Some(1.0))?;
    let id = record["enforcementActionId"].as_str();
    let id = id
        .filter(|id| strict_ulid(id, "enf"))
        .ok_or(Refused::Throws)?;
    let allowed: &[&str] = match status {
        Status::Active => &REVERSAL_REASONS,
        Status::Suspended | Status::Closed => &REASONS,
    };
    let reason = record["reason"].as_str().unwrap_or("");
    refuse(!allowed.contains(&reason))?;
    let request = match &record["reference"] {
        Value::Null => None,
        reference => {
            let reference = closed(reference, &["kind", "supportRequestId"])?;
            refuse(reference["kind"] != "support-request")?;
            let request = reference["supportRequestId"].as_str();
            refuse(!request.is_some_and(support_request_id))?;
            request
        }
    };
    Ok(Some(Enforcement {
        status,
        id,
        reason,
        request,
    }))
}

impl<'a> Account<'a> {
    fn new(id: Option<&'a Value>, name: Option<&'a Value>) -> Self {
        Self {
            id,
            name,
            account_type: None,
            display_name: None,
            status: Status::Active,
            badges: Vec::new(),
            founder_number: None,
            window: None,
            founders_window: false,
            founding: false,
            last: None,
            used: Vec::new(),
        }
    }

    /// `evolveAccountEnforcement`. The same action again changes nothing.
    fn enforced(&mut self, data: &'a Value, status: Status) -> Result<(), Refused> {
        let Some(action) = enforcement(data, status)? else {
            self.status = status;
            return Ok(());
        };
        if self.last.as_ref() == Some(&action) {
            return Ok(());
        }
        refuse(self.used.contains(&action.id))?;
        refuse(match status {
            Status::Suspended => self.status != Status::Active,
            Status::Active => self.status != Status::Suspended,
            Status::Closed => self.status == Status::Closed,
        })?;
        self.status = status;
        self.used.push(action.id);
        self.last = Some(action);
        Ok(())
    }
}

fn founding(badge: Option<&Value>) -> bool {
    badge.and_then(Value::as_str) == Some(FOUNDING)
}

/// `evolveAccount` over the type and payload of each event of the account's
/// stream, with every check it throws on.
pub fn fold<'a>(
    history: impl IntoIterator<Item = (&'a str, &'a Value)>,
) -> Result<Account<'a>, Refused> {
    let mut account = Account::new(Some(&Value::Null), Some(&Value::Null));
    for (kind, data) in history {
        match kind {
            "identity.account.created" => {
                account = Account::new(data.get("accountId"), data.get("name"));
                account.account_type = data.get("accountType");
                account.display_name = data.get("displayName");
            }
            "identity.account.profile-updated" => {
                account.name = data.get("name");
                account.display_name = data.get("displayName");
            }
            "identity.account.suspended" => account.enforced(data, Status::Suspended)?,
            "identity.account.reactivated" => account.enforced(data, Status::Active)?,
            "identity.account.closed" => account.enforced(data, Status::Closed)?,
            // The incumbent sorts badges by `localeCompare`, which throws on
            // some values that are not text and never sees others.
            "identity.account.badge-assigned" => {
                let badge = data.get("badgeKey");
                if badge.is_some_and(|badge| !badge.is_string()) {
                    return Err(Refused::Unported);
                }
                account.founding |= founding(badge);
                if let Some(badge) = badge.and_then(Value::as_str)
                    && let Err(at) = account.badges.binary_search(&badge)
                {
                    account.badges.insert(at, badge);
                }
                if founding(badge)
                    && let Some(number) = data.get("founderNumber")
                {
                    account.founder_number = Some(number).filter(|number| !number.is_null());
                }
            }
            "identity.account.badge-removed" => {
                let badge = data.get("badgeKey");
                account.founding &= !founding(badge);
                account
                    .badges
                    .retain(|held| badge.and_then(Value::as_str) != Some(*held));
                if founding(badge) {
                    account.founder_number = None;
                }
            }
            "identity.account.founders-window-opened" => {
                account.founders_window = true;
                account.window = Some(Window {
                    started_at: data.get("betaAccessStartedAt"),
                    ends_at: data.get("foundersWindowEndsAt"),
                });
            }
            "identity.account.display-name-redacted" => {}
            _ => return Err(Refused::Throws),
        }
    }
    Ok(account)
}
