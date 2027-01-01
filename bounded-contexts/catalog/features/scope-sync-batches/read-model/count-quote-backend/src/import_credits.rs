//! What Catalog may still ask Scrydex for in the billing period, from its own books alone:
//! the last complete usage read, however old it is, and what was committed since.
//! No provider is asked, so a request that Catalog has no record of shows with the next read.

use std::future::Future;

use crate::{
    AllocationRow, CountAccountSlot, CountPeriodCredits, CountPeriodCreditsKey,
    PreparationAllocationsQuery, ReadRetainedQuoteError, UsageTotals, UsageTotalsQuery,
    billing_period::PERIOD_CAP,
    preparation::{
        ALLOCATION_WINDOW_MS, AllocationScope, SAFE_INTEGER, USAGE_LAG_MS, held_by_allocations,
    },
    usage_authority::{UsageAuthorityReads, read_usage_authority},
};

/// The lock that every writer of commitments takes first, as the text that
/// COUNT_LEDGER_LOCK_SQL hashes.
pub fn count_ledger_lock(slot: &CountAccountSlot) -> String {
    format!("catalog-count:{}", slot.binding())
}

/// The reads of the usage ledger, with the credits of captures.
pub trait ImportCreditReads<E>: UsageAuthorityReads<E> {
    /// Execute USAGE_TOTALS_SQL.
    fn import_usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> impl Future<Output = Result<Option<UsageTotals>, E>>;

    /// Execute PREPARATION_ALLOCATIONS_SQL.
    fn import_allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> impl Future<Output = Result<Vec<AllocationRow>, E>>;

    /// Execute COUNT_LEDGER_PERIOD_CREDITS_SQL.
    fn import_period_credits(
        &mut self,
        key: CountPeriodCreditsKey<'_>,
    ) -> impl Future<Output = Result<Option<CountPeriodCredits>, E>>;
}

/// The quotes that were admitted whole and may still be under way.
pub fn recent_allocations(slot: &CountAccountSlot, now_ms: i64) -> PreparationAllocationsQuery<'_> {
    let recent = AllocationScope::Recent(now_ms.saturating_sub(ALLOCATION_WINDOW_MS));
    PreparationAllocationsQuery(slot.binding(), recent)
}

/// Whether one of them holds credits that it has not used, or cannot be read. The limit of a new
/// batch may not take those.
pub fn hold_credits(recent: &[AllocationRow], now_ms: i64) -> bool {
    held_by_allocations(recent, now_ms).is_none_or(|held| held > 0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImportCredits {
    /// What the period's limit leaves after what was used, the counts made since and the whole
    /// request limit of each Scope Sync Batch. Negative when more is committed than it allows.
    /// It holds no single import: the caller counts those of `since_ms` and later.
    pub left: i128,
    /// What ended before this instant, in Unix milliseconds, is in the usage that was read.
    pub since_ms: i64,
}

/// None when no complete read was retained, it contradicts itself, or a commitment cannot be read.
/// The caller holds the ledger's lock.
pub async fn read_import_credits<E, R: ImportCreditReads<E>>(
    reads: &mut R,
    slot: &CountAccountSlot,
    now_ms: i64,
) -> Result<Option<ImportCredits>, ReadRetainedQuoteError<E>> {
    use ReadRetainedQuoteError::{InvalidProjection, Store};
    let account = slot.binding();
    let usage = read_usage_authority(reads, account).await.map_err(Store)?;
    let Some(usage) = usage.map_err(|_| InvalidProjection)? else {
        return Ok(None);
    };
    let (Some(period), Some(checked), Some(allowance), Some(balance)) = (
        &usage.period,
        &usage.checked_at,
        usage.allowance,
        usage.balance(),
    ) else {
        return Ok(None);
    };
    let resets = usage.resets_at.as_ref().unwrap_or(&period.ends_at);
    // After the period the account starts anew, whether that was read yet or not.
    let (used, from, starts) = if resets.millis <= now_ms {
        (0, resets.millis, resets)
    } else if usage.overage > 0 {
        return Ok(None);
    } else {
        let used = allowance.checked_sub(balance).ok_or(InvalidProjection)?;
        (used, checked.millis, &period.starts_at)
    };
    // A request shows in the provider's usage a while after it was sent.
    let since_ms = from.checked_sub(USAGE_LAG_MS).ok_or(InvalidProjection)?;
    let totals = reads
        .import_usage_totals(UsageTotalsQuery(account, Some(since_ms)))
        .await
        .map_err(Store)?;
    let window = now_ms
        .checked_sub(ALLOCATION_WINDOW_MS)
        .ok_or(InvalidProjection)?;
    let recent = AllocationScope::Recent(window);
    let recent = reads
        .import_allocations(PreparationAllocationsQuery(account, recent))
        .await
        .map_err(Store)?;
    let captured = reads
        .import_period_credits(CountPeriodCreditsKey {
            run_id: "",
            unreflected_since: Some(since_ms),
            slot: account,
            period_start: Some(&starts.text),
        })
        .await
        .map_err(Store)?;
    let committed = (|| {
        let (totals, captured) = (totals?, captured?);
        let counted = [
            totals.debits,
            totals.reserved,
            captured.credits,
            captured.uncertain,
        ];
        let mut sum = i128::try_from(held_by_allocations(&recent, now_ms)?).ok()?;
        for credits in counted {
            sum += i128::from(Some(credits).filter(|credits| *credits <= SAFE_INTEGER)?);
        }
        Some(sum)
    })();
    Ok(committed.map(|committed| ImportCredits {
        left: i128::from(allowance.min(PERIOD_CAP)) - i128::from(used) - committed,
        since_ms,
    }))
}
