//! The leased Identity account replay pass, its truncating reset-and-replay
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored account fact becomes the writes of
//! the incumbent `buildAccountProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "identity.identity-account-projection";
pub const PROJECTION: &str = "identity-account-projection";
pub const CHECKPOINT: &str = "identity-account-projection:identity:v1";
pub const LEASE: &str = "projection-group:identity.identity-account-projection";
pub const BADGE_ASSIGNED: &str = "identity.account.badge-assigned";
pub const BADGE_REMOVED: &str = "identity.account.badge-removed";
pub const CLOSED: &str = "identity.account.closed";
pub const CREATED: &str = "identity.account.created";
pub const FOUNDERS_WINDOW_OPENED: &str = "identity.account.founders-window-opened";
pub const PROFILE_UPDATED: &str = "identity.account.profile-updated";
pub const REACTIVATED: &str = "identity.account.reactivated";
pub const SUSPENDED: &str = "identity.account.suspended";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 8] = [
    BADGE_ASSIGNED,
    BADGE_REMOVED,
    CLOSED,
    CREATED,
    FOUNDERS_WINDOW_OPENED,
    PROFILE_UPDATED,
    REACTIVATED,
    SUSPENDED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["identity."];
/// The handlers' `STREAM_PREFIX`, which `extractIdFromStreamId` strips.
pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
/// Registration's display-name reservations are not among them (see the
/// README).
pub const OWNED_TABLES: &[&str] = &["identity_accounts"];
pub const TRUNCATE: &str = "TRUNCATE TABLE identity_accounts";
/// `accountBadgeKeys`, which is also their `localeCompare` order.
pub const BADGE_KEYS: [&str; 3] = ["founding-account", "manual-payout-review", "trusted-seller"];
pub const FOUNDING_ACCOUNT: &str = "founding-account";
/// `accountEnforcementReasonCodes`: suspension and closure.
pub const REASONS: [&str; 6] = [
    "policy-violation",
    "fulfillment-failure",
    "payment-risk",
    "identity-verification",
    "seller-requested",
    "operator-other",
];
/// `accountEnforcementReversalReasonCodes`: reactivation.
pub const REVERSAL_REASONS: [&str; 4] = [
    "appeal-upheld",
    "issue-resolved",
    "operator-error",
    "operator-other",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "identity",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "account mutation rejected",
    interrupted: "account transaction interrupted",
};

/// `updateAccountBadges`: the stored badges, read first.
pub const BADGES_READ_SQL: &str = r#"SELECT badges FROM identity_accounts WHERE account_id = $1"#;
/// `updateAccountBadges`: the changed set, as `JSON.stringify` text.
pub const BADGES_SQL: &str = r#"UPDATE identity_accounts
     SET badges = $2::jsonb,
         updated_at = $3
     WHERE account_id = $1"#;
/// The created handler's upsert; the id comes from the payload.
pub const CREATED_SQL: &str = r#"INSERT INTO identity_accounts (
           account_id,
           name,
           display_name,
           account_type,
           status,
           badges,
           updated_at
         )
         VALUES ($1, $2, $3, $4, 'active', '[]'::jsonb, $5)
         ON CONFLICT (account_id) DO UPDATE
         SET name = $2,
             display_name = $3,
             account_type = $4,
             status = 'active',
             updated_at = $5"#;
/// The profile handler's update.
pub const PROFILE_SQL: &str = r#"UPDATE identity_accounts
         SET name = $2,
             display_name = $3,
             updated_at = $4
         WHERE account_id = $1"#;
/// The suspended handler's guarded update.
pub const SUSPENDED_SQL: &str = r#"UPDATE identity_accounts
         SET status = 'suspended',
             last_enforcement_action_id = CASE WHEN $2::boolean THEN $3 ELSE last_enforcement_action_id END,
             last_enforcement_reason = CASE WHEN $2::boolean THEN $4 ELSE last_enforcement_reason END,
             last_enforcement_reference = CASE WHEN $2::boolean THEN $5::jsonb ELSE last_enforcement_reference END,
             last_enforcement_at = CASE WHEN $2::boolean THEN $6::timestamptz ELSE last_enforcement_at END,
             last_global_position = $7::bigint,
             updated_at = $6
         WHERE account_id = $1
           AND (last_global_position IS NULL OR last_global_position < $7::bigint)"#;
