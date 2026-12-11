//! Catalog's acquire-existing-quote orchestration. Transaction and transport
//! authority stay behind the typed host ports; no route or adapter is installed.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::Future,
};

use serde_json::{
    from_str,
    value::{RawValue, to_raw_value},
};

use crate::{
    CountAcquisitionAuthority, CountAcquisitionMode, CountAcquisitionNext,
    CountAcquisitionPreflight, CountAttemptPorts, CountAttemptState, CountDebitBinding,
    CountDebitMode, CountSelectionReads, CountTargetOutcome, OrdinaryPeriodContinuation,
    QuoteOwner, QuoteRefused, ResolvedCountAcquisition,
    acquisition_attempt::{CountAttemptTransport, OrdinaryTransport, execute_bound_count_target},
    count_fingerprint,
    fingerprint::Fields,
    preflight_count_acquisition,
    schema::string,
    verify_owned_quote,
};

pub struct CountAcquisitionRequest<'a, Period> {
    pub owner: &'a QuoteOwner,
    pub quote_id: &'a str,
    pub request_fingerprint: &'a str,
    pub mode: CountAcquisitionMode,
    pub period: Option<&'a Period>,
}

pub struct CountOwnedQuote<'a> {
    pub quote: &'a RawValue,
    pub quote_id: &'a str,
    pub owner: &'a QuoteOwner,
    pub request_fingerprint: &'a str,
}

impl CountOwnedQuote<'_> {
    pub fn owner_fingerprint(&self) -> &str {
        &self.owner.0
    }
}

#[derive(serde::Serialize)]
pub struct ObservedCountAuthority {
    pub fingerprint: String,
    pub allowed: bool,
    pub headroom: Option<u32>,
}

#[derive(Debug)]
pub struct CountWholeReservation {
    /// The committed allocation event ID; claims and release use this exact ID.
    pub execution_id: String,
    pub period_decision: Option<Box<RawValue>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CountAcquireError<Ledger, Resolve> {
    Refused(QuoteRefused),
    Ledger(Ledger),
    Resolve(Resolve),
}

type AcquisitionResult<P> = Result<
    CountAcquiredQuote,
    CountAcquireError<
        <P as CountQuoteContext>::LedgerError,
        <P as CountSelectionReads>::ResolveError,
    >,
>;

#[derive(Debug)]
pub struct CountAcquiredQuote {
    /// Incumbent acquired-quote JSON, including only the up-front period decision.
    pub response: Box<RawValue>,
    /// Internal observation; not inserted into the public response.
    pub allocation_end_acknowledged: Option<bool>,
}

pub trait CountQuoteContext: CountSelectionReads {
    type LedgerError;

    fn read_count_authority(
        &mut self,
    ) -> impl Future<Output = Result<ObservedCountAuthority, Self::LedgerError>>;

