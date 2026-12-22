//! The leased pass of Commercial Terms' reaction to an account's founders
//! window, its replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, readiness or serving change. An opened window becomes one active
//! agreement at no sales fee: the agreement's stream and its policy's window
//! stream are read, folded and decided as the incumbent's `createAgreement`
//! does, and the two events are appended together. See the README for what it
//! does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "commercial-terms.founders-window-reaction";
pub const PROJECTION: &str = "commercial-terms-founders-window-reaction";
pub const CHECKPOINT: &str = "commercial-terms-founders-window-reaction:identity:v1";
pub const LEASE: &str =
    "projection-group:commercial-terms.commercial-terms-founders-window-reaction";
pub const OPENED: &str = "identity.account.founders-window-opened";
pub const EVENT_TYPES: [&str; 1] = [OPENED];
/// The reaction writes no table. Its events are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

pub const WINDOW_RECORDED: &str = "commercial-terms.policy-window.recorded";
pub const DOCUMENT_CREATED: &str = "platform-policy.document.created";
/// `AGREEMENT_SCHEMA_SUMMARY`.
const SCHEMA_SUMMARY: &str = "{ label, accountId, marketplaceSalesFeePercentageBps, marketplaceSalesFeeFixedAmount, shippingAllowancePercentageBps }";

/// The checkpoint of the group that writes `commercial_terms_account_pages`.
pub const ACCOUNTS_CHECKPOINT: &str = "commercial-terms-account-projection:identity:v1";

/// `getCommercialTermsAccountReference`.
pub const ACCOUNT_SQL: &str = "SELECT account_id
     FROM commercial_terms_account_pages
     WHERE account_id = $1
     LIMIT 1";
/// `findOverlappingActivePolicyDocument`.
pub const OVERLAP_SQL: &str = "SELECT document_id
     FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND ($4::text IS NULL OR document_id <> $4)
       AND tstzrange(effective_from, COALESCE(effective_until, 'infinity'::timestamptz), '[)')
         && tstzrange($2::timestamptz, COALESCE($3::timestamptz, 'infinity'::timestamptz), '[)')
     LIMIT 1";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "commercial-terms",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "commercial terms founders window reaction rejected",
    interrupted: "commercial terms founders window reaction transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
    /// A stored value this port does not evaluate. The group stalls.
    Unported,
}

fn refuse(refused: bool) -> Result<(), Stop> {
    if refused { Err(Stop::Poison) } else { Ok(()) }
}

/// The agreement an opened window asks for.
#[derive(Clone, Debug, PartialEq)]
pub struct Command {
    /// The account id as `normalizeCommercialAccountId` returns it.
    pub account: String,
    /// `foundersWindowAgreementId`, of the id as the stream names it.
    pub agreement: String,
    pub policy_key: String,
    /// `betaAccessStartedAt` and `foundersWindowEndsAt` as stored, `None` where
    /// one is undefined.
    from: Option<Value>,
    until: Option<Value>,
}

/// `normalizeCommercialAccountId`.
fn account_id(value: &str) -> Result<&str, Stop> {
    let id = js::trim(value);
    refuse(!id.starts_with("acc_"))?;
    Ok(id)
}

/// `isPolicyKey`.
fn is_policy_key(key: &str) -> bool {
    let segment = |s: &str| {
        s.starts_with(|c: char| c.is_ascii_lowercase())
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    key.contains('.') && key.split('.').all(segment)
}

/// The incumbent handler's command for a stored fact, `None` for another type.
pub fn command(row: &Fact) -> Result<Option<Command>, Stop> {
    if row.kind != OPENED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let id = row
        .stream
        .strip_prefix("identity.account-")
        .ok_or(Stop::Poison)?;
    let account = account_id(id)?;
    let policy_key = format!(
        "commercial-terms.agreement.{}",
        account.to_lowercase().replace('_', "-")
    );
    refuse(!is_policy_key(&policy_key))?;
    Ok(Some(Command {
        account: account.to_owned(),
        agreement: format!("cag_fnd_{}", id.strip_prefix("acc_").unwrap_or(id)),
        policy_key,
        from: data.get("betaAccessStartedAt").cloned(),
        until: data.get("foundersWindowEndsAt").cloned(),
    }))
}

/// A time as the overlap statement binds it: null for null and undefined.
fn bind(value: Option<&Value>) -> Result<Option<&str>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        // JavaScript would read a number or a list as a time of its own.
        Some(_) => Err(Stop::Unported),
    }
}

/// `Date.parse` of a stored bound, which refuses what does not parse. Null and
/// undefined do not.
fn bound(value: Option<&Value>) -> Result<i64, Stop> {
    match time::parse(bind(value)?.ok_or(Stop::Poison)?) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN => Err(Stop::Poison),
        Parsed::Unknown => Err(Stop::Unported),
    }
}

