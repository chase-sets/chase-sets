use std::{
    cell::RefCell,
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_control_plane_readiness::{
    readiness::{BillingPeriodObservation, ProviderUsageObservation},
    scrydex_usage_cache::{
        CheckedUsage, CompletedUsage, CreditState, ReadMode, ReadPlan, RefreshPurpose,
        ScrydexUsageCache,
    },
    scrydex_usage_ledger::{ScrydexUsageLedgerError, retain_scrydex_usage_observation},
};
use catalog_scope_sync_count_quote::*;
use serde_json::{Value, json, value::RawValue};

const AT: &str = "2026-10-09T12:00:00.000Z";
const LATER: &str = "2026-10-09T12:20:00.000Z";
const EVENT: &str = "00000000-0000-4000-8000-000000000004";
const STAMP_MS: i64 = 1_791_892_800_000;
const STAMP: &str = "2026-10-13T12:00:00.000Z";

fn run<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("synchronous fixture waited"),
    }
}

fn staging() -> CountAccountSlot {
    CountAccountSlot::from_configuration("staging", "fixture")
}

#[derive(Default)]
struct Trace {
    opened: u32,
    calls: Vec<&'static str>,
    payload: Option<Value>,
    /// The rewritten summary: its payload and folded position.
    authority: Option<(Value, String)>,
}

struct Tx<'a> {
    slot: &'a CountAccountSlot,
    trace: &'a RefCell<Trace>,
    /// The stored summary, folded through history position 1, which holds the same row.
    current: Option<Box<RawValue>>,
    fail: Option<&'static str>,
}

impl Tx<'_> {
    fn call(&self, name: &'static str) {
        self.trace.borrow_mut().calls.push(name);
    }
}

impl CountLedgerWriteTransaction<&'static str> for Tx<'_> {
    async fn lock_headroom(&mut self, statement: CountLedgerLock) -> Result<(), &'static str> {
        self.call("lock");
        assert_eq!(
            statement.binding(),
            format!("catalog-count:{}", self.slot.binding())
        );
        Ok(())
    }
    async fn read_quote_payload(
        &mut self,
        _: CountLedgerQuoteKey<'_>,
    ) -> Result<Option<Box<RawValue>>, &'static str> {
        unreachable!("usage retention reads no quote")
    }
    async fn has_approval(&mut self, _: CountLedgerQuoteKey<'_>) -> Result<bool, &'static str> {
        unreachable!("usage retention reads no approval")
    }
    async fn has_result_debit(&mut self, _: CountResultDebitKey<'_>) -> Result<bool, &'static str> {
        unreachable!("usage retention reads no debit")
    }
    async fn read_allocations(
        &mut self,
        _: CountLedgerQuoteKey<'_>,
    ) -> Result<Vec<CountLedgerAllocationRow>, &'static str> {
        unreachable!("usage retention reads no allocation")
    }
    async fn append_count_event(
        &mut self,
        event: CountLedgerAppend<'_>,
    ) -> Result<(), &'static str> {
        self.call("insert");
        let row = event.bindings();
        assert_eq!(row[1], Some(self.slot.binding()));
        assert_eq!(row[2], Some("usage"));
        assert!(row[3..8].iter().all(Option::is_none), "{row:?}");
        let payload = serde_json::from_str(row[8].unwrap()).unwrap();
        assert!(self.trace.borrow_mut().payload.replace(payload).is_none());
        if self.fail == Some("insert") {
            Err("insert")
        } else {
            Ok(())
        }
    }
    fn now_unix_ms(&self) -> i64 {
        STAMP_MS
    }
    fn new_event_stamp(&mut self) -> Result<CountLedgerEventStamp, &'static str> {
        self.call("stamp");
        Ok(CountLedgerEventStamp {
            event_id: EVENT.into(),
            now_unix_ms: STAMP_MS,
        })
    }
    async fn commit(self) -> Result<(), &'static str> {
        self.call("commit");
        if self.fail == Some("commit") {
            Err("commit")
        } else {
            Ok(())
        }
    }
    async fn rollback(self) -> Result<(), &'static str> {
        self.call("rollback");
        Ok(())
    }
}

