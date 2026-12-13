//! Local receipt evidence from the retained ledger. No provider fallback.

use std::future::Future;

use serde::Serialize;
use serde_json::{
    from_str, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    CountAccountSlot, QuoteId,
    capture_schema::receipt,
    fingerprint::Fields,
    preparation::{SAFE_INTEGER, bounded_integer},
    schema::{complete_evidence, instant_millis, one_of, string, utc_millis_iso},
};

pub const CAPTURE_USAGE_SNAPSHOT_SQL: &str = "SELECT payload FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND event_kind='usage' ORDER BY position DESC LIMIT 1";
pub const CAPTURE_USAGE_TOTALS_SQL: &str = "SELECT
    (SELECT count(*) FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND event_kind='debit' AND recorded_at > $2::timestamptz)::text AS debits,
    COALESCE((SELECT sum(GREATEST(0,(budget->'creditedProviderRequestLimits'->>'scrydex')::bigint)) FROM catalog_scope_sync_batches WHERE status IN ('queued','running') OR updated_at > $2::timestamptz),0)::text AS reserved";
pub const CAPTURE_ACQUISITION_EVIDENCE_SQL: &str = "SELECT d.event_id AS debit_id,d.recorded_at,d.count_kind,r.payload AS result
    FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result'
    WHERE d.account_slot=$1 AND d.quote_id=$2 AND d.event_kind='debit' ORDER BY d.position LIMIT 3";

pub struct CaptureUsageSnapshotQuery<'a>(&'a str);
pub struct CaptureUsageTotalsQuery<'a>(&'a str, Option<&'a str>);
pub struct CaptureAcquisitionEvidenceQuery<'a>(&'a str, QuoteId<'a>);

impl CaptureUsageSnapshotQuery<'_> {
    pub fn binding(&self) -> &str {
        self.0
    }
}
impl CaptureUsageTotalsQuery<'_> {
    pub fn bindings(&self) -> (&str, Option<&str>) {
        (self.0, self.1)
    }
}
impl CaptureAcquisitionEvidenceQuery<'_> {
    pub fn bindings(&self) -> [&str; 2] {
        [self.0, self.1.0]
    }
}

pub struct CaptureUsageTotals {
    pub debits: String,
    pub reserved: String,
}

pub struct CaptureAcquisitionRow {
    pub debit_id: String,
    /// The PostgreSQL client's Date representation; None is not a usable date.
    pub recorded_at_ms: Option<i64>,
    pub count_kind: String,
    pub result: Option<Box<RawValue>>,
}

