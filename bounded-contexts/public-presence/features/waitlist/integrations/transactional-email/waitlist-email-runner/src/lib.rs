//! The leased Public Presence waitlist email group: the waitlist's own signup
//! facts and Identity's founders-window fact into Public Presence's
//! notification outbox, both subscriptions under the group's one lease, with
//! the group's replay-only recovery and the operator's blocked-stream retry of
//! either member. No bootstrap, wake, readiness or serving change. Each fact
//! becomes the outbox inserts of the incumbent
//! `buildWaitlistTransactionalEmailProjectionHandlers`: four scheduled nurture
//! emails for a recorded signup, one beta invitation for an admitted one and
//! one founders admission email for an account whose signup is stored. None is
//! written while we have no postal address, or for an address that stopped
//! these emails, and a fact withheld so stays withheld in a replay. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js, time};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod emails;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "public-presence.waitlist-transactional-email";
pub const PROJECTION: &str = "public-presence-waitlist-transactional-email-projection";
pub const LEASE: &str =
    "projection-group:public-presence.public-presence-waitlist-transactional-email-projection";
pub const SIGNUPS_KEY: &str =
    "public-presence-waitlist-transactional-email-projection:public-presence:v1";
pub const ACCOUNTS_KEY: &str =
    "public-presence-waitlist-transactional-email-projection:identity:v1";
pub const RECORDED: &str = "public-presence.waitlist-signup.recorded";
pub const ADMITTED: &str = "public-presence.waitlist-signup.admitted";
pub const WINDOW_OPENED: &str = "identity.account.founders-window-opened";
/// The worker graph's event types, which each member's event page binds.
pub const SIGNUP_EVENT_TYPES: [&str; 2] = [RECORDED, ADMITTED];
pub const ACCOUNT_EVENT_TYPES: [&str; 1] = [WINDOW_OPENED];
/// The subscriptions' declared `streamPrefixes`.
pub const SIGNUP_STREAM_PREFIXES: &[&str] = &["public-presence.waitlist-signup-"];
pub const ACCOUNT_STREAM_PREFIXES: &[&str] = &[ACCOUNT_STREAM_PREFIX];
const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";
/// The subscriptions' manifest orders.
pub const SIGNUPS_ORDER: u32 = 20;
pub const ACCOUNTS_ORDER: u32 = 21;
/// The outbox's `DEFAULT_MAX_ATTEMPTS`; the handlers pass none.
pub const MAX_ATTEMPTS: &str = "5";
pub const CHANNEL: &str = "email";
pub const CRITICALITY: &str = "operational";

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "public-presence",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "waitlist email mutation rejected",
        interrupted: "waitlist email transaction interrupted",
    }
}

pub const SIGNUPS: Replay = replay("public-presence", SIGNUPS_KEY, &SIGNUP_EVENT_TYPES);
pub const ACCOUNTS: Replay = replay("identity", ACCOUNTS_KEY, &ACCOUNT_EVENT_TYPES);

/// `createPostgresNotificationOutbox`'s enqueue over the default table.
pub const ENQUEUE_SQL: &str = r#"INSERT INTO notification_outbox (
             delivery_id,
             idempotency_key,
             channel,
             message_type,
             criticality,
             correlation_id,
             message_json,
             channel_json,
             source_event_id,
             source_global_position,
             source_occurred_at,
             projection_name,
             status,
             attempt_count,
             max_attempts,
             next_attempt_at,
             created_at,
             updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::bigint, $11, $12, 'pending', 0, $13, $14, $15, $15)
           ON CONFLICT (delivery_id) DO UPDATE SET
             message_type = EXCLUDED.message_type,
             criticality = EXCLUDED.criticality,
             correlation_id = EXCLUDED.correlation_id,
             message_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.message_json
               ELSE EXCLUDED.message_json
             END,
             channel_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.channel_json
               ELSE EXCLUDED.channel_json
             END,
             source_event_id = EXCLUDED.source_event_id,
             source_global_position = EXCLUDED.source_global_position,
             source_occurred_at = EXCLUDED.source_occurred_at,
             projection_name = EXCLUDED.projection_name,
             max_attempts = GREATEST(notification_outbox.max_attempts, EXCLUDED.max_attempts),
             next_attempt_at = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.next_attempt_at
               ELSE LEAST(notification_outbox.next_attempt_at, EXCLUDED.next_attempt_at)
             END,
             updated_at = EXCLUDED.updated_at"#;

