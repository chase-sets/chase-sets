//! The leased Channels connection projection replay pass, its truncating recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored fact passes the incumbent's
//! `channelConnectionEventCodec` and becomes the statement of
//! `buildChannelConnectionProjectionHandlers` with node-postgres's binds. See
//! the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "channels.channel-connection-projection";
pub const PROJECTION: &str = "channel-connection-projection";
pub const CHECKPOINT: &str = "channel-connection-projection:channels:v1";
pub const LEASE: &str = "projection-group:channels.channel-connection-projection";
pub const ACTIVATED: &str = "channels.connection.activated";
pub const CONNECTED: &str = "channels.connection.connected";
pub const DISCONNECTED: &str = "channels.connection.disconnected";
pub const PAUSED: &str = "channels.connection.paused";
pub const RESUMED: &str = "channels.connection.resumed";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 5] = [ACTIVATED, CONNECTED, DISCONNECTED, PAUSED, RESUMED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["channels."];
/// The group's `ownedTables`, which its reset truncates.
pub const OWNED_TABLES: &[&str] = &["channel_connections"];
pub const TRUNCATE: &str = "TRUNCATE TABLE channel_connections";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "channels",
    target: "channels",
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
    rejected: "channel connection mutation rejected",
    interrupted: "channel connection transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// A new connection, before setup finishes.
pub const CONNECTED_SQL: &str = r#"INSERT INTO channel_connections (
           connection_id, account_id, provider_key, environment, status,
           created_at, created_at_instant, credential_reference, bindings,
           projection_updated_at, last_stream_version
         )
         VALUES ($1, $2, $3, $4, 'pending-setup', $5::text, ($5::text)::timestamptz, NULL, '[]'::jsonb, $6, $7)
         ON CONFLICT (connection_id) DO UPDATE
         SET account_id = EXCLUDED.account_id,
             provider_key = EXCLUDED.provider_key,
             environment = EXCLUDED.environment,
             status = EXCLUDED.status,
             created_at = EXCLUDED.created_at,
             created_at_instant = EXCLUDED.created_at_instant,
             credential_reference = NULL,
             bindings = '[]'::jsonb,
             projection_updated_at = EXCLUDED.projection_updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE channel_connections.last_stream_version < EXCLUDED.last_stream_version"#;
/// A connection that finished setup, with its storage location bindings.
pub const ACTIVATED_SQL: &str = r#"UPDATE channel_connections
         SET status = 'active',
             credential_reference = $2,
             bindings = $3::jsonb,
             projection_updated_at = $4,
             last_stream_version = $5
         WHERE connection_id = $1
           AND last_stream_version < $5"#;
/// A connection that gave up its credential and bindings.
pub const DISCONNECTED_SQL: &str = r#"UPDATE channel_connections
         SET status = 'disconnected',
             credential_reference = NULL,
             bindings = '[]'::jsonb,
             projection_updated_at = $2,
             last_stream_version = $3
         WHERE connection_id = $1
           AND last_stream_version < $3"#;
/// A pause or a resume.
pub const STATUS_SQL: &str = r#"UPDATE channel_connections
     SET status = $2,
         projection_updated_at = $3,
         last_stream_version = $4
     WHERE connection_id = $1
       AND last_stream_version < $4"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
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
    /// The incumbent's codec throws, which quarantines the stream.
    Poison,
}

/// The incumbent's statement for a handled fact, `None` for another type.
/// The version guards are in the SQL.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    decode(kind, data, row).ok_or(Stop::Poison).map(Some)
}

/// A connected fact as `channelConnectionEventCodec` reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Connected<'a> {
    pub connection: &'a str,
    pub account: &'a str,
    pub provider: &'a str,
    pub environment: &'a str,
    pub created_at: &'a str,
}

/// The codec over a connected fact's data. `None` is a throw.
pub fn connected(data: &Map<String, Value>) -> Option<Connected<'_>> {
    closed(
        data,
        &[
            "connectionId",
            "accountId",
            "providerKey",
            "environment",
            "createdAt",
        ],
    )?;
    Some(Connected {
        connection: opaque_id(data, "connectionId")?,
        account: opaque_id(data, "accountId")?,
        provider: data
            .get("providerKey")?
            .as_str()
            .filter(|v| provider_key(v))?,
        environment: data
            .get("environment")?
            .as_str()
            .filter(|v| matches!(*v, "sandbox" | "production"))?,
        created_at: data.get("createdAt")?.as_str().filter(|v| is_instant(v))?,
    })
}

/// An activated fact as `channelConnectionEventCodec` reads it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Activated<'a> {
    pub connection: &'a str,
    pub reference: Option<&'a str>,
    pub bindings: &'a Value,
}

/// The codec over an activated fact's data. `None` is a throw.
pub fn activated(data: &Map<String, Value>) -> Option<Activated<'_>> {
    closed(data, &["connectionId", "credentialReference", "bindings"])?;
    let reference = match data.get("credentialReference")? {
        Value::Null => None,
        Value::String(reference) if credential_reference(reference) => Some(reference.as_str()),
        _ => return None,
    };
    let bindings = data.get("bindings")?;
    bindings_shape(bindings.as_array()?)?;
    Some(Activated {
        connection: opaque_id(data, "connectionId")?,
        reference,
        bindings,
    })
}

/// The codec over a paused, resumed or disconnected fact's data: its
/// connection. `None` is a throw.
pub fn connection_only(data: &Map<String, Value>) -> Option<&str> {
    closed(data, &["connectionId"])?;
    opaque_id(data, "connectionId")
}