impl UsageAuthorityReads<&'static str> for Tx<'_> {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, &'static str> {
        self.call("usage");
        assert_eq!(query.bindings(), [self.slot.binding()]);
        Ok(self.current.take().map(|payload| UsageAuthorityRow {
            payload,
            folded_through: "1".into(),
        }))
    }
    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, &'static str> {
        self.call("usage-history");
        let [slot, through] = query.bindings();
        assert_eq!(slot, self.slot.binding());
        // Only this transaction's append follows the summary's position.
        let position = if through == "1" { "2" } else { "1" };
        let payload = self.trace.borrow().payload.clone().unwrap();
        Ok(vec![UsageHistoryRow {
            history_position: position.into(),
            payload: serde_json::value::to_raw_value(&payload).unwrap(),
            recorded_at: STAMP.into(),
        }])
    }
}

impl CountLedgerAdmissionTransaction<&'static str> for Tx<'_> {
    async fn count_executions(&mut self, _: CountLedgerQuoteKey<'_>) -> Result<u64, &'static str> {
        unreachable!()
    }
    async fn count_ordinary_debits(
        &mut self,
        _: CountLedgerQuoteKey<'_>,
    ) -> Result<u64, &'static str> {
        unreachable!()
    }
    async fn has_sealed_approval(
        &mut self,
        _: CountSealedApproval<'_>,
    ) -> Result<bool, &'static str> {
        unreachable!()
    }
    async fn read_claim_spend(
        &mut self,
        _: CountClaimSpendKey<'_>,
    ) -> Result<Option<CountClaimSpend>, &'static str> {
        unreachable!()
    }
    async fn read_claim_latest(
        &mut self,
        _: CountClaimLatestKey<'_>,
    ) -> Result<Option<CountClaimLatestDebit>, &'static str> {
        unreachable!()
    }
    async fn write_usage_authority(
        &mut self,
        write: UsageAuthorityWrite<'_>,
    ) -> Result<(), &'static str> {
        self.call("usage-write");
        let [slot, payload, through, updated] = write.bindings();
        assert_eq!((slot, updated), (self.slot.binding(), STAMP));
        let row = (serde_json::from_str(payload).unwrap(), through.to_owned());
        assert!(self.trace.borrow_mut().authority.replace(row).is_none());
        Ok(())
    }
    async fn read_usage_totals(
        &mut self,
        _: UsageTotalsQuery<'_>,
    ) -> Result<Option<UsageTotals>, &'static str> {
        unreachable!()
    }
    async fn read_recent_allocations(
        &mut self,
        _: PreparationAllocationsQuery<'_>,
    ) -> Result<Vec<AllocationRow>, &'static str> {
        unreachable!()
    }
    async fn read_period_credits(
        &mut self,
        _: CountPeriodCreditsKey<'_>,
    ) -> Result<Option<CountPeriodCredits>, &'static str> {
        unreachable!()
    }
}

/// Retain through the binding with a fake session that records whether it was opened.
fn retain(
    slot: &CountAccountSlot,
    snapshot: &ProviderUsageObservation,
    current: Option<&Value>,
    fail: Option<&'static str>,
) -> (Result<(), ScrydexUsageLedgerError<&'static str>>, Trace) {
    let trace = RefCell::new(Trace::default());
    let recorder = &trace;
    let result = run(retain_scrydex_usage_observation(
        slot,
        snapshot,
        move || async move {
            recorder.borrow_mut().opened += 1;
            if fail == Some("open") {
                return Err("open");
            }
            Ok(Tx {
                slot,
                trace: recorder,
                current: current.map(|value| serde_json::value::to_raw_value(value).unwrap()),
                fail,
            })
        },
    ));
    (result, trace.into_inner())
}

fn supervised(results: Vec<(&str, CompletedUsage)>) -> ProviderUsageObservation {
    let mut cache = ScrydexUsageCache::default();
    let mut last = None;
    for (now, result) in results {
        let ReadPlan::Start(refresh) =
            cache.read(now, ReadMode::Ordinary(RefreshPurpose::Bootstrap))
        else {
            panic!("expected an owner refresh");
        };
        last = cache.finish(&refresh, result);
    }
    last.expect("completed refresh")
}

