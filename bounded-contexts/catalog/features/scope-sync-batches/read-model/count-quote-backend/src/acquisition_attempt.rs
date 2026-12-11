//! One target of an approved count acquisition. The host owns all actual
//! persistence and transport; no adapter is registered by this crate.

use std::future::Future;

use serde_json::{from_str, json, value::RawValue};

use crate::{
    COUNT_FRESH_MS, QuoteOwner, QuoteRefused, ScrydexCountKind, ScrydexCountRequest,
    ScrydexPageOneCount, count_fingerprint,
    fingerprint::Fields,
    schema::{string, target, utc_millis_iso},
    verify_owned_quote,
};

pub enum CountDebitMode<'a, Gate> {
    Ordinary { period: Option<&'a Gate> },
    WholeQuote { execution_id: &'a str },
}

pub struct CountTargetAttempt<'a, Gate> {
    pub stored_payload: &'a RawValue,
    pub owner: &'a QuoteOwner,
    pub quote_id: &'a str,
    pub request_fingerprint: &'a str,
    pub authority_fingerprint: &'a str,
    pub current_target: &'a RawValue,
    pub mode: CountDebitMode<'a, Gate>,
}

/// Identity passed unchanged to claim and result; no identity comes from the
/// provider response.
pub struct CountDebitBinding<'a> {
    pub quote: &'a RawValue,
    pub quote_id: &'a str,
    pub owner_fingerprint: &'a str,
    pub expected_authority_fingerprint: &'a str,
    pub scope_record_id: &'a str,
    pub query: &'a RawValue,
    pub query_key: &'a str,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CountDebitClaim {
    Refused,
    ReuseOnly,
    Committed { debit_id: String },
}

pub struct CountSelectionResolution {
    pub membership_fingerprint: String,
    pub targets: Vec<Box<RawValue>>,
}