/// Supplies the three fixed SELECTs only; it cannot spend or observe a provider.
pub trait CaptureEvidenceReads {
    type Error;
    fn usage_snapshot(
        &mut self,
        query: CaptureUsageSnapshotQuery<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::Error>> + Send;
    fn usage_totals(
        &mut self,
        query: CaptureUsageTotalsQuery<'_>,
    ) -> impl Future<Output = Result<Option<CaptureUsageTotals>, Self::Error>> + Send;
    fn acquisitions(
        &mut self,
        query: CaptureAcquisitionEvidenceQuery<'_>,
    ) -> impl Future<Output = Result<Vec<CaptureAcquisitionRow>, Self::Error>> + Send;
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureEvidenceError<E> {
    Refused,
    Storage(E),
    InvalidDate,
}

#[derive(Debug, Serialize)]
pub struct CountCaptureEvidence {
    pub complete: bool,
    pub acquisitions: Vec<Box<RawValue>>,
    pub usage: Option<Box<RawValue>>,
}

struct UsageSnapshot {
    remaining: Option<u64>,
    total: Option<u64>,
    observed_at: String,
    observed_ms: i64,
}

impl UsageSnapshot {
    fn parse(raw: &RawValue) -> Option<Self> {
        let fields: Fields<'_> = from_str(raw.get()).ok()?;
        if !one_of(fields.get("attemptState")?, &["checked"]) {
            return None;
        }
        let credit = |name| {
            let raw = *fields.get(name)?;
            if raw.get() == "null" {
                Some(None)
            } else {
                bounded_integer(raw, 0, SAFE_INTEGER).map(Some)
            }
        };
        let observed_at = string(fields.get("observedAt")?)?;
        Some(Self {
            remaining: credit("remainingCredits")?,
            total: credit("totalCredits")?,
            observed_ms: instant_millis(&observed_at)?,
            observed_at,
        })
    }

    fn evidence(self, totals: CaptureUsageTotals) -> Option<Box<RawValue>> {
        let value = to_raw_value(&json!({
            "remainingCredits": self.remaining, "totalCredits": self.total,
            "observedAt": self.observed_at,
            "creditState": match self.remaining { None => "unknown", Some(0) => "exhausted", _ => "available" },
            "usedCredits": null, "providerUpdatedAt": null, "lagCategory": "documented-window",
            "bootstrap": "skipped", "ageMs": 0, "additionalUsageCredits": 0, "persisted": true,
            "unreflectedCredits": totals.debits.parse::<u64>().ok()?,
            "reservedCredits": totals.reserved.parse::<u64>().ok()?,
        })).ok()?;
        receipt::usage(&value).then_some(value)
    }
}

/// The completion caller supplies the quote ID from its already owned sealed
/// run, not from an HTTP parameter. This read does not grant run ownership.
pub async fn read_count_capture_evidence<R: CaptureEvidenceReads>(
    db: &mut R,
    slot: &CountAccountSlot,
    quote: QuoteId<'_>,
) -> Result<CountCaptureEvidence, CaptureEvidenceError<R::Error>> {
    use CaptureEvidenceError::{InvalidDate, Refused, Storage};
    if !slot.permits_preparation {
        return Err(Refused);
    }
    let account = slot.binding();
    let raw = db
        .usage_snapshot(CaptureUsageSnapshotQuery(account))
        .await
        .map_err(Storage)?;
    let snapshot = raw.as_deref().and_then(UsageSnapshot::parse);
    let since = match &snapshot {
        Some(row) => Some(utc_millis_iso(row.observed_ms - 1_800_000).ok_or(InvalidDate)?),
        None => None,
    };
    let totals = db
        .usage_totals(CaptureUsageTotalsQuery(account, since.as_deref()))
        .await
        .map_err(Storage)?;
    let rows = db
        .acquisitions(CaptureAcquisitionEvidenceQuery(account, quote))
        .await
        .map_err(Storage)?;
    let mut complete = rows.len() <= 2;
    let mut acquisitions = Vec::with_capacity(rows.len().min(2));
    for row in rows.into_iter().take(2) {
        let Some((evidence, fields)) = row.result.as_deref().and_then(complete_evidence) else {
            complete = false;
            continue;
        };
        if string(fields["sourceId"]).as_deref() != Some(row.debit_id.as_str()) {
            complete = false;
            continue;
        }
        let time = row.recorded_at_ms.ok_or(InvalidDate)?;
        if time.unsigned_abs() > 8_640_000_000_000_000 {
            return Err(InvalidDate);
        }
        let Some(debited_at) = utc_millis_iso(time) else {
            // Date.toISOString can produce extended years, which the receipt does not admit.
            complete = false;
            continue;
        };
        let candidate = to_raw_value(&json!({
            "evidence": evidence, "debitId": row.debit_id, "quoteId": quote.0,
            "kind": row.count_kind, "debitedAt": debited_at, "credits": 1,
            "outcome": "complete", "reused": false, "priorReceiptHash": null, "method": "GET",
        }))
        .expect("JSON evidence consists of validated raw JSON and scalars");
        if receipt::acquisition(&candidate) {
            acquisitions.push(candidate);
        } else {
            complete = false;
        }
    }
    let usage = snapshot
        .zip(totals)
        .and_then(|(snapshot, totals)| snapshot.evidence(totals));
    Ok(CountCaptureEvidence {
        complete,
        acquisitions,
        usage,
    })
}
