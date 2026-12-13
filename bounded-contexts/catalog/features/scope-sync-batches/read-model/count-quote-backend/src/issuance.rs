//! Issue a sealed Catalog count quote without acquiring capacity or sending.

use std::{collections::BTreeMap, future::Future};

use serde::Serialize;
use serde_json::{
    from_str,
    value::{RawValue, to_raw_value},
};

use crate::{
    COUNT_FRESH_MS, CountAcquireError, CountQuoteContext, CountSelectionReads, QuoteOwner,
    QuoteRefused, count_fingerprint,
    fingerprint::Fields,
    schema::{target, utc_millis_iso, valid_uuid},
};

pub struct CountQuoteRequest<'a> {
    pub owner: &'a QuoteOwner,
    pub selection: &'a RawValue,
    pub cap: Option<f64>,
}

/// The fixed append's quote ID and incumbent `{"quote": ..., "owner": ...}`
/// payload. Only this crate can build an issuance write.
pub struct NewCountQuote<'a> {
    quote_id: &'a str,
    payload: &'a RawValue,
}

impl NewCountQuote<'_> {
    pub fn bindings(&self) -> (&str, &RawValue) {
        (self.quote_id, self.payload)
    }
}

pub trait CountQuoteIssuingPorts: CountQuoteContext {
    /// A fresh UUID v4 from the host, never a browser-supplied key.
    fn new_count_quote_id(&mut self) -> Result<String, Self::LedgerError>;

    /// Append one quoted event in the owning account slot and return only
    /// after commit acknowledgement. Do not retry a lost acknowledgement here.
    fn append_quoted(
        &mut self,
        quote: NewCountQuote<'_>,
    ) -> impl Future<Output = Result<(), Self::LedgerError>>;
}

type IssuanceResult<P> = Result<
    Box<RawValue>,
    CountAcquireError<
        <P as CountQuoteContext>::LedgerError,
        <P as CountSelectionReads>::ResolveError,
    >,
>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UnsignedQuote<'a> {
    quote_id: &'a str,
    membership_fingerprint: &'a str,
    targets: &'a [Box<RawValue>],
    authority: QuotedAuthority<'a>,
    selection: &'a RawValue,
    planned_credits: u32,
    cap: u32,
    expires_at: String,
    state: &'static str,
}

#[derive(Serialize)]
struct QuotedAuthority<'a> {
    fingerprint: &'a str,
    headroom: Option<u32>,
    allowed: bool,
}

#[derive(Serialize)]
struct LedgerPayload<'a> {
    quote: &'a RawValue,
    owner: &'a str,
}

pub async fn issue_count_quote<P: CountQuoteIssuingPorts>(
    request: CountQuoteRequest<'_>,
    ports: &mut P,
) -> IssuanceResult<P> {
    use CountAcquireError::*;
    let resolved = ports
        .resolve_count_selection(request.selection)
        .await
        .map_err(Resolve)?;
    let authority = ports.read_count_authority().await.map_err(Ledger)?;
    const MAX_TARGETS: u32 = 10_000;
    let cap = match request.cap {
        Some(cap) if (0.0..=f64::from(MAX_TARGETS)).contains(&cap) && cap.fract() == 0.0 => {
            cap as u32
        }
        Some(_) => return Err(Refused(QuoteRefused)),
        None => MAX_TARGETS,
    };
    if resolved.membership_fingerprint.is_empty()
        || resolved.targets.len() > MAX_TARGETS as usize
        || authority.fingerprint.is_empty()
        || authority
            .headroom
            .is_some_and(|headroom| headroom > i32::MAX as u32)
    {
        return Err(Refused(QuoteRefused));
    }
    let mut planned_credits = 0;
    for item in &resolved.targets {
        if !target(item) {
            return Err(Refused(QuoteRefused));
        }
        let fields: Fields<'_> = from_str(item.get()).map_err(|_| Refused(QuoteRefused))?;
        planned_credits += u32::from(fields["source"].get() == "null");
    }
    let quote_id = ports.new_count_quote_id().map_err(Ledger)?;
    if !valid_uuid(&quote_id) || quote_id.as_bytes()[14] != b'4' {
        return Err(Refused(QuoteRefused));
    }
    let allowed = authority.allowed && ports.count_acquisition_enabled();
    let expires_at = ports
        .now_unix_ms()
        .checked_add(COUNT_FRESH_MS)
        .and_then(utc_millis_iso)
        .ok_or(Refused(QuoteRefused))?;
    let unsigned = UnsignedQuote {
        quote_id: &quote_id,
        membership_fingerprint: &resolved.membership_fingerprint,
        targets: &resolved.targets,
        authority: QuotedAuthority {
            fingerprint: &authority.fingerprint,
            headroom: authority.headroom,
            allowed,
        },
        selection: request.selection,
        planned_credits,
        cap: cap
            .min(planned_credits)
            .min(authority.headroom.unwrap_or(0)),
        expires_at,
        state: "quoted",
    };
    let invalid = |_| Refused(QuoteRefused);
    let raw = to_raw_value(&unsigned).map_err(invalid)?;
    let fingerprint = to_raw_value(&count_fingerprint(&raw).map_err(invalid)?).map_err(invalid)?;
    let mut fields: BTreeMap<String, &RawValue> = from_str(raw.get()).map_err(invalid)?;
    fields.insert("fingerprint".into(), &fingerprint);
    let response = to_raw_value(&fields).map_err(invalid)?;
    let payload = to_raw_value(&LedgerPayload {
        quote: &response,
        owner: &request.owner.0,
    })
    .map_err(invalid)?;
    ports
        .append_quoted(NewCountQuote {
            quote_id: &quote_id,
            payload: &payload,
        })
        .await
        .map_err(Ledger)?;
    Ok(response)
}
