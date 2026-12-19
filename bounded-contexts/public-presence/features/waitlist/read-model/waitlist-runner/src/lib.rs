//! The leased Public Presence waitlist replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored waitlist fact becomes the one statement of the
//! incumbent `buildWaitlistProjectionHandlers`, with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "public-presence.waitlist-projection";
pub const PROJECTION: &str = "public-presence-waitlist-projection";
pub const CHECKPOINT: &str = "public-presence-waitlist-projection:public-presence:v1";
pub const LEASE: &str = "projection-group:public-presence.public-presence-waitlist-projection";
pub const RECORDED: &str = "public-presence.waitlist-signup.recorded";
pub const UPDATED: &str = "public-presence.waitlist-signup.updated";
pub const COHORT_QUALITY: &str = "public-presence.waitlist-signup.cohort-quality-provided";
pub const ADMITTED: &str = "public-presence.waitlist-signup.admitted";
pub const CODE_ISSUED: &str = "public-presence.waitlist-referral-code.issued";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [RECORDED, UPDATED, COHORT_QUALITY, ADMITTED, CODE_ISSUED];
/// The manifest subscription's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["public-presence.waitlist-signup-"];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["public_presence_waitlist_signups"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "public-presence",
    target: "public-presence",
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
    rejected: "waitlist mutation rejected",
    interrupted: "waitlist transaction interrupted",
};

/// `upsertWaitlistSignup`, for recorded and updated signups.
pub const UPSERT_SQL: &str = r#"INSERT INTO public_presence_waitlist_signups (
       signup_id,
       email,
       role,
       interests,
       email_consent_accepted_at,
       marketing_consent_accepted_at,
       referred_by_signup_id,
       page_path,
       referrer,
       utm_source,
       utm_medium,
       utm_campaign,
       utm_content,
       utm_term,
       games,
       has_store_link,
       store_url,
       inventory_size,
       submitted_at,
       updated_at
     ) VALUES (
       $1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17, $18, $19, $19
     )
     ON CONFLICT (signup_id) DO UPDATE
     SET email = EXCLUDED.email,
         role = EXCLUDED.role,
         interests = EXCLUDED.interests,
         email_consent_accepted_at = EXCLUDED.email_consent_accepted_at,
         marketing_consent_accepted_at = EXCLUDED.marketing_consent_accepted_at,
         -- referred_by_signup_id intentionally omitted: referral attribution
         -- is set once at initial signup and must never be overwritten by a
         -- later profile update (updated events never carry the field).
         page_path = EXCLUDED.page_path,
         referrer = EXCLUDED.referrer,
         utm_source = EXCLUDED.utm_source,
         utm_medium = EXCLUDED.utm_medium,
         utm_campaign = EXCLUDED.utm_campaign,
         utm_content = EXCLUDED.utm_content,
         utm_term = EXCLUDED.utm_term,
         games = EXCLUDED.games,
         has_store_link = EXCLUDED.has_store_link,
         store_url = EXCLUDED.store_url,
         inventory_size = EXCLUDED.inventory_size,
         updated_at = EXCLUDED.updated_at"#;

/// `applyCohortQuality`.
pub const COHORT_QUALITY_SQL: &str = r#"UPDATE public_presence_waitlist_signups
     SET games = $2::jsonb,
         has_store_link = $3,
         store_url = $4,
         inventory_size = $5,
         updated_at = $6
     WHERE signup_id = $1"#;

/// `applyAdmission`.
pub const ADMISSION_SQL: &str = r#"UPDATE public_presence_waitlist_signups
     SET admitted_wave = $2,
         beta_invitation_id = $3,
         admitted_at = $4,
         updated_at = $4
     WHERE signup_id = $1"#;