/// The incumbent's read of the invited account's stored signup, verbatim.
pub const PROFILE_SQL: &str = "SELECT role, games, has_store_link, inventory_size
           FROM public_presence_waitlist_signups
           WHERE signup_id = $1";

/// The incumbent's read of why a fact's email was withheld before (`readWaitlistMail`), verbatim: no row unless it
/// was.
pub const WITHHELD_SQL: &str =
    "SELECT reason FROM public_presence_waitlist_email_withheld WHERE source_event_id = $1";

/// The incumbent's record that a fact's email is withheld for good, verbatim.
pub const WITHHOLD_SQL: &str =
    "INSERT INTO public_presence_waitlist_email_withheld (source_event_id, reason, withheld_at)
           VALUES ($1, $2, now())
           ON CONFLICT (source_event_id) DO NOTHING";
/// The reasons it records.
pub const NO_POSTAL_ADDRESS: &str = "no-postal-address";
pub const STOPPED: &str = "stopped";
pub const NO_SIGNUP: &str = "no-signup";

/// The incumbent's read of our postal address (`readWaitlistMail`), verbatim: no row or a null one where none is set.
pub const POSTAL_ADDRESS_SQL: &str = "SELECT NULLIF(btrim(regexp_replace(value->>'postalAddress', '[[:space:]]+', ' ', 'g')), '') AS postal_address
           FROM platform_policy_documents
           WHERE policy_key = $1 AND status = 'active' AND effective_from <= now()
             AND (effective_until IS NULL OR now() < effective_until)
           ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";
/// The policy its parameter names.
pub const EMAIL_POLICY: &str = "public-presence.waitlist-emails";

/// The incumbent's read of an address's link key and choice, verbatim. It gives the address its key the first time,
/// and locks its row until the fact commits, so that an address that stops these emails waits for what it queues.
pub const LINK_KEY_SQL: &str =
    "INSERT INTO public_presence_waitlist_email_choices (email, link_key, created_at)
           VALUES ($1, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), now())
           ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
           RETURNING link_key, stopped_at IS NOT NULL AS stopped";

/// The enqueue and its binds, each the text node-postgres sends for the
/// incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<String>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison(&'static str),
    /// A value the incumbent renders or reads in a way this port does not
    /// evaluate. The group stalls until an operator hands it back.
    Unported(&'static str),
}

/// Whom a signup fact writes to.
#[derive(Debug, PartialEq, Eq)]
pub struct Recipient {
    /// The email as stored in the fact, which the message is sent to.
    pub email: String,
    /// It normalized, which the unsubscribe link belongs to.
    pub address: String,
}

/// The recipient of a signup fact, or `None` where the incumbent reads and writes nothing (another type, or a
/// falsy email).
pub fn recipient(row: &Fact) -> Result<Option<Recipient>, Stop> {
    if row.kind != RECORDED && row.kind != ADMITTED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    match truthy(data.get("email")) {
        None => Ok(None),
        Some(Value::String(email)) => Ok(Some(Recipient {
            email: email.clone(),
            address: normalize_email(email, "email")?,
        })),
        // Nothing but a string has a `trim` to call.
        Some(_) => Err(Stop::Poison("email")),
    }
}