/// A window's start and end in milliseconds. Only a null end is open: the
/// incumbent parses an undefined one, which it then refuses.
fn window(from: Option<&Value>, until: Option<&Value>) -> Result<(i64, Option<i64>), Stop> {
    let from = bound(from)?;
    let until = match until {
        Some(Value::Null) => None,
        until => Some(bound(until)?),
    };
    Ok((from, until))
}

/// The event store's read refuses a payload that is not an object before the
/// repository folds any event.
fn readable(history: &[Fact]) -> Result<(), Stop> {
    refuse(!history.iter().all(|event| event.payload.is_object()))
}

/// Whether the agreement's stream already holds its document:
/// `evolveCommercialTermsPolicyDocument` to a `documentId` that is not null.
pub fn created(history: &[Fact]) -> Result<bool, Stop> {
    readable(history)?;
    let mut document = Some(&Value::Null);
    // Whether the state came from the shapes that predate the shared policy
    // documents, whose revision reads the value before it.
    let mut legacy = false;
    for event in history {
        let data = &event.payload;
        match event.kind.as_str() {
            DOCUMENT_CREATED => {
                document = data.get("documentId");
                legacy = false;
            }
            "platform-policy.document.revised" => legacy = false,
            "commercial-terms.agreement.created" => {
                account_id(data["accountId"].as_str().unwrap_or(""))?;
                document = data.get("agreementId");
                legacy = true;
            }
            "commercial-terms.agreement.revised" if legacy => {}
            // An old revision of anything but an old agreement, and a schedule
            // on an agreement's stream. No writer appends either.
            "commercial-terms.agreement.revised"
            | "commercial-terms.schedule.created"
            | "commercial-terms.schedule.revised" => return Err(Stop::Unported),
            _ => return Err(Stop::Poison),
        }
    }
    Ok(document != Some(&Value::Null))
}

/// An event a command decides, and the stream it is appended to.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

impl Command {
    pub fn agreement_stream(&self) -> String {
        format!("commercial-terms.agreement-{}", self.agreement)
    }
    /// `commercialTermsPolicyWindowStreamId`.
    pub fn window_stream(&self) -> String {
        format!("commercial-terms.policy-window-{}", self.policy_key)
    }
    /// The overlap statement's start and end.
    pub fn binds(&self) -> Result<[Option<&str>; 2], Stop> {
        Ok([bind(self.from.as_ref())?, bind(self.until.as_ref())?])
    }

    /// What the incumbent appends once it has found no document and no
    /// overlapping one: the window's record, then the document. `windows` is
    /// the policy's whole window stream, whose event types nobody reads.
    pub fn decide(&self, windows: &[Fact], user: &str) -> Result<[Decision; 2], Stop> {
        readable(windows)?;
        // `decidePolicyDocument`.
        let (from, until) = window(self.from.as_ref(), self.until.as_ref())?;
        refuse(until.is_some_and(|until| until <= from))?;
        let actor = js::trim(user);
        refuse(actor.is_empty())?;

        // `decideCommercialTermsPolicyWindow` over each document's last record.
        let mut documents: Vec<(&str, &Value)> = Vec::new();
        for event in windows {
            let id = event.payload["documentId"]
                .as_str()
                .ok_or(Stop::Unported)?;
            match documents.iter_mut().find(|(known, _)| *known == id) {
                Some(known) => known.1 = &event.payload,
                None => documents.push((id, &event.payload)),
            }
        }
        for (id, data) in documents {
            if id == self.agreement || data["status"] != "active" {
                continue;
            }
            let other = window(data.get("effectiveFrom"), data.get("effectiveUntil"))?;
            refuse(
                until.is_none_or(|until| other.0 < until) && other.1.is_none_or(|end| from < end),
            )?;
        }

        Ok([
            Decision {
                kind: WINDOW_RECORDED,
                payload: json!({
                    "documentId": self.agreement,
                    "status": "active",
                    "effectiveFrom": self.from,
                    "effectiveUntil": self.until,
                }),
            },
            Decision {
                kind: DOCUMENT_CREATED,
                payload: json!({
                    "documentId": js::trim(&self.agreement),
                    "policyKey": self.policy_key,
                    "contextName": "commercial-terms",
                    "schemaSummary": SCHEMA_SUMMARY,
                    "status": "active",
                    "value": {
                        "label": "Founders window",
                        "accountId": self.account,
                        "marketplaceSalesFeePercentageBps": 0,
                        "marketplaceSalesFeeFixedAmount": "0.00",
                    },
                    "effectiveFrom": self.from,
                    "effectiveUntil": self.until,
                    "actorUserId": actor,
                }),
            },
        ])
    }
}