/// `decodeChannelConnectionEvent` and the handler's binds. `None` is a throw.
fn decode(kind: &str, data: &Map<String, Value>, row: &Fact) -> Option<Statement> {
    let recorded = || Some(row.recorded_at.clone());
    let version = || Some(row.version.to_string());
    let text = |value: &str| Some(value.to_owned());
    let (sql, values) = match kind {
        CONNECTED => {
            let fact = connected(data)?;
            (
                CONNECTED_SQL,
                vec![
                    text(fact.connection),
                    text(fact.account),
                    text(fact.provider),
                    text(fact.environment),
                    text(fact.created_at),
                    recorded(),
                    version(),
                ],
            )
        }
        ACTIVATED => {
            let fact = activated(data)?;
            (
                ACTIVATED_SQL,
                vec![
                    text(fact.connection),
                    fact.reference.and_then(text),
                    Some(js::stringify(fact.bindings)),
                    recorded(),
                    version(),
                ],
            )
        }
        _ => {
            let id = text(connection_only(data)?);
            match kind {
                PAUSED => (STATUS_SQL, vec![id, text("paused"), recorded(), version()]),
                RESUMED => (STATUS_SQL, vec![id, text("active"), recorded(), version()]),
                _ => (DISCONNECTED_SQL, vec![id, recorded(), version()]),
            }
        }
    };
    Some(Statement { sql, values })
}

/// `assertClosedRecord` over an object: no field but the allowed ones.
fn closed(data: &Map<String, Value>, allowed: &[&str]) -> Option<()> {
    data.keys()
        .all(|key| allowed.contains(&key.as_str()))
        .then_some(())
}

/// `assertOpaqueId`: 1 to 128 Unicode scalars. A stored text holds no lone
/// surrogate, so every `char` is one.
fn opaque_id<'a>(data: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    data.get(name)?
        .as_str()
        .filter(|id| (1..=128).contains(&id.chars().count()))
}

/// `assertProviderKey`: lower-kebab, 1 to 64 characters.
fn provider_key(key: &str) -> bool {
    key.len() <= 64
        && key.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

/// `assertCredentialReference`: 1 to 512 trimmed scalars without a control
/// character or a name that suggests a secret.
fn credential_reference(reference: &str) -> bool {
    js::trim(reference) == reference
        && (1..=512).contains(&reference.chars().count())
        && !reference.chars().any(|c| c.is_ascii_control())
        && !secret_shaped(reference)
}

/// `SENSITIVE_REFERENCE`. Its `i` flag folds ASCII letters only: without `u`,
/// no other character matches one.
fn secret_shaped(reference: &str) -> bool {
    let lower = reference.to_ascii_lowercase();
    ["password", "passwd", "secret", "bearer", "authorization"]
        .iter()
        .any(|name| lower.contains(name))
        || [
            ("private", "key"),
            ("access", "token"),
            ("refresh", "token"),
            ("api", "key"),
        ]
        .iter()
        .any(|(first, second)| {
            ["", "-", "_"]
                .iter()
                .any(|joint| lower.contains(&format!("{first}{joint}{second}")))
        })
}

/// `assertBindingsShape`, and the activated event's non-empty rule: 1 to 200
/// closed records with unique locations and non-negative safe revisions.
fn bindings_shape(bindings: &[Value]) -> Option<()> {
    let mut locations = BTreeSet::new();
    let valid = (1..=200).contains(&bindings.len())
        && bindings.iter().all(|member| {
            let Some(member) = member.as_object() else {
                return false;
            };
            closed(member, &["storageLocationId", "revision"]).is_some()
                && opaque_id(member, "storageLocationId").is_some_and(|id| locations.insert(id))
                && member
                    .get("revision")
                    .and_then(Value::as_f64)
                    .is_some_and(|n| {
                        n.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&n)
                    })
        });
    valid.then_some(())
}

/// `assertRfc3339Instant`: the pattern, then V8's `Date.parse`. V8 takes any
/// day from 1 to 31 whatever the month, and hour 24 only at exactly midnight.
pub fn is_instant(text: &str) -> bool {
    parse_instant(text).unwrap_or(false)
}

fn parse_instant(text: &str) -> Option<bool> {
    let (date, rest) = text.split_at_checked(10)?;
    let (time, rest) = rest.strip_prefix('T')?.split_at_checked(8)?;
    let [_, month, day] = numbers(date, '-', [4, 2, 2])?;
    let [hour, minute, second] = numbers(time, ':', [2, 2, 2])?;
    let (fraction, zone) = match rest.strip_prefix('.') {
        Some(rest) => {
            let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
            if digits == 0 {
                return None;
            }
            rest.split_at(digits)
        }
        None => ("", rest),
    };
    let [offset_hour, offset_minute] = match zone {
        "Z" => [0, 0],
        _ => numbers(zone.strip_prefix(['+', '-'])?, ':', [2, 2])?,
    };
    let midnight = minute == 0 && second == 0 && fraction.bytes().all(|b| b == b'0');
    Some(
        (1..=12).contains(&month)
            && (1..=31).contains(&day)
            && (hour < 24 || (hour == 24 && midnight))
            && minute < 60
            && second < 60
            && offset_hour < 24
            && offset_minute < 60,
    )
}

/// `N` fields of ASCII digits with the given widths, joined by `separator`.
fn numbers<const N: usize>(text: &str, separator: char, widths: [usize; N]) -> Option<[u32; N]> {
    let mut parts = text.split(separator);
    let mut out = [0; N];
    for (slot, width) in out.iter_mut().zip(widths) {
        let part = parts.next()?;
        if part.len() != width || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *slot = part.parse().ok()?;
    }
    parts.next().is_none().then_some(out)
}