/// The enqueues for a signup fact, in the incumbent's order. `now` is the
/// outbox clock's `toISOString()`. Every email is planned before the first is
/// written, as the incumbent maps them.
pub fn signup_emails(
    row: &Fact,
    recipient: &Recipient,
    footer: &emails::Footer,
    now: &str,
) -> Result<Vec<Statement>, Stop> {
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let to = text(&recipient.email);
    if row.kind == ADMITTED {
        let wave = wave_number(data.get("waveNumber"))?;
        let signup = template(data.get("signupId"), "signupId")?;
        let invitation = emails::invitation(&wave, &signup, footer);
        return Ok(vec![statement(
            row,
            &invitation,
            &to,
            None,
            &row.occurred_at,
            now,
        )]);
    }
    // `data.recordedAt ?? event.timing.occurredAt`, then `new Date` of it.
    let recorded = match data.get("recordedAt") {
        None | Some(Value::Null) => &row.occurred_at,
        Some(Value::String(at)) => at,
        Some(_) => return Err(Stop::Unported("recordedAt")),
    };
    let recorded = date(recorded, "recordedAt")?;
    let signup = template(data.get("signupId"), "signupId")?;
    emails::NURTURE
        .iter()
        .map(|(step, days)| {
            let at =
                time::iso(time::add_days(recorded, *days)).ok_or(Stop::Unported("recordedAt"))?;
            Ok(statement(
                row,
                &emails::nurture(*step, &signup, footer),
                &to,
                None,
                &at,
                now,
            ))
        })
        .collect()
}

/// The account a founders-window fact invites: its email as stored in the
/// fact and normalized, and the signup id that email derives.
#[derive(Debug, PartialEq, Eq)]
pub struct Invitee {
    pub email: String,
    pub address: String,
    pub signup_id: String,
}

/// The signup to look up for an account fact, or `None` where the incumbent
/// reads and writes nothing (another type, or a falsy recipient email).
pub fn invitee(row: &Fact) -> Result<Option<Invitee>, Stop> {
    if row.kind != WINDOW_OPENED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    match truthy(data.get("recipientEmail")) {
        None => Ok(None),
        Some(Value::String(email)) => {
            let address = normalize_email(email, "recipientEmail")?;
            Ok(Some(Invitee {
                email: email.clone(),
                signup_id: stable_signup_id(&address),
                address,
            }))
        }
        // Nothing but a string has a `trim` to call.
        Some(_) => Err(Stop::Poison("recipientEmail")),
    }
}

/// The stored signup's columns the incumbent reads.
#[derive(Debug, Clone, PartialEq)]
pub struct Profile {
    pub role: String,
    pub games: Value,
    pub has_store_link: bool,
    pub inventory_size: Option<String>,
}

impl Profile {
    /// `missingCohortFields`: what a selling signup still has to tell.
    fn missing(&self) -> Vec<&'static str> {
        let mut missing = Vec::new();
        if self.role == "buy" {
            return missing;
        }
        if self.games.as_array().is_none_or(Vec::is_empty) {
            missing.push("the games you sell");
        }
        if self.inventory_size.as_deref().is_none_or(str::is_empty) {
            missing.push("your inventory-size range");
        }
        if !self.has_store_link {
            missing.push("an optional TCGplayer or eBay store link");
        }
        missing
    }
}

/// The founders admission email of an account whose signup is stored.
pub fn founders_email(
    row: &Fact,
    invitee: &Invitee,
    profile: &Profile,
    footer: &emails::Footer,
    now: &str,
) -> Result<Statement, Stop> {
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    // `extractIdFromStreamId` throws outside the prefix the page selects.
    let account = row
        .stream
        .strip_prefix(ACCOUNT_STREAM_PREFIX)
        .ok_or(Stop::Poison("streamId"))?;
    let (started_at, starts) = window_date(data, "betaAccessStartedAt")?;
    let (_, ends) = window_date(data, "foundersWindowEndsAt")?;
    let email = emails::founders(
        &invitee.signup_id,
        started_at,
        &starts,
        &ends,
        &profile.missing(),
        footer,
    );
    Ok(statement(
        row,
        &email,
        &text(&invitee.email),
        Some(account),
        started_at,
        now,
    ))
}