    fn count_acquisition_enabled(&self) -> bool;
}

pub trait CountAcquisitionPorts: CountAttemptPorts + CountQuoteContext {
    fn load_owned_quote(
        &mut self,
        quote_id: &str,
        owner_fingerprint: &str,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::LedgerError>>;

    /// Evaluate the quote cap minus its recorded debits under the headroom lock.
    fn admit_ordinary_period(
        &mut self,
        quote: &CountOwnedQuote<'_>,
        period: &Self::Period,
    ) -> impl Future<Output = Result<Box<RawValue>, Self::LedgerError>>;

    /// Under the lock, recheck execution history, the period before usage, and
    /// headroom. Return only an acknowledged committed allocation.
    fn reserve_whole_quote(
        &mut self,
        quote: &CountOwnedQuote<'_>,
        authority: &ObservedCountAuthority,
        period: Option<&Self::Period>,
    ) -> impl Future<Output = Result<CountWholeReservation, Self::LedgerError>>;

    fn approve_count_quote(
        &mut self,
        quote: &CountOwnedQuote<'_>,
    ) -> impl Future<Output = Result<(), Self::LedgerError>>;

    /// Fence subsequent claims and release only the unconverted capacity. An
    /// unacknowledged close is not retried and does not replace the main result.
    fn end_count_allocation(
        &mut self,
        quote: &CountOwnedQuote<'_>,
        execution_id: &str,
        state: CountAttemptState,
    ) -> impl Future<Output = bool>;
}

/// The host must drive an admitted acquisition through completion on caller
/// disconnect. A dropped future cannot close a reservation; the ledger's
/// existing expiry still fences it.
pub async fn acquire_count_quote<P: CountAcquisitionPorts>(
    request: CountAcquisitionRequest<'_, P::Period>,
    ports: &mut P,
) -> AcquisitionResult<P> {
    acquire_count_quote_with_transport(request, ports, &mut OrdinaryTransport).await
}

pub(crate) async fn acquire_count_quote_with_transport<P: CountAcquisitionPorts>(
    request: CountAcquisitionRequest<'_, P::Period>,
    ports: &mut P,
    transport: &mut impl CountAttemptTransport<P>,
) -> AcquisitionResult<P> {
    use CountAcquireError::*;

    let payload = ports
        .load_owned_quote(request.quote_id, &request.owner.0)
        .await
        .map_err(Ledger)?;
    let quote =
        verify_owned_quote(payload.as_deref(), request.quote_id, request.owner).map_err(Refused)?;
    let stored = fields(quote).map_err(Refused)?;
    let current = ports
        .resolve_count_selection(stored["selection"])
        .await
        .map_err(Resolve)?;
    let authority = ports.read_count_authority().await.map_err(Ledger)?;
    let targets: Vec<&RawValue> = current.targets.iter().map(Box::as_ref).collect();
    let next = preflight_count_acquisition(CountAcquisitionPreflight {
        stored_payload: payload.as_deref(),
        owner: request.owner,
        quote_id: request.quote_id,
        request_fingerprint: request.request_fingerprint,
        enabled: ports.count_acquisition_enabled(),
        now_unix_ms: ports.now_unix_ms(),
        resolved: ResolvedCountAcquisition {
            membership_fingerprint: &current.membership_fingerprint,
            targets: &targets,
        },
        authority: CountAcquisitionAuthority {
            allowed: authority.allowed,
            fingerprint: &authority.fingerprint,
        },
        mode: request.mode,
        has_period_gate: request.period.is_some(),
    })
    .map_err(Refused)?;
    let index = target_index(stored["targets"]).map_err(Refused)?;
    let owned = CountOwnedQuote {
        quote,
        quote_id: request.quote_id,
        owner: request.owner,
        request_fingerprint: request.request_fingerprint,
    };
    let (execution, period_decision) = match next {
        CountAcquisitionNext::ApproveOrdinary => (None, None),
        CountAcquisitionNext::CheckOrdinaryPeriod { then } => {
            let decision = ports
                .admit_ordinary_period(&owned, request.period.ok_or(Refused(QuoteRefused))?)
                .await
                .map_err(Ledger)?;
            if then == OrdinaryPeriodContinuation::RefuseChangedUsage {
                return Err(Refused(QuoteRefused));
            }
            (None, Some(decision))
        }
        CountAcquisitionNext::ReserveWholeQuote { with_period } => {
            let reserved = ports
                .reserve_whole_quote(&owned, &authority, request.period)
                .await
                .map_err(Ledger)?;
            if reserved.execution_id.is_empty() {
                return Err(Refused(QuoteRefused));
            }
            (
                Some(reserved.execution_id),
                if with_period {
                    reserved.period_decision
                } else {
                    None
                },
            )
        }
    };

    // Like the incumbent's finally, close the known allocation after any
    // approval error or loop result, including a propagated resolution error.
    let mut state = CountAttemptState::Failed;
    let body = async {
        ports.approve_count_quote(&owned).await.map_err(Ledger)?;
        state = CountAttemptState::Complete;
        let mut acquired: Vec<Box<RawValue>> =
            targets.iter().map(|target| (*target).to_owned()).collect();
        for (position, target) in targets.into_iter().enumerate() {
            let current = fields(target).map_err(Refused)?;
            if current["source"].get() != "null" {
                continue;
            }
            let scope = string(current["scopeRecordId"]).ok_or(Refused(QuoteRefused))?;
            let key = count_fingerprint(current["query"]).map_err(|_| Refused(QuoteRefused))?;
            if !index
                .get(&scope)
                .is_some_and(|queries| queries.contains(&key))
            {
                state = CountAttemptState::Failed;
                break;
            }
            let mode = match execution.as_deref() {
                Some(execution_id) => CountDebitMode::WholeQuote { execution_id },
                None => CountDebitMode::Ordinary {
                    period: request.period,
                },
            };
            let binding = CountDebitBinding {
                quote,
                quote_id: owned.quote_id,
                owner_fingerprint: owned.owner_fingerprint(),
                expected_authority_fingerprint: &authority.fingerprint,
                scope_record_id: &scope,
                query: current["query"],
                query_key: &key,
            };
            let outcome = execute_bound_count_target(
                &binding,
                mode,
                stored["selection"],
                stored["membershipFingerprint"],
                ports,
                transport,
            )
            .await
            .map_err(Resolve)?;
            let source = match outcome {
                CountTargetOutcome::DebitRefused => {
                    state = CountAttemptState::Failed;
                    None
                }
                CountTargetOutcome::Reused(source) => Some(source),
                CountTargetOutcome::Finished {
                    state: result,
                    observed,
                    ..
                } => {
                    state = result;
                    observed
                }
            };
            if let Some(source) = source {
                acquired[position] = replace(current, "source", &source);
            }
            if state != CountAttemptState::Complete {
                break;
            }
        }
        Ok(render(stored, &acquired, state, period_decision.as_deref()))
    }
    .await;
    let allocation_end_acknowledged = match execution {
        Some(id) => Some(ports.end_count_allocation(&owned, &id, state).await),
        None => None,
    };
    Ok(CountAcquiredQuote {
        response: body?,
        allocation_end_acknowledged,
    })
}

fn fields(raw: &RawValue) -> Result<Fields<'_>, QuoteRefused> {
    from_str(raw.get()).map_err(|_| QuoteRefused)
}

fn target_index(raw: &RawValue) -> Result<HashMap<String, HashSet<String>>, QuoteRefused> {
    let stored: Vec<&RawValue> = from_str(raw.get()).map_err(|_| QuoteRefused)?;
    let mut index = HashMap::<_, HashSet<_>>::with_capacity(stored.len());
    for item in stored {
        let item = fields(item)?;
        let scope = string(item["scopeRecordId"]).ok_or(QuoteRefused)?;
        let key = count_fingerprint(item["query"]).map_err(|_| QuoteRefused)?;
        index.entry(scope).or_default().insert(key);
    }
    Ok(index)
}

fn replace<'a>(mut fields: Fields<'a>, key: &str, raw: &'a RawValue) -> Box<RawValue> {
    fields.insert(key.into(), raw);
    to_raw_value(&fields.into_iter().collect::<BTreeMap<_, _>>()).expect("verified raw map")
}

fn render(
    verified: Fields<'_>,
    targets: &[Box<RawValue>],
    state: CountAttemptState,
    decision: Option<&RawValue>,
) -> Box<RawValue> {
    let targets = to_raw_value(targets).expect("verified target array");
    let state = to_raw_value(match state {
        CountAttemptState::Complete => "complete",
        CountAttemptState::Failed => "failed",
        CountAttemptState::Uncertain => "uncertain",
    })
    .expect("fixed state");
    let mut response: BTreeMap<_, _> = verified.into_iter().collect();
    response.insert("targets".into(), &targets);
    response.insert("state".into(), &state);
    if let Some(decision) = decision {
        response.insert("periodDecision".into(), decision);
    }
    to_raw_value(&response).expect("verified raw response")
}