/// The reactivated handler's guarded update.
pub const REACTIVATED_SQL: &str = r#"UPDATE identity_accounts
         SET status = 'active',
             last_enforcement_action_id = CASE WHEN $2::boolean THEN $3 ELSE last_enforcement_action_id END,
             last_enforcement_reason = CASE WHEN $2::boolean THEN $4 ELSE last_enforcement_reason END,
             last_enforcement_reference = CASE WHEN $2::boolean THEN $5::jsonb ELSE last_enforcement_reference END,
             last_enforcement_at = CASE WHEN $2::boolean THEN $6::timestamptz ELSE last_enforcement_at END,
             last_global_position = $7::bigint,
             updated_at = $6
         WHERE account_id = $1
           AND (last_global_position IS NULL OR last_global_position < $7::bigint)"#;
/// The closed handler's guarded update.
pub const CLOSED_SQL: &str = r#"UPDATE identity_accounts
         SET status = 'closed',
             last_enforcement_action_id = CASE WHEN $2::boolean THEN $3 ELSE last_enforcement_action_id END,
             last_enforcement_reason = CASE WHEN $2::boolean THEN $4 ELSE last_enforcement_reason END,
             last_enforcement_reference = CASE WHEN $2::boolean THEN $5::jsonb ELSE last_enforcement_reference END,
             last_enforcement_at = CASE WHEN $2::boolean THEN $6::timestamptz ELSE last_enforcement_at END,
             last_global_position = $7::bigint,
             updated_at = $6
         WHERE account_id = $1
           AND (last_global_position IS NULL OR last_global_position < $7::bigint)"#;
/// The founders-window handler's update.
pub const FOUNDERS_WINDOW_SQL: &str = r#"UPDATE identity_accounts
         SET founders_window_started_at = $2,
             founders_window_ends_at = $3,
             updated_at = $4
         WHERE account_id = $1"#;
/// The founding-account assignment's founder number.
pub const FOUNDER_NUMBER_SQL: &str =
    r#"UPDATE identity_accounts SET founder_number = $2 WHERE account_id = $1"#;
/// The founding-account removal's cleared founder number.
pub const FOUNDER_NUMBER_CLEAR_SQL: &str =
    r#"UPDATE identity_accounts SET founder_number = NULL WHERE account_id = $1"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// The badge change `updateAccountBadges` applies to the stored set.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Badge {
    /// `addAccountBadge` with a key the domain records.
    Assign(&'static str),
    /// The removed handler's filter: a string key drops each stored key equal
    /// to it; any other value drops none.
    Remove(Option<String>),
}

/// One step of a handler, in the incumbent's order.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Write(Statement),
    /// `updateAccountBadges`: read the stored badges, then write the changed
    /// set (an update of no row when the account is unknown).
    Badges {
        account_id: String,
        recorded_at: String,
        change: Badge,
    },
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws (`extractIdFromStreamId` on a stream
    /// outside `identity.account-`, or `parseAccountEnforcementEventData` on
    /// an enforcement it refuses), which quarantines the stream.
    Poison(&'static str),
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until
    /// an operator hands it back to the incumbent.
    ObjectBind(&'static str),
    /// An assigned badge key outside `accountBadgeKeys`. The domain never
    /// records one; the incumbent writes it into the set (or, for a value
    /// that is not a string, can throw in its sort), so the group stalls.
    BadgeKey,
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// `parseStrictTypedUlid`: the prefix, then 26 upper-case Crockford
/// characters whose time part `decodeTime` accepts (a first character of at
/// most 7, so the time fits in 48 bits).
pub fn strict_ulid(value: &str, prefix: &str) -> bool {
    let Some(body) = value
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('_'))
    else {
        return false;
    };
    body.len() == 26
        && body.as_bytes()[0] <= b'7'
        && body
            .bytes()
            .all(|b| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b)))
}