/// `applyPublicReferralCode`.
pub const REFERRAL_CODE_SQL: &str = r#"UPDATE public_presence_waitlist_signups
     SET public_referral_code = $2,
         public_referral_code_issued_at = $3,
         updated_at = GREATEST(updated_at, $3::timestamptz)
     WHERE signup_id = $1
       AND (public_referral_code IS NULL OR public_referral_code = $2)"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to.
    /// This port renders neither, so the group stalls rather than write a
    /// different text.
    Bind(&'static str),
    /// The handler throws (reading a member of an absent or null `source` or
    /// `cohortQuality`), which quarantines the stream.
    Poison(&'static str),
}

/// The incumbent's statement for a stored fact, or `None` for another type.
/// `now` is `new Date().toISOString()` at apply time, which a signup without
/// its own `recordedAt` or `updatedAt` records instead.
pub fn plan(row: &Fact, now: &str) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let field = |key| bind(data.get(key), key);
    Ok(Some(match kind {
        RECORDED | UPDATED => {
            let at = if kind == RECORDED {
                "recordedAt"
            } else {
                "updatedAt"
            };
            // `data.recordedAt ?? new Date().toISOString()`.
            let timestamp = match data.get(at) {
                None | Some(Value::Null) => Some(now.to_owned()),
                value => bind(value, at)?,
            };
            let source = match data.get("source") {
                None | Some(Value::Null) => return Err(Stop::Poison("source")),
                Some(source) => source,
            };
            let source = |key| bind(member(source, key), key);
            // `data.cohortQuality ?? { games: [], hasStoreLink: false, storeUrl: null, inventorySize: null }`.
            let (games, store_link, store_url, inventory) = match data.get("cohortQuality") {
                None | Some(Value::Null) => {
                    (Some("[]".to_owned()), Some("false".to_owned()), None, None)
                }
                Some(quality) => cohort(quality)?,
            };
            Statement {
                sql: UPSERT_SQL,
                values: vec![
                    field("signupId")?,
                    field("email")?,
                    field("role")?,
                    stringify(data.get("interests")),
                    field("emailConsentAcceptedAt")?,
                    field("marketingConsentAcceptedAt")?,
                    field("referredBySignupId")?,
                    source("pagePath")?,
                    source("referrer")?,
                    source("utmSource")?,
                    source("utmMedium")?,
                    source("utmCampaign")?,
                    source("utmContent")?,
                    source("utmTerm")?,
                    games,
                    store_link,
                    store_url,
                    inventory,
                    timestamp,
                ],
            }
        }
        COHORT_QUALITY => {
            let (games, store_link, store_url, inventory) = match data.get("cohortQuality") {
                None | Some(Value::Null) => return Err(Stop::Poison("cohortQuality")),
                Some(quality) => cohort(quality)?,
            };
            Statement {
                sql: COHORT_QUALITY_SQL,
                values: vec![
                    field("signupId")?,
                    games,
                    store_link,
                    store_url,
                    inventory,
                    field("providedAt")?,
                ],
            }
        }
        ADMITTED => Statement {
            sql: ADMISSION_SQL,
            values: vec![
                field("signupId")?,
                field("waveNumber")?,
                field("invitationId")?,
                field("admittedAt")?,
            ],
        },
        _ => Statement {
            sql: REFERRAL_CODE_SQL,
            values: vec![
                field("signupId")?,
                field("publicReferralCode")?,
                field("issuedAt")?,
            ],
        },
    }))
}

type Cohort = (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// A present cohort-quality record's games (`JSON.stringify` text), store
/// link, store URL and inventory size.
fn cohort(quality: &Value) -> Result<Cohort, Stop> {
    Ok((
        stringify(member(quality, "games")),
        bind(member(quality, "hasStoreLink"), "hasStoreLink")?,
        bind(member(quality, "storeUrl"), "storeUrl")?,
        bind(member(quality, "inventorySize"), "inventorySize")?,
    ))
}

/// A property of a value: an object's member, and undefined on any other
/// non-null value (none of these keys is a property of a string or array).
fn member<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value {
        Value::Object(fields) => fields.get(key),
        _ => None,
    }
}

/// `JSON.stringify` bound as text: undefined (SQL NULL) for an absent value,
/// otherwise its text, `null` included.
fn stringify(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// A value as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(value: Option<&Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(key)),
        Some(value) => Some(js::stringify(value)),
    })
}
