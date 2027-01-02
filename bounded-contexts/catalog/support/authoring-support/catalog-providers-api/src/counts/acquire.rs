//! The sets of a quote, counted at Scrydex: `acquireCounts` of `scope-sync-batches/api/count-runtime.ts`.
//! Each request costs a credit whether or not its answer arrives. So every one of them is claimed and committed
//! before it is sent, it is sent once, and what came of it is kept after it.

use super::{Desk, invalid, owner, refused};
use crate::{
    daily::Connection,
    ledger::{self, Books},
    routes::Asking,
};
use catalog_scope_sync_count_quote::{
    CountAcquireError, CountAcquisitionMode, CountAcquisitionPorts, CountAcquisitionRequest,
    CountAttemptFailure, CountAttemptPorts, CountAttemptState, CountDebitBinding, CountDebitClaim,
    CountDebitMode, CountLedgerOperationError, CountLedgerWriteError, CountOwnedQuote,
    CountPageResponse, CountPeriodDecision, CountPeriodGate, CountQuoteContext,
    CountSelectionReads, CountSelectionResolution, CountWholeReservation, ObservedCountAuthority,
    QuoteId, QuoteOwner, ScrydexCountRequest, acquire_count_quote, check_count_ordinary_period,
    period_run, write_count_allocation_end, write_count_approval, write_count_claim,
    write_count_reservation, write_count_result,
};
use chase_sets_api_mounts::{Answer, Caller, Failed, rows};
use chase_sets_catalog_api::requests::Stop;
use chase_sets_catalog_scope_sync_batch_runner::postgres::counts;
use chase_sets_event_store::room;
use chase_sets_projection_runner::postgres::Error;
use http::StatusCode;
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};
use tokio::sync::Mutex;

const ASKED: [&str; 4] = ["quoteId", "fingerprint", "admission", "periodReserve"];
/// The one way to ask for all of a quote or nothing.
const WHOLE: &str = "whole-quote";

/// `CountPeriodCapRefused`
fn capped(decision: Option<&CountPeriodDecision>) -> Stop {
    let told = json!({ "error": {
        "code": "usage-period-cap",
        "message": "Count acquisition would exceed the Scrydex billing-period cap, or its period authority is unknown.",
        "decision": decision,
    } });
    Stop::Told(Answer::new(StatusCode::CONFLICT, told))
}

/// Which quote is to be paid for, and how.
#[derive(Debug, PartialEq)]
pub struct Asked<'a> {
    pub quote_id: &'a str,
    pub fingerprint: &'a str,
    pub is_whole: bool,
    /// What the account owes beside the counts, as who asks knows it.
    pub reserve: Option<&'a Value>,
}

pub fn asked(sent: &Value) -> Result<Asked<'_>, Stop> {
    let members = sent.as_object().ok_or_else(invalid)?;
    if !members.keys().all(|name| ASKED.contains(&name.as_str())) {
        return Err(invalid());
    }
    let quote_id = sent["quoteId"].as_str();
    let fingerprint = sent["fingerprint"].as_str().filter(|text| {
        let is_hex = |byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
        text.len() == 64 && text.bytes().all(is_hex)
    });
    let is_whole = match members.get("admission") {
        None => false,
        Some(admission) if admission == WHOLE => true,
        Some(_) => return Err(invalid()),
    };
    Ok(Asked {
        quote_id: quote_id
            .filter(|id| QuoteId::parse(id).is_some())
            .ok_or_else(invalid)?,
        fingerprint: fingerprint.ok_or_else(invalid)?,
        is_whole,
        reserve: members.get("periodReserve"),
    })
}

pub async fn acquired(asking: &Asking, caller: &Caller, sent: &Value) -> Result<Answer, Stop> {
    let asked = asked(sent)?;
    room::changes_only_databases();
    let slot = ledger::slot(&asking.environment);
    let gate = if slot.permits_preparation() {
        // Without a reserve nobody knows what is left of the billing period, and nothing is read or sent.
        let reserve = asked.reserve.ok_or_else(|| capped(None))?;
        let reserve = to_raw_value(reserve).map_err(|_| rows::unread())?;
        let run = period_run(&reserve).ok_or_else(|| capped(None))?;
        Some((run, reserve))
    } else if asked.is_whole || asked.reserve.is_some() {
        // Only staging prepares whole quotes, and only there a billing period has a cap.
        return Err(refused());
    } else {
        None
    };
    let period = gate
        .as_ref()
        .map(|(run_id, reserve)| CountPeriodGate { run_id, reserve });
    let owner = owner(caller);
    let mode = if asked.is_whole {
        CountAcquisitionMode::WholeQuote
    } else {
        CountAcquisitionMode::Ordinary
    };
    let request = CountAcquisitionRequest {
        owner: &owner,
        quote_id: asked.quote_id,
        request_fingerprint: asked.fingerprint,
        mode,
        period: period.as_ref(),
    };
    let mut till = Till {
        desk: Desk {
            asking,
            slot,
            quote_id: None,
        },
        owner: &owner,
        has_stored: false,
    };
    match acquire_count_quote(request, &mut till).await {
        Ok(acquired) => Ok(Answer::written(acquired.response.get().to_owned())),
        Err(CountAcquireError::Refused(_)) => Err(refused()),
        Err(CountAcquireError::Ledger(stop) | CountAcquireError::Resolve(stop)) => Err(stop),
    }
}

/// One quote that is paid for.
struct Till<'a> {
    desk: Desk<'a>,
    owner: &'a QuoteOwner,
    /// Whether anything may be kept of it, after which no other process can answer the request.
    has_stored: bool,
}