pub struct CountPageResponse {
    pub body: Box<RawValue>,
    /// The transport's trusted observation time, not a field in the body.
    pub observed_unix_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CountAttemptFailure {
    Definitive,
    /// Request may have been received: transport loss, abort or timeout.
    Uncertain,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CountAttemptState {
    Complete,
    Failed,
    Uncertain,
}

#[derive(Debug)]
pub enum CountTargetOutcome {
    Reused(Box<RawValue>),
    DebitRefused,
    Finished {
        state: CountAttemptState,
        /// Evidence in the acquisition response, not necessarily durable.
        observed: Option<Box<RawValue>>,
        result_acknowledged: bool,
    },
}

pub trait CountSelectionReads {
    type ResolveError;

    fn resolve_count_selection(
        &mut self,
        selection: &RawValue,
    ) -> impl Future<Output = Result<CountSelectionResolution, Self::ResolveError>>;

    fn now_unix_ms(&self) -> i64;
}

pub trait CountAttemptPorts: CountSelectionReads {
    type Period;

    /// The incumbent claim transaction: lock, verify owned approval, target,
    /// expiry, authority, live allocation or ordinary capacity, and applicable
    /// period. Report a committed debit only after commit acknowledgement.
    fn claim_debit(
        &mut self,
        binding: &CountDebitBinding<'_>,
        mode: CountDebitMode<'_, Self::Period>,
    ) -> impl Future<Output = CountDebitClaim>;

    /// One invocation through the host's existing provider-send admission;
    /// this port must not retry. No implementation is included.
    fn send_once(
        &mut self,
        binding: &CountDebitBinding<'_>,
        debit_id: &str,
        request: &ScrydexCountRequest,
    ) -> impl Future<Output = Result<CountPageResponse, CountAttemptFailure>>;

    /// Check and append against that debit, account slot, quote and query.
    /// A false acknowledgement leaves the acquisition uncertain.
    fn record_result(
        &mut self,
        binding: &CountDebitBinding<'_>,
        debit_id: &str,
        result: &RawValue,
    ) -> impl Future<Output = bool>;
}

pub(crate) trait CountAttemptTransport<P> {
    fn send(
        &mut self,
        ports: &mut P,
        binding: &CountDebitBinding<'_>,
        debit_id: &str,
        request: &ScrydexCountRequest,
    ) -> impl Future<Output = Result<CountPageResponse, CountAttemptFailure>>;
}

pub(crate) struct OrdinaryTransport;

impl<P: CountAttemptPorts> CountAttemptTransport<P> for OrdinaryTransport {
    async fn send(
        &mut self,
        ports: &mut P,
        binding: &CountDebitBinding<'_>,
        debit_id: &str,
        request: &ScrydexCountRequest,
    ) -> Result<CountPageResponse, CountAttemptFailure> {
        ports.send_once(binding, debit_id, request).await
    }
}

/// Advance one target after the enclosing acquisition's preflight. A reuse
/// resolver error is propagated, as in the incumbent. No retry happens here.
pub async fn execute_count_target<P: CountAttemptPorts>(
    input: CountTargetAttempt<'_, P::Period>,
    ports: &mut P,
) -> Result<CountTargetOutcome, P::ResolveError> {
    use CountTargetOutcome::*;
    let Ok((quote, current, query_key, scope)) = prepare(&input) else {
        return Ok(DebitRefused);
    };
    if current["source"].get() != "null" {
        return Ok(Reused(current["source"].to_owned()));
    }
    let binding = CountDebitBinding {
        quote,
        quote_id: input.quote_id,
        owner_fingerprint: &input.owner.0,
        expected_authority_fingerprint: input.authority_fingerprint,
        scope_record_id: &scope,
        query: current["query"],
        query_key: &query_key,
    };
    let stored = fields(quote).expect("already verified quote");
    execute_bound_count_target(
        &binding,
        input.mode,
        stored["selection"],
        stored["membershipFingerprint"],
        ports,
        &mut OrdinaryTransport,
    )
    .await
}

pub(crate) async fn execute_bound_count_target<P: CountAttemptPorts>(
    binding: &CountDebitBinding<'_>,
    mode: CountDebitMode<'_, P::Period>,
    selection: &RawValue,
    membership_fingerprint: &RawValue,
    ports: &mut P,
    transport: &mut impl CountAttemptTransport<P>,
) -> Result<CountTargetOutcome, P::ResolveError> {
    use CountTargetOutcome::*;
    let debit_id = match ports.claim_debit(binding, mode).await {
        CountDebitClaim::Refused => return Ok(DebitRefused),
        CountDebitClaim::ReuseOnly => {
            let resolution = ports.resolve_count_selection(selection).await?;
            if string(membership_fingerprint).as_deref() == Some(&resolution.membership_fingerprint)
            {
                for candidate in resolution.targets {
                    if let Some(candidate) =
                        matching_target(&candidate, binding.scope_record_id, binding.query_key)
                    {
                        if candidate["source"].get() != "null" {
                            return Ok(Reused(candidate["source"].to_owned()));
                        }
                        break;
                    }
                }
            }
            return Ok(DebitRefused);
        }
        CountDebitClaim::Committed { debit_id } if !debit_id.is_empty() => debit_id,
        CountDebitClaim::Committed { .. } => return Ok(DebitRefused),
    };
    let attempt = if let Some(request) = bound_request(binding.query) {
        match transport.send(ports, binding, &debit_id, &request).await {
            Ok(page) => evidence(binding, &debit_id, page, ports.now_unix_ms())
                .ok_or(CountAttemptFailure::Definitive),
            Err(error) => Err(error),
        }
    } else {
        Err(CountAttemptFailure::Definitive)
    };
    let (observed, state, outcome) = match attempt {
        Ok(evidence) => (Some(evidence), CountAttemptState::Complete, "complete"),
        Err(CountAttemptFailure::Definitive) => (None, CountAttemptState::Failed, "failed"),
        Err(CountAttemptFailure::Uncertain) => (None, CountAttemptState::Uncertain, "uncertain"),
    };
    let result = serde_json::value::to_raw_value(&json!({
        "outcome": outcome, "evidence": observed.as_deref()
    }))
    .expect("validated result serializes");
    let result_acknowledged = ports.record_result(binding, &debit_id, &result).await;
    Ok(Finished {
        state: if result_acknowledged {
            state
        } else {
            CountAttemptState::Uncertain
        },
        observed,
        result_acknowledged,
    })
}

fn prepare<'a, Period>(
    input: &CountTargetAttempt<'a, Period>,
) -> Result<(&'a RawValue, Fields<'a>, String, String), QuoteRefused> {
    let quote = verify_owned_quote(Some(input.stored_payload), input.quote_id, input.owner)?;
    let stored = fields(quote)?;
    if string(stored["fingerprint"]).as_deref() != Some(input.request_fingerprint)
        || !target(input.current_target)
        || input.authority_fingerprint.is_empty()
        || matches!(input.mode, CountDebitMode::WholeQuote { execution_id: "" })
    {
        return Err(QuoteRefused);
    }
    let current = fields(input.current_target)?;
    let scope = string(current["scopeRecordId"]).ok_or(QuoteRefused)?;
    let query_key = count_fingerprint(current["query"]).map_err(|_| QuoteRefused)?;
    let targets: Vec<&RawValue> = from_str(stored["targets"].get()).map_err(|_| QuoteRefused)?;
    if !targets
        .into_iter()
        .any(|row| matching_target(row, &scope, &query_key).is_some())
    {
        return Err(QuoteRefused);
    }
    Ok((quote, current, query_key, scope))
}

fn fields(value: &RawValue) -> Result<Fields<'_>, QuoteRefused> {
    from_str(value.get()).map_err(|_| QuoteRefused)
}

