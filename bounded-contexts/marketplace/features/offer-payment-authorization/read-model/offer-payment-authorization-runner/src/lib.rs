//! The leased Marketplace offer payment authorization projection replay pass,
//! its truncating reset-and-replay recovery and the operator's blocked-stream
//! retry. No bootstrap, wake, readiness or serving change. Each stored
//! authorization fact becomes the upsert of the incumbent
//! `buildAuthorizationProjection` after its record schema's parse. See the
//! README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod schema;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.offer-payment-authorization-projection";
pub const PROJECTION: &str = "marketplace.offer-payment-authorization-projection";
pub const CHECKPOINT: &str = "marketplace.offer-payment-authorization-projection:marketplace:v1";
pub const LEASE: &str =
    "projection-group:marketplace.marketplace.offer-payment-authorization-projection";
pub const PREVIEWED: &str = "marketplace.offer-payment-authorization.previewed";
pub const AUTHORIZED: &str = "marketplace.offer-payment-authorization.authorized";
pub const RESUMED: &str = "marketplace.offer-payment-authorization.resumed";
pub const REVOKED: &str = "marketplace.offer-payment-authorization.revoked";
pub const HELD: &str = "marketplace.offer-payment-authorization.held";
pub const UNAVAILABLE: &str = "marketplace.offer-payment-authorization.payment-method-unavailable";
pub const REQUIRED: &str = "marketplace.offer-payment-authorization.marked-required";
/// The worker graph's order (the subscription's declared types), which the
/// event page binds. The standing `changed` fact is not among them.
pub const EVENT_TYPES: [&str; 7] = [
    PREVIEWED,
    AUTHORIZED,
    RESUMED,
    REVOKED,
    HELD,
    UNAVAILABLE,
    REQUIRED,
];
/// The subscription's declared `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["marketplace.offer-payment-authorization-"];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["marketplace_offer_payment_authorizations"];
pub const TRUNCATE: &str = "TRUNCATE TABLE marketplace_offer_payment_authorizations";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "marketplace",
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
    rejected: "marketplace offer payment authorization mutation rejected",
    interrupted: "marketplace offer payment authorization transaction interrupted",
};

pub const UPSERT_SQL: &str = r#"INSERT INTO marketplace_offer_payment_authorizations (
        account_id, state, generation, use_balance, instrument_id, instrument_category, consent_version, latest_held_order_id, stream_version
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (account_id) DO UPDATE SET
        state = EXCLUDED.state, generation = EXCLUDED.generation, use_balance = EXCLUDED.use_balance,
        instrument_id = EXCLUDED.instrument_id, instrument_category = EXCLUDED.instrument_category,
        consent_version = EXCLUDED.consent_version, latest_held_order_id = EXCLUDED.latest_held_order_id,
        stream_version = EXCLUDED.stream_version
      WHERE marketplace_offer_payment_authorizations.stream_version < EXCLUDED.stream_version"#;

/// The upsert's nine binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
pub type Values = [Option<String>; 9];

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's record schema refuses the payload, so its handler
    /// throws and the stream is quarantined on both sides.
    Poison,
}

/// The incumbent's binds for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Values>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let record = schema::record(data).ok_or(Stop::Poison)?;
    // Every lifecycle fact appends together with its standing fact, and the
    // row carries the standing fact's version; a preview has none.
    let version = row.version + i64::from(row.kind != PREVIEWED);
    let text = |value: Option<&str>| value.map(str::to_owned);
    let source = record.source;
    Ok(Some([
        text(Some(record.buyer_account_id)),
        text(Some(record.state)),
        Some(record.generation.to_string()),
        Some(source.is_some_and(|s| s.use_balance).to_string()),
        text(source.and_then(|s| s.instrument_id)),
        text(source.and_then(|s| s.category)),
        text(record.consent_version),
        text(record.latest_held_order_id),
        Some(version.to_string()),
    ]))
}