/// `parseSupportRequestId`: a ULID, 26 lowercase hex characters for a request that a
/// released stock reservation opened, or a seed's name.
pub fn support_request_id(value: &str) -> bool {
    strict_ulid(value, "sup")
        || value.strip_prefix("sup_").is_some_and(|body| {
            let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
            let seeded = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_';
            (body.len() == 26 && body.bytes().all(hex))
                || body
                    .strip_prefix("seed_")
                    .is_some_and(|name| (1..=128).contains(&name.len()) && name.bytes().all(seeded))
        })
}

/// The enforcement an event carries, as the handler binds it.
#[derive(Debug, PartialEq, Eq)]
pub struct Enforcement {
    pub action_id: String,
    pub reason: String,
    /// `JSON.stringify` of the parsed reference, or `None` for a null one.
    pub reference: Option<String>,
}

/// `parseAccountEnforcementEventData`: `None` for an empty payload, the
/// parsed enforcement for exactly `{ enforcement }`, a poison where it throws.
pub fn enforcement(
    data: &Map<String, Value>,
    allowed: &[&str],
) -> Result<Option<Enforcement>, Stop> {
    const REFUSED: Stop = Stop::Poison("enforcement");
    if data.is_empty() {
        return Ok(None);
    }
    if data.len() != 1 {
        return Err(REFUSED);
    }
    let value = data
        .get("enforcement")
        .and_then(Value::as_object)
        .ok_or(REFUSED)?;
    // assertPlainObjectWithKeys: exactly these members.
    let keys = ["version", "enforcementActionId", "reason", "reference"];
    if value.len() != keys.len() || !keys.iter().all(|k| value.contains_key(*k)) {
        return Err(REFUSED);
    }
    if value["version"].as_f64() != Some(1.0) {
        return Err(REFUSED);
    }
    let action_id = value["enforcementActionId"].as_str().ok_or(REFUSED)?;
    let reason = value["reason"]
        .as_str()
        .filter(|r| allowed.contains(r))
        .ok_or(REFUSED)?;
    let reference = match &value["reference"] {
        Value::Null => None,
        Value::Object(reference) => {
            if reference.len() != 2
                || reference.get("kind").and_then(Value::as_str) != Some("support-request")
            {
                return Err(REFUSED);
            }
            let id = reference
                .get("supportRequestId")
                .and_then(Value::as_str)
                .filter(|id| support_request_id(id))
                .ok_or(REFUSED)?;
            Some(format!(
                r#"{{"kind":"support-request","supportRequestId":{}}}"#,
                Value::String(id.to_owned())
            ))
        }
        _ => return Err(REFUSED),
    };
    if !strict_ulid(action_id, "enf") {
        return Err(REFUSED);
    }
    Ok(Some(Enforcement {
        action_id: action_id.to_owned(),
        reason: reason.to_owned(),
        reference,
    }))
}

/// The set `updateAccountBadges` writes, as `JSON.stringify` text.
/// `readAccountBadgeKeys` keeps the stored array's known keys in order, with
/// any duplicates; an assignment adds the key and sorts a unique set, while a
/// removal only filters.
pub fn badges_after(stored: Option<&Value>, change: &Badge) -> String {
    let current: Vec<&str> = match stored {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .filter(|key| BADGE_KEYS.contains(key))
            .collect(),
        _ => Vec::new(),
    };
    let next: Vec<&str> = match change {
        Badge::Assign(key) => BADGE_KEYS
            .into_iter()
            .filter(|b| b == key || current.contains(b))
            .collect(),
        Badge::Remove(key) => current
            .into_iter()
            .filter(|b| key.as_deref() != Some(*b))
            .collect(),
    };
    Value::from(next).to_string()
}

