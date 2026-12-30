//! What is left of the period's credits for imports, from Catalog's own books.
use catalog_scope_sync_count_quote::*;
use serde_json::{Value, json, value::to_raw_value};

const NOW: i64 = 1_798_632_000_000; // 2026-12-30T12:00:00.000Z
const HOUR: i64 = 3_600_000;

struct Books {
    usage: Option<Value>,
    debits: u64,
    reserved: u64,
    captured: u64,
    uncertain: u64,
    allocations: Vec<Value>,
    asked: Vec<String>,
}

impl Books {
    fn new() -> Self {
        Self {
            usage: Some(usage(json!({}))),
            debits: 0,
            reserved: 0,
            captured: 0,
            uncertain: 0,
            allocations: vec![],
            asked: vec![],
        }
    }
}

/// 50,000 credits a month, of which 12,000 were used two days ago.
fn usage(given: Value) -> Value {
    let mut usage = json!({
        "period": { "startsAt": "2026-12-15T00:00:00.000Z", "endsAt": "2027-01-15T00:00:00.000Z" },
        "resetsAt": "2027-01-15T00:00:00.000Z",
        "allowance": 50_000, "remaining": 38_000, "consumed": 12_000, "overage": 0,
        "checkedAt": "2026-12-28T12:00:00.000Z", "failedAt": null,
    });
    for (name, value) in given.as_object().unwrap() {
        usage[name] = value.clone();
    }
    usage
}

impl UsageAuthorityReads<&'static str> for Books {
    async fn usage_authority_row(
        &mut self,
        _: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, &'static str> {
        Ok(self.usage.as_ref().map(|usage| UsageAuthorityRow {
            payload: to_raw_value(usage).unwrap(),
            folded_through: "7".into(),
        }))
    }

    async fn usage_history_after(
        &mut self,
        _: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, &'static str> {
        Ok(vec![])
    }
}

impl ImportCreditReads<&'static str> for Books {
    async fn import_usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> Result<Option<UsageTotals>, &'static str> {
        self.asked.push(format!("{:?}", query.bindings().1));
        Ok(Some(UsageTotals {
            debits: self.debits,
            reserved: self.reserved,
        }))
    }

    async fn import_allocations(
        &mut self,
        _: PreparationAllocationsQuery<'_>,
    ) -> Result<Vec<AllocationRow>, &'static str> {
        let row = |payload| AllocationRow {
            quote_id: Some("quote".into()),
            payload: to_raw_value(payload).unwrap(),
            converted: 4,
            recorded_at: "2026-12-30T11:50:00.000Z".into(),
            ended_at: None,
        };
        Ok(self.allocations.iter().map(row).collect())
    }

    async fn import_period_credits(
        &mut self,
        key: CountPeriodCreditsKey<'_>,
    ) -> Result<Option<CountPeriodCredits>, &'static str> {
        let (run, since, _, start) = key.bindings();
        self.asked.push(format!("{run:?} {since:?} {start:?}"));
        Ok(Some(CountPeriodCredits {
            credits: self.captured,
            uncertain: self.uncertain,
        }))
    }
}

async fn read(books: &mut Books) -> Option<ImportCredits> {
    let slot = CountAccountSlot::from_configuration("staging", "runtime");
    read_import_credits(books, &slot, NOW).await.unwrap()
}

/// Polls a future whose reads never wait.
fn now<T>(work: impl Future<Output = T>) -> T {
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    match std::pin::pin!(work).poll(&mut context) {
        std::task::Poll::Ready(value) => value,
        std::task::Poll::Pending => panic!("a read waited"),
    }
}

#[test]
fn an_old_usage_read_counts_with_everything_since() {
    let mut books = Books::new();
    let checked = NOW - 48 * HOUR;
    let credits = now(read(&mut books)).unwrap();
    assert_eq!(credits.left, 38_000);
    assert_eq!(credits.since_ms, checked - HOUR / 2);
    let since = Some(checked - HOUR / 2);
    let expected = [
        format!("{since:?}"),
        format!("\"\" {since:?} Some(\"2026-12-15T00:00:00.000Z\")"),
    ];
    assert_eq!(books.asked, expected);

    // A failed read since then takes nothing away from what is known.
    books.usage = Some(usage(json!({ "failedAt": "2026-12-30T11:00:00.000Z" })));
    assert_eq!(now(read(&mut books)).unwrap().left, 38_000);

    books.debits = 10;
    books.reserved = 30_000;
    books.captured = 3;
    books.uncertain = 2;
    books.allocations = vec![json!({
        "schemaVersion": "catalog-count-quote-allocation/v1", "admission": "whole-quote",
        "plannedCredits": 24, "quoteFingerprint": "a".repeat(64), "authorityFingerprint": "b",
        "expiresAt": "2026-12-30T12:10:00.000Z",
    })];
    assert_eq!(now(read(&mut books)).unwrap().left, 38_000 - 30_035);
    books.reserved = 40_000;
    assert_eq!(now(read(&mut books)).unwrap().left, 38_000 - 40_035);
}

#[test]
fn the_months_limit_holds_whatever_the_account_allows() {
    let mut books = Books::new();
    let large = json!({ "allowance": 500_000, "remaining": 455_000, "consumed": 45_000 });
    books.usage = Some(usage(large));
    assert_eq!(now(read(&mut books)).unwrap().left, 5_000);
    // The least that any read said is left counts.
    let small = json!({ "allowance": 20_000, "remaining": 1_000, "consumed": 12_000 });
    books.usage = Some(usage(small));
    assert_eq!(now(read(&mut books)).unwrap().left, 1_000);
}

#[test]
fn a_new_period_starts_with_its_reset() {
    let mut books = Books::new();
    books.reserved = 100;
    let over = json!({
        "period": { "startsAt": "2026-11-29T00:00:00.000Z", "endsAt": "2026-12-29T00:00:00.000Z" },
        "resetsAt": "2026-12-30T10:00:00.000Z", "overage": 5, "consumed": 50_005, "remaining": 0,
    });
    books.usage = Some(usage(over.clone()));
    let credits = now(read(&mut books)).unwrap();
    assert_eq!(credits.left, 49_900);
    assert_eq!(credits.since_ms, NOW - 2 * HOUR - HOUR / 2);
    // The latest end that was read counts.
    let mut later = usage(over);
    later["resetsAt"] = json!("2026-12-30T12:00:00.001Z");
    books.usage = Some(later);
    assert_eq!(now(read(&mut books)), None);
}

#[test]
fn what_is_not_known_leaves_nothing() {
    for unknown in [
        json!({ "period": null, "resetsAt": null }),
        json!({ "checkedAt": null }),
        json!({ "allowance": null }),
        json!({ "remaining": null }),
        json!({ "consumed": 60_000 }),
        json!({ "overage": 1 }),
    ] {
        let mut books = Books::new();
        books.usage = Some(usage(unknown.clone()));
        assert_eq!(now(read(&mut books)), None, "{unknown}");
    }
    let mut books = Books::new();
    books.usage = None;
    assert_eq!(now(read(&mut books)), None);
    let mut books = Books::new();
    books.allocations = vec![json!({ "plannedCredits": "many" })];
    assert_eq!(now(read(&mut books)), None);
}