fn checked() -> CompletedUsage {
    CompletedUsage::Checked(CheckedUsage {
        observed_at: AT.into(),
        credit_state: CreditState::Low,
        total_credits: Some(500),
        remaining_credits: Some(20),
        used_credits: Some(480),
        billing_period: Some(BillingPeriodObservation {
            starts_at: "2026-10-01T00:00:00.000Z".into(),
            ends_at: "2026-11-01T00:00:00.000Z".into(),
            overage_credits_consumed: 3.,
        }),
        diagnostic: "never retained".into(),
    })
}

fn unavailable() -> CompletedUsage {
    CompletedUsage::Unavailable {
        code: Some("fixture-failure".into()),
        degraded_diagnostic: Some("never retained".into()),
        credit_diagnostic: None,
    }
}

fn checked_row() -> Value {
    json!({
        "remainingCredits": 20, "totalCredits": 500, "usedCredits": 480, "observedAt": AT,
        "attemptState": "checked",
        "billingPeriod": {
            "startsAt": "2026-10-01T00:00:00.000Z",
            "endsAt": "2026-11-01T00:00:00.000Z",
            "overageCreditsConsumed": 3
        },
        "attemptedAt": AT
    })
}

/// The authority folded from checked_row alone.
fn checked_authority() -> Value {
    json!({
        "period": {"startsAt": "2026-10-01T00:00:00.000Z", "endsAt": "2026-11-01T00:00:00.000Z"},
        "resetsAt": "2026-11-01T00:00:00.000Z",
        "allowance": 500, "remaining": 20, "consumed": 480, "overage": 3,
        "checkedAt": AT, "failedAt": null
    })
}

fn failed_authority(at: &str) -> Value {
    json!({
        "period": null, "resetsAt": null, "allowance": null, "remaining": null,
        "consumed": null, "overage": 0, "checkedAt": null, "failedAt": at
    })
}

const WRITES: [&str; 7] = [
    "lock",
    "stamp",
    "insert",
    "usage",
    "usage-history",
    "usage-write",
    "commit",
];

#[test]
fn supervised_snapshots_append_the_ledger_fields_and_fold_the_summary_under_the_slot_lock() {
    let slot = staging();
    let mut retained_after_failure = checked_row();
    retained_after_failure["attemptState"] = json!("unavailable");
    retained_after_failure["attemptedAt"] = json!(LATER);
    for (snapshot, expected, authority) in [
        (
            supervised(vec![(AT, checked())]),
            checked_row(),
            checked_authority(),
        ),
        (
            supervised(vec![(AT, checked()), (LATER, unavailable())]),
            retained_after_failure,
            failed_authority(LATER),
        ),
        (
            // No read was sent, so the writer dates the attempt when it retains it.
            ScrydexUsageCache::not_configured(),
            json!({
                "remainingCredits": null, "totalCredits": null, "usedCredits": null,
                "observedAt": null, "attemptState": "not-configured", "billingPeriod": null,
                "attemptedAt": STAMP
            }),
            failed_authority(STAMP),
        ),
    ] {
        let (result, trace) = retain(&slot, &snapshot, None, None);
        assert_eq!(result, Ok(()));
        assert_eq!(trace.opened, 1);
        assert_eq!(trace.calls, WRITES);
        assert_eq!(trace.payload, Some(expected));
        // A missing summary is rebuilt from the whole history.
        assert_eq!(trace.authority, Some((authority, "1".into())));
    }
}

#[test]
fn a_repeated_snapshot_is_appended_again_and_folded_into_the_stored_summary() {
    let slot = staging();
    let snapshot = supervised(vec![(AT, checked())]);
    let (result, trace) = retain(&slot, &snapshot, Some(&checked_authority()), None);
    assert_eq!(result, Ok(()));
    assert_eq!(trace.calls, WRITES);
    assert_eq!(trace.payload, Some(checked_row()));
    assert_eq!(trace.authority, Some((checked_authority(), "2".into())));
}