/// The badge write for an account once its stored set is known.
pub fn badges_write(account_id: &str, badges: String, recorded_at: &str) -> Statement {
    Statement {
        sql: BADGES_SQL,
        values: vec![
            Some(account_id.to_owned()),
            Some(badges),
            Some(recorded_at.to_owned()),
        ],
    }
}

/// The incumbent's steps for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Vec<Step>>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data, &row.stream, row.position, &row.recorded_at).map(Some)
}

fn write(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Write(Statement { sql, values })
}

/// The steps for a payload object; `position` is `event.globalPosition` and
/// `recorded_at` is `event.timing.recordedAt`. Each handler's throw comes
/// before its binds, as in the incumbent, whose transaction rolls back
/// whatever it wrote first.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    stream: &str,
    position: i64,
    recorded_at: &str,
) -> Result<Vec<Step>, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = || Some(recorded_at.to_owned());
    // extractIdFromStreamId throws on another prefix.
    let account = || {
        stream
            .strip_prefix(ACCOUNT_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    Ok(match kind {
        CREATED => vec![write(
            CREATED_SQL,
            vec![
                member("accountId")?,
                member("name")?,
                member("displayName")?,
                member("accountType")?,
                recorded(),
            ],
        )],
        PROFILE_UPDATED => {
            let id = account()?;
            vec![write(
                PROFILE_SQL,
                vec![
                    Some(id),
                    member("name")?,
                    member("displayName")?,
                    recorded(),
                ],
            )]
        }
        SUSPENDED | REACTIVATED | CLOSED => {
            let id = account()?;
            let (sql, allowed): (_, &[&str]) = match kind {
                SUSPENDED => (SUSPENDED_SQL, &REASONS[..]),
                REACTIVATED => (REACTIVATED_SQL, &REVERSAL_REASONS[..]),
                _ => (CLOSED_SQL, &REASONS[..]),
            };
            let parsed = enforcement(data, allowed)?;
            let (found, action, reason, reference) = match parsed {
                None => (false, None, None, None),
                Some(e) => (true, Some(e.action_id), Some(e.reason), e.reference),
            };
            vec![write(
                sql,
                vec![
                    Some(id),
                    Some(found.to_string()),
                    action,
                    reason,
                    reference,
                    recorded(),
                    Some(position.to_string()),
                ],
            )]
        }
        FOUNDERS_WINDOW_OPENED => {
            let id = account()?;
            vec![write(
                FOUNDERS_WINDOW_SQL,
                vec![
                    Some(id),
                    member("betaAccessStartedAt")?,
                    member("foundersWindowEndsAt")?,
                    recorded(),
                ],
            )]
        }
        BADGE_ASSIGNED => {
            let id = account()?;
            let key = match data.get("badgeKey") {
                Some(Value::String(key)) => BADGE_KEYS.into_iter().find(|b| *b == key.as_str()),
                _ => None,
            }
            .ok_or(Stop::BadgeKey)?;
            // `founderNumber !== undefined`: a null binds NULL.
            let founder = match data.get("founderNumber") {
                Some(number) if key == FOUNDING_ACCOUNT => {
                    Some(bind(Some(number), "founderNumber")?)
                }
                _ => None,
            };
            let mut steps = vec![Step::Badges {
                account_id: id.clone(),
                recorded_at: recorded_at.to_owned(),
                change: Badge::Assign(key),
            }];
            if let Some(number) = founder {
                steps.push(write(FOUNDER_NUMBER_SQL, vec![Some(id), number]));
            }
            steps
        }
        _ => {
            let id = account()?;
            let key = data
                .get("badgeKey")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let clears = key.as_deref() == Some(FOUNDING_ACCOUNT);
            let mut steps = vec![Step::Badges {
                account_id: id.clone(),
                recorded_at: recorded_at.to_owned(),
                change: Badge::Remove(key),
            }];
            if clears {
                steps.push(write(FOUNDER_NUMBER_CLEAR_SQL, vec![Some(id)]));
            }
            steps
        }
    })
}