/// A window bound's stored text and its `formatDate`. `Intl.DateTimeFormat`
/// throws on an invalid date, so an absent or unreadable one quarantines;
/// `new Date(null)` and a number are valid dates this port does not render.
fn window_date<'a>(
    data: &'a Map<String, Value>,
    name: &'static str,
) -> Result<(&'a str, String), Stop> {
    match data.get(name) {
        None => Err(Stop::Poison(name)),
        Some(Value::String(at)) => Ok((at, long_date(date(at, name)?))),
        Some(_) => Err(Stop::Unported(name)),
    }
}

/// `new Date(text)`, whose later use throws when it is invalid.
fn date(at: &str, name: &'static str) -> Result<i64, Stop> {
    match time::parse(at) {
        time::Parsed::Ms(ms) => Ok(ms),
        time::Parsed::NaN => Err(Stop::Poison(name)),
        time::Parsed::Unknown => Err(Stop::Unported(name)),
    }
}

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

/// `formatDate`: en-US long month, numeric day and year in UTC.
pub fn long_date(ms: i64) -> String {
    let (year, month, day) = time::civil_from_days(ms.div_euclid(86_400_000));
    let month = MONTHS[usize::try_from(month - 1).unwrap_or_default()];
    format!("{month} {day}, {year}")
}

/// `normalizeEmail` of the fact's `name`.
pub fn normalize_email(email: &str, name: &'static str) -> Result<String, Stop> {
    let trimmed = js::trim(email);
    let normalized = trimmed.to_lowercase();
    if !is_email(&normalized) {
        return Err(Stop::Poison(name));
    }
    // Rust and V8 may carry different Unicode case tables.
    if trimmed
        .chars()
        .any(|c| !c.is_ascii() && !c.to_lowercase().eq(std::iter::once(c)))
    {
        return Err(Stop::Unported(name));
    }
    Ok(normalized)
}

/// `stableWaitlistSignupId` of a normalized address: a 32-bit djb2 hash over
/// each character's first UTF-16 unit, in base 36.
pub fn stable_signup_id(address: &str) -> String {
    let hash = address.chars().fold(5381u32, |hash, c| {
        let unit = c.encode_utf16(&mut [0; 2])[0];
        hash.wrapping_mul(33).wrapping_add(u32::from(unit))
    });
    format!("wls_{}", base36(hash))
}

/// `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`.
fn is_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.contains('@')
        && !email.chars().any(js::is_whitespace)
        && domain
            .char_indices()
            .any(|(i, c)| c == '.' && i > 0 && i + 1 < domain.len())
}

/// `Number.prototype.toString(36)` of an unsigned integer.
fn base36(mut n: u32) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(n % 36, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            return digits.iter().rev().collect();
        }
    }
}

/// `${Number(value)}` of the wave.
fn wave_number(value: Option<&Value>) -> Result<String, Stop> {
    Ok(match value {
        None => "NaN".to_owned(),
        Some(Value::Null | Value::Bool(false)) => "0".to_owned(),
        Some(Value::Bool(true)) => "1".to_owned(),
        Some(number @ Value::Number(_)) => js::stringify(number),
        Some(Value::String(s)) => {
            let digits = js::trim(s);
            if digits.is_empty() {
                "0".to_owned()
            } else if digits.bytes().all(|b| b.is_ascii_digit()) {
                digits
                    .parse::<f64>()
                    .ok()
                    .and_then(serde_json::Number::from_f64)
                    .map(|n| js::stringify(&Value::Number(n)))
                    .ok_or(Stop::Unported("waveNumber"))?
            } else {
                return Err(Stop::Unported("waveNumber"));
            }
        }
        Some(_) => return Err(Stop::Unported("waveNumber")),
    })
}

