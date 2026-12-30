//! Retained Catalog Scope Sync Count Quote admission. No request authentication,
//! database connection, provider, or serving behavior lives in this crate.

mod acquisition_attempt;
mod acquisition_execution;
mod acquisition_preflight;
mod baseline_profile;
mod billing_period;
mod capture_acquisition_command;
mod capture_baseline;
mod capture_baseline_command;
mod capture_classification;
mod capture_close;
mod capture_evidence;
mod capture_journal;
mod capture_planner_command;
mod capture_planner_observation;
mod capture_quote_command;
mod capture_schema;
mod current_count;
mod fingerprint;
mod import_credits;
mod issuance;
mod ledger_admission;
mod ledger_writes;
mod planning_count;
mod preparation;
mod read;
mod schema;
mod scrydex_count_wire;
mod scrydex_usage;
mod usage_authority;

pub use acquisition_attempt::*;
pub use acquisition_execution::*;
pub use acquisition_preflight::*;
pub use baseline_profile::{CAPTURE_BASELINE_PROFILES_SQL, StoredBaselineProfile};
pub use billing_period::{CountPeriodDecision, CountPeriodGate};
pub use capture_acquisition_command::*;
pub use capture_baseline::*;
pub use capture_baseline_command::*;
pub use capture_classification::*;
pub use capture_close::*;
pub use capture_evidence::*;
pub use capture_journal::*;
pub use capture_planner_command::*;
pub use capture_planner_observation::*;
pub use capture_quote_command::*;
pub use current_count::*;
pub use fingerprint::stringify_postgres_jsonb;
pub use import_credits::*;
pub use issuance::*;
pub use ledger_admission::*;
pub use ledger_writes::*;
pub use planning_count::*;
pub use preparation::*;
pub use read::*;
pub use scrydex_count_wire::*;
pub use scrydex_usage::*;
pub use usage_authority::{
    InvalidUsageHistory, USAGE_AUTHORITY_SQL, USAGE_AUTHORITY_UPSERT_SQL, USAGE_HISTORY_SQL,
    UsageAuthorityQuery, UsageAuthorityReads, UsageAuthorityRow, UsageAuthorityWrite,
    UsageHistoryQuery, UsageHistoryRow,
};

use fingerprint::{Fields, canonical_json, canonical_object, sha256};
use serde_json::{Error, from_str, json, value::RawValue};

const COUNT_FRESH_MS: i64 = 900_000;

/// Fingerprint a PostgreSQL JSONB value using the incumbent's ECMAScript
/// canonical JSON. Read the original JSON text, not a lossy host object.
pub fn count_fingerprint(value: &RawValue) -> Result<String, Error> {
    canonical_json(value).map(|canonical| sha256(&canonical))
}

/// Hash already-serialized Catalog wire bytes without canonicalizing keys.
pub fn json_wire_fingerprint(bytes: &str) -> String {
    sha256(bytes)
}

/// Only the host may supply identity from an admitted event-store context.
pub struct QuoteOwner(String);

impl QuoteOwner {
    pub fn from_admitted_context(tenant: &str, account: &str, user: &str) -> Self {
        Self(sha256(
            &json!({ "account": account, "tenantId": tenant, "user": user }).to_string(),
        ))
    }
}

/// Missing, foreign, corrupted, and mismatched quotes are deliberately opaque.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuoteRefused;

/// Admit only a strictly valid, owned payload for the requested stored quote.
/// This does not reapply expiration or any write-side acquisition restrictions.
pub fn verify_owned_quote<'a>(
    payload: Option<&'a RawValue>,
    quote_id: &str,
    owner: &QuoteOwner,
) -> Result<&'a RawValue, QuoteRefused> {
    let payload: Fields<'_> =
        from_str(payload.ok_or(QuoteRefused)?.get()).map_err(|_| QuoteRefused)?;
    if payload.len() != 2
        || schema::string(payload.get("owner").ok_or(QuoteRefused)?).as_deref() != Some(&owner.0)
    {
        return Err(QuoteRefused);
    }
    let quote = *payload.get("quote").ok_or(QuoteRefused)?;
    let mut fields: Fields<'_> = from_str(quote.get()).map_err(|_| QuoteRefused)?;
    if !schema::quote(&fields) || schema::string(fields["quoteId"]).as_deref() != Some(quote_id) {
        return Err(QuoteRefused);
    }
    let fingerprint =
        schema::string(fields.remove("fingerprint").ok_or(QuoteRefused)?).ok_or(QuoteRefused)?;
    let canonical = canonical_object(fields).map_err(|_| QuoteRefused)?;
    if sha256(&canonical) != fingerprint {
        return Err(QuoteRefused);
    }
    Ok(quote)
}