impl Till<'_> {
    async fn books(&self) -> Result<Books, Stop> {
        Ok(Books::open(&self.desk.asking.catalog).await?)
    }
}

/// What kept something from being stored. Where the answer to a commit was lost, it may be stored.
fn unkept(error: CountLedgerWriteError<Failed>) -> Stop {
    let operation = match error {
        CountLedgerWriteError::Commit(error) => return error.into(),
        CountLedgerWriteError::Operation(operation)
        | CountLedgerWriteError::Rollback { operation, .. } => operation,
    };
    match operation {
        CountLedgerOperationError::Refused => refused(),
        CountLedgerOperationError::PeriodCap(decision) => capped(Some(&decision)),
        CountLedgerOperationError::Storage(error) => error.into(),
    }
}

impl CountSelectionReads for Till<'_> {
    type ResolveError = Stop;

    async fn resolve_count_selection(
        &mut self,
        selection: &RawValue,
    ) -> Result<CountSelectionResolution, Stop> {
        let resolved = self.desk.resolve_count_selection(selection).await;
        resolved.map_err(|stop| match stop {
            // Only a quote says why a set cannot be counted.
            Stop::Told(answer) if answer.status == StatusCode::CONFLICT => refused(),
            Stop::Told(answer) if answer.is_relayed() && self.has_stored => {
                Failed("the sets of a quote could not be read again".into()).into()
            }
            stop => stop,
        })
    }

    fn now_unix_ms(&self) -> i64 {
        self.desk.now_unix_ms()
    }
}

impl CountQuoteContext for Till<'_> {
    type LedgerError = Stop;

    async fn read_count_authority(&mut self) -> Result<ObservedCountAuthority, Stop> {
        self.desk.read_count_authority().await
    }

    fn count_acquisition_enabled(&self) -> bool {
        self.desk.count_acquisition_enabled()
    }
}

impl<'a> CountAttemptPorts for Till<'a> {
    type Period = CountPeriodGate<'a>;

    async fn claim_debit(
        &mut self,
        binding: &CountDebitBinding<'_>,
        mode: CountDebitMode<'_, CountPeriodGate<'a>>,
    ) -> CountDebitClaim {
        // Nothing is sent without a claim that is known to be kept.
        let Ok(books) = self.books().await else {
            return CountDebitClaim::Refused;
        };
        let claim = write_count_claim(books, &self.desk.slot, self.owner, binding, mode).await;
        claim.unwrap_or(CountDebitClaim::Refused)
    }

    async fn send_once(
        &mut self,
        binding: &CountDebitBinding<'_>,
        _debit_id: &str,
        request: &ScrydexCountRequest,
    ) -> Result<CountPageResponse, CountAttemptFailure> {
        let query: Value = serde_json::from_str(binding.query.get())
            .map_err(|_| CountAttemptFailure::Definitive)?;
        let domain = query["productDomain"].as_str().unwrap_or_default();
        let scrydex = self.desk.asking.account.scrydex();
        let scrydex = scrydex.ok_or(CountAttemptFailure::Definitive)?;
        room::sends();
        scrydex.page(domain, request).await
    }

    async fn record_result(
        &mut self,
        binding: &CountDebitBinding<'_>,
        debit_id: &str,
        result: &RawValue,
    ) -> bool {
        let Ok(books) = self.books().await else {
            return false;
        };
        let kept = write_count_result(books, &self.desk.slot, binding, debit_id, result).await;
        kept.is_ok()
    }
}

impl<'a> CountAcquisitionPorts for Till<'a> {
    async fn load_owned_quote(
        &mut self,
        quote_id: &str,
        _owner_fingerprint: &str,
    ) -> Result<Option<Box<RawValue>>, Stop> {
        let db = self.desk.asking.catalog.session().await?;
        let db = Connection(Mutex::new(db));
        let quote = counts::stored_quote(&db, [self.desk.slot.binding(), quote_id]).await;
        quote.map_err(|_: Error| Failed("a quote could not be read".into()).into())
    }

    async fn admit_ordinary_period(
        &mut self,
        quote: &CountOwnedQuote<'_>,
        period: &CountPeriodGate<'a>,
    ) -> Result<Box<RawValue>, Stop> {
        let books = self.books().await?;
        let decision = check_count_ordinary_period(books, &self.desk.slot, quote, period).await;
        decision.map_err(unkept)
    }

    async fn reserve_whole_quote(
        &mut self,
        quote: &CountOwnedQuote<'_>,
        authority: &ObservedCountAuthority,
        period: Option<&CountPeriodGate<'a>>,
    ) -> Result<CountWholeReservation, Stop> {
        let books = self.books().await?;
        self.has_stored = true;
        let slot = &self.desk.slot;
        let reserved = write_count_reservation(books, slot, quote, authority, period).await;
        reserved.map_err(unkept)
    }

    async fn approve_count_quote(&mut self, quote: &CountOwnedQuote<'_>) -> Result<(), Stop> {
        let books = self.books().await?;
        self.has_stored = true;
        let approved = write_count_approval(books, &self.desk.slot, quote).await;
        approved.map_err(unkept)
    }

    async fn end_count_allocation(
        &mut self,
        quote: &CountOwnedQuote<'_>,
        execution_id: &str,
        state: CountAttemptState,
    ) -> bool {
        let Ok(books) = self.books().await else {
            return false;
        };
        let (slot, owner) = (&self.desk.slot, self.owner);
        let ended =
            write_count_allocation_end(books, slot, quote.quote_id, owner, execution_id, state);
        ended.await.is_ok()
    }
}

#[cfg(test)]
mod tests;