fn matching_target<'a>(value: &'a RawValue, scope: &str, query_key: &str) -> Option<Fields<'a>> {
    if !target(value) {
        return None;
    }
    let fields = fields(value).ok()?;
    (string(fields["scopeRecordId"]).as_deref() == Some(scope)
        && count_fingerprint(fields["query"]).ok().as_deref() == Some(query_key))
    .then_some(fields)
}

fn bound_request(query: &RawValue) -> Option<ScrydexCountRequest> {
    let fields = fields(query).ok()?;
    let kind = match (
        string(fields["productDomain"])?.as_str(),
        string(fields["kind"])?.as_str(),
    ) {
        ("one-piece", "cards") => ScrydexCountKind::OnePieceCards,
        ("lorcana", "cards") => ScrydexCountKind::LorcanaCards,
        ("one-piece", "sealed") => ScrydexCountKind::OnePieceSealed,
        _ => return None,
    };
    let request = ScrydexCountRequest::page_one(kind, &string(fields["parentValue"])?)?;
    (request.fingerprint().ok()? == string(fields["requestFingerprint"])?).then_some(request)
}

fn evidence(
    binding: &CountDebitBinding<'_>,
    debit_id: &str,
    page: CountPageResponse,
    now: i64,
) -> Option<Box<RawValue>> {
    let page_one = ScrydexPageOneCount::decode(&page.body)?;
    let until = page.observed_unix_ms.checked_add(COUNT_FRESH_MS)?;
    if !(page.observed_unix_ms..=until).contains(&now) {
        return None;
    }
    serde_json::value::to_raw_value(&json!({
        "query": binding.query,
        "validationKind": "page-1-count",
        "sourceId": debit_id,
        "totalCount": page_one.total_count,
        "pageSize": page_one.page_size,
        "returnedPage": page_one.returned_page,
        "returnedItemCount": page_one.returned_item_count,
        "observedAt": utc_millis_iso(page.observed_unix_ms)?,
        "expiresAt": utc_millis_iso(until)?
    }))
    .ok()
}