#[test]
fn storage_failures_roll_back_or_stay_ambiguous_without_a_second_session() {
    let slot = staging();
    let snapshot = supervised(vec![(AT, checked())]);
    let (result, trace) = retain(&slot, &snapshot, None, Some("insert"));
    assert_eq!(
        result,
        Err(ScrydexUsageLedgerError::Ledger(
            CountLedgerWriteError::Operation(CountLedgerOperationError::Storage("insert"))
        ))
    );
    assert_eq!(trace.opened, 1);
    assert_eq!(trace.calls, ["lock", "stamp", "insert", "rollback"]);
    assert_eq!(trace.authority, None);

    let (result, trace) = retain(&slot, &snapshot, None, Some("commit"));
    assert_eq!(
        result,
        Err(ScrydexUsageLedgerError::Ledger(
            CountLedgerWriteError::Commit("commit")
        ))
    );
    assert_eq!(trace.opened, 1);
    assert_eq!(trace.calls, WRITES);

    let (result, trace) = retain(&slot, &snapshot, None, Some("open"));
    assert_eq!(result, Err(ScrydexUsageLedgerError::Open("open")));
    assert_eq!(trace.opened, 1);
    assert!(trace.calls.is_empty());
}

#[test]
fn production_slots_and_impossible_snapshots_refuse_before_opening_a_session() {
    // The native staging fence, deliberately not incumbent parity: the
    // incumbent retains usage in production. Change only with that authority.
    let production = CountAccountSlot::from_configuration("production", "fixture");
    let snapshot = supervised(vec![(AT, checked())]);
    let (result, trace) = retain(&production, &snapshot, None, None);
    assert_eq!(result, Err(ScrydexUsageLedgerError::Refused));
    assert_eq!(trace.opened, 0);

    let slot = staging();
    let edits: [fn(&mut ProviderUsageObservation); 11] = [
        |s| s.provider_key = "tcgplayer".into(),
        |s| s.credit_unit = "calls".into(),
        |s| s.attempt_state = "pending".into(),
        |s| s.total_credits = Some(1.5),
        |s| s.remaining_credits = Some(-1.),
        |s| s.remaining_credits = Some(f64::NAN),
        |s| s.total_credits = Some(9_007_199_254_740_992.),
        |s| s.used_credits = Some(0.5),
        |s| s.used_credits = Some(-1.),
        |s| {
            if let Some(Some(period)) = s.billing_period.as_mut() {
                period.overage_credits_consumed = 0.5;
            }
        },
        |s| {
            if let Some(Some(period)) = s.billing_period.as_mut() {
                period.overage_credits_consumed = f64::INFINITY;
            }
        },
    ];
    for edit in edits {
        let mut snapshot = supervised(vec![(AT, checked())]);
        edit(&mut snapshot);
        let (result, trace) = retain(&slot, &snapshot, None, None);
        assert_eq!(result, Err(ScrydexUsageLedgerError::Refused));
        assert_eq!(trace.opened, 0);
    }
}

#[test]
fn an_invalid_observation_time_keeps_the_writers_unavailable_fallback() {
    let slot = staging();
    let mut snapshot = supervised(vec![(AT, checked())]);
    snapshot.observed_at = Some("not-a-timestamp".into());
    let (result, trace) = retain(&slot, &snapshot, None, None);
    assert_eq!(result, Ok(()));
    assert_eq!(
        trace.payload,
        Some(json!({
            "remainingCredits": null, "totalCredits": null,
            "observedAt": null, "attemptState": "unavailable", "attemptedAt": AT
        }))
    );
    assert_eq!(trace.authority, Some((failed_authority(AT), "1".into())));
}

#[test]
fn an_invalid_attempt_time_is_dated_when_it_is_retained() {
    let slot = staging();
    let mut snapshot = supervised(vec![(AT, checked())]);
    snapshot.attempted_at = Some("not-a-timestamp".into());
    let (result, trace) = retain(&slot, &snapshot, None, None);
    assert_eq!(result, Ok(()));
    let mut expected = checked_row();
    expected["attemptedAt"] = json!(STAMP);
    assert_eq!(trace.payload, Some(expected));
}
