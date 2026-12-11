//! Acquisition's read-side checks and ordering. No period decision, allocation,
//! debit, or request can be issued by this module.

use serde_json::{from_str, value::RawValue};

use crate::{
    QuoteOwner, QuoteRefused, count_fingerprint,
    fingerprint::Fields,
    schema::{instant_millis, string, target},
    verify_owned_quote,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CountAcquisitionMode {
    Ordinary,
    WholeQuote,
}

pub struct ResolvedCountAcquisition<'a> {
    pub membership_fingerprint: &'a str,
    /// Ordered targets in the same wire shape as the retained quote.
    pub targets: &'a [&'a RawValue],
}

pub struct CountAcquisitionAuthority<'a> {
    pub allowed: bool,
    pub fingerprint: &'a str,
}

pub struct CountAcquisitionPreflight<'a> {
    pub stored_payload: Option<&'a RawValue>,
    pub owner: &'a QuoteOwner,
    pub quote_id: &'a str,
    pub request_fingerprint: &'a str,
    pub enabled: bool,
    pub now_unix_ms: i64,
    pub resolved: ResolvedCountAcquisition<'a>,
    pub authority: CountAcquisitionAuthority<'a>,
    pub mode: CountAcquisitionMode,
    pub has_period_gate: bool,
}

/// The next ledger boundary, not permission to charge or send.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CountAcquisitionNext {
    /// Ordinary approval still precedes any debit.
    ApproveOrdinary,
    /// Evaluate the locked up-front period decision before applying the
    /// captured usage binding. Each eventual ordinary claim is gated again.
    CheckOrdinaryPeriod { then: OrdinaryPeriodContinuation },
    /// Reserve the whole quote under lock; the gated form delegates the
    /// period decision and usage recheck to that same locked operation.
    ReserveWholeQuote { with_period: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrdinaryPeriodContinuation {
    Approve,
    RefuseChangedUsage,
}

pub fn preflight_count_acquisition(
    input: CountAcquisitionPreflight<'_>,
) -> Result<CountAcquisitionNext, QuoteRefused> {
    use CountAcquisitionNext::*;

    let raw = verify_owned_quote(input.stored_payload, input.quote_id, input.owner)?;
    let quote = fields(raw)?;
    let resolved = input.resolved;
    let expires = string(quote["expiresAt"])
        .and_then(|value| instant_millis(&value))
        .ok_or(QuoteRefused)?;
    if !input.enabled
        || string(quote["fingerprint"]).as_deref() != Some(input.request_fingerprint)
        || expires < input.now_unix_ms
        || string(quote["membershipFingerprint"]).as_deref()
            != Some(resolved.membership_fingerprint)
    {
        return Err(QuoteRefused);
    }

    let stored: Vec<&RawValue> = from_str(quote["targets"].get()).map_err(|_| QuoteRefused)?;
    if stored.len() != resolved.targets.len() {
        return Err(QuoteRefused);
    }
    let mut unresolved_blocked = false;
    for (old, &current) in stored.into_iter().zip(resolved.targets) {
        if !target(current) {
            return Err(QuoteRefused);
        }
        let old = fields(old)?;
        let current = fields(current)?;
        let old_source = old["source"];
        let current_source = current["source"];
        if !same_fingerprint(old["query"], current["query"])?
            || (old_source.get() != "null"
                && (current_source.get() == "null"
                    || !same_fingerprint(old_source, current_source)?))
        {
            return Err(QuoteRefused);
        }
        unresolved_blocked |= current["blocked"].get() == "true" && current_source.get() == "null";
    }

    let whole = input.mode == CountAcquisitionMode::WholeQuote;
    if whole {
        // The retained quote schema has already bounded both as binary64 integers.
        let credits = quote["plannedCredits"]
            .get()
            .parse::<f64>()
            .map_err(|_| QuoteRefused)?;
        let cap = quote["cap"]
            .get()
            .parse::<f64>()
            .map_err(|_| QuoteRefused)?;
        if credits < 1.0 || cap < credits || unresolved_blocked {
            return Err(QuoteRefused);
        }
    }

    let quoted_authority = fields(quote["authority"])?;
    let usage_matches = quoted_authority["allowed"].get() == "true"
        && input.authority.allowed
        && string(quoted_authority["fingerprint"]).as_deref() == Some(input.authority.fingerprint);
    match (whole, input.has_period_gate, usage_matches) {
        (false, true, usage_matches) => Ok(CheckOrdinaryPeriod {
            then: if usage_matches {
                OrdinaryPeriodContinuation::Approve
            } else {
                OrdinaryPeriodContinuation::RefuseChangedUsage
            },
        }),
        (true, true, _) => Ok(ReserveWholeQuote { with_period: true }),
        (true, false, true) => Ok(ReserveWholeQuote { with_period: false }),
        (false, false, true) => Ok(ApproveOrdinary),
        (_, false, false) => Err(QuoteRefused),
    }
}

fn fields(raw: &RawValue) -> Result<Fields<'_>, QuoteRefused> {
    from_str(raw.get()).map_err(|_| QuoteRefused)
}

fn same_fingerprint(first: &RawValue, second: &RawValue) -> Result<bool, QuoteRefused> {
    let first = count_fingerprint(first).map_err(|_| QuoteRefused)?;
    let second = count_fingerprint(second).map_err(|_| QuoteRefused)?;
    Ok(first == second)
}