/// `value || null` as a presence: JavaScript's falsy JSON values are absent.
fn truthy(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| match value {
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    })
}

/// `createNotificationDeliveryId`, `createTransactionalEmailNotificationMessage`
/// and the outbox's binds. `to` is the address's JSON text; an account is both
/// the recipient and the actor.
fn statement(
    row: &Fact,
    email: &emails::Email,
    to: &str,
    account: Option<&str>,
    available_at: &str,
    now: &str,
) -> Statement {
    let correlation_id = row.trace_id.as_deref().unwrap_or(&row.id);
    let subject = text(&email.subject);
    let template_id = text(email.template_id);
    let fields: Vec<_> = email
        .template_data
        .iter()
        .map(|(name, value)| (*name, Some(text(value))))
        .collect();
    let template_data = object(&fields);
    let channel_json = object(&[
        ("channel", Some(text(CHANNEL))),
        (
            "to",
            Some(format!("[{}]", object(&[("email", Some(to.to_owned()))]))),
        ),
        ("subject", Some(subject.clone())),
        ("templateId", Some(template_id.clone())),
        ("templateVersion", Some("1".to_owned())),
        ("templateData", Some(template_data.clone())),
    ]);
    let message_json = object(&[
        ("messageType", Some(text(&email.message_type))),
        ("criticality", Some(text(CRITICALITY))),
        ("category", email.category.map(text)),
        ("recipientAccountId", account.map(text)),
        ("title", Some(subject.clone())),
        ("body", Some(subject)),
        ("templateId", Some(template_id)),
        ("templateVersion", Some("1".to_owned())),
        ("locale", Some(text("en"))),
        ("templateData", Some(template_data)),
        ("channels", Some(format!("[{channel_json}]"))),
        ("idempotencyKey", Some(text(&email.idempotency_key))),
        ("correlationId", Some(text(correlation_id))),
        (
            "actor",
            Some(object(&[
                ("userId", Some("null".to_owned())),
                (
                    "accountId",
                    Some(account.map_or_else(|| "null".to_owned(), text)),
                ),
            ])),
        ),
    ]);
    Statement {
        sql: ENQUEUE_SQL,
        values: vec![
            // A message's only email channel is delivered under its
            // idempotency key.
            email.idempotency_key.clone(),
            email.idempotency_key.clone(),
            CHANNEL.to_owned(),
            email.message_type.clone(),
            CRITICALITY.to_owned(),
            correlation_id.to_owned(),
            message_json,
            channel_json,
            row.id.clone(),
            row.position.to_string(),
            row.occurred_at.clone(),
            PROJECTION.to_owned(),
            MAX_ATTEMPTS.to_owned(),
            available_at.to_owned(),
            now.to_owned(),
        ],
    }
}

/// A template literal's substitution of a primitive; undefined is
/// `undefined`. An object or array stalls.
fn template(value: Option<&Value>, name: &'static str) -> Result<String, Stop> {
    match value {
        None => Ok("undefined".to_owned()),
        Some(Value::Null) => Ok("null".to_owned()),
        Some(Value::Bool(b)) => Ok(b.to_string()),
        Some(value @ Value::Number(_)) => Ok(js::stringify(value)),
        Some(Value::String(s)) => Ok(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => Err(Stop::Unported(name)),
    }
}

fn text(s: &str) -> String {
    js::stringify(&Value::String(s.to_owned()))
}

/// `JSON.stringify` of an object literal in its member order, omitting the
/// undefined members.
fn object(fields: &[(&str, Option<String>)]) -> String {
    let body: Vec<String> = fields
        .iter()
        .filter_map(|(k, v)| v.as_ref().map(|v| format!("{}:{v}", text(k))))
        .collect();
    format!("{{{}}}", body.join(","))
}
