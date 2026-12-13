use serde_json::{Value, from_str, json, value::RawValue};

use super::CountAccountSlot;
use crate::{
    fingerprint::Fields,
    schema::{instant_millis, shape, string},
};

const MAX_HISTORY: usize = 100;
const DEFAULT_HISTORY: usize = 50;

pub struct CountSpendHistoryQuery<'a> {
    slot: &'a CountAccountSlot,
    before: Option<&'a str>,
    limit: usize,
}

impl<'a> CountSpendHistoryQuery<'a> {
    pub fn sql(&self) -> &'static str {
        "SELECT d.event_id,d.quote_id,d.count_kind,d.payload,d.recorded_at,r.payload AS result\n      FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result'\n      WHERE d.account_slot=$1 AND d.event_kind='debit' AND ($2::timestamptz IS NULL OR d.recorded_at < $2::timestamptz)\n      ORDER BY d.position DESC LIMIT $3"
    }

    pub fn bindings(&self) -> (&'a str, Option<&'a str>, usize) {
        (&self.slot.fingerprint, self.before, self.limit)
    }
}

pub struct CountSpendHistoryRow {
    pub event_id: String,
    pub quote_id: Option<String>,
    pub count_kind: Option<String>,
    /// The adapter converts the timestamptz as the incumbent driver and
    /// Date.toISOString do, before giving the row to this projection.
    pub recorded_at_iso: String,
    /// Keep raw JSONB so unprojected overflow numbers do not poison the read.
    pub result: Option<Box<RawValue>>,
}

/// A Catalog-owned SELECT capability, not authorization to read every slot.
/// The caller must still authorize the history read and supply the configured
/// slot and the already validated optional cursor, not client-selected account data.
pub trait CountSpendHistoryReads {
    type Error;

    fn spend_history(
        &self,
        query: CountSpendHistoryQuery<'_>,
    ) -> impl Future<Output = Result<Vec<CountSpendHistoryRow>, Self::Error>>;
}

pub async fn read_count_spend_history<R: CountSpendHistoryReads>(
    reads: &R,
    slot: &CountAccountSlot,
    limit: Option<usize>,
    before: Option<&str>,
    now_iso: impl FnOnce() -> String,
) -> Result<Vec<Value>, R::Error> {
    let rows = reads
        .spend_history(CountSpendHistoryQuery {
            slot,
            before,
            limit: limit.unwrap_or(DEFAULT_HISTORY).clamp(1, MAX_HISTORY),
        })
        .await?;
    let Some(now_ms) = instant_millis(&now_iso()) else {
        return Ok(Vec::new());
    };
    Ok(rows
        .into_iter()
        .take(MAX_HISTORY)
        .filter_map(|row| project_spend(row, now_ms))
        .collect())
}

/// Revalidate the bounded display history at the overview's response clock.
/// This never selects an account slot or acquires spend evidence.
pub fn project_count_spend(value: Option<&RawValue>, generated_at: &str) -> Vec<Value> {
    let Some(now_ms) = instant_millis(generated_at) else {
        return Vec::new();
    };
    let Some(rows) = value.and_then(|raw| from_str::<Vec<&RawValue>>(raw.get()).ok()) else {
        return Vec::new();
    };
    rows.into_iter()
        .take(MAX_HISTORY)
        .filter_map(|raw| Spend::from_wire(raw)?.project(now_ms))
        .collect()
}

fn nullable_text(value: Option<&RawValue>) -> Option<Option<String>> {
    match value {
        None => Some(None),
        Some(raw) if raw.get() == "null" => Some(None),
        Some(value) => Some(Some(string(value)?)),
    }
}

fn project_spend(row: CountSpendHistoryRow, now_ms: i64) -> Option<Value> {
    let fields: Fields<'_> = row
        .result
        .as_deref()
        .and_then(|raw| from_str(raw.get()).ok())
        .unwrap_or_default();
    let outcome = match fields.get("outcome") {
        None => "uncertain".into(),
        Some(raw) if raw.get() == "null" => "uncertain".into(),
        Some(raw) => string(raw)?,
    };
    let evidence: Fields<'_> = fields
        .get("evidence")
        .and_then(|raw| from_str(raw.get()).ok())
        .unwrap_or_default();
    Spend {
        debit_id: row.event_id,
        quote_id: row.quote_id?,
        kind: row.count_kind?,
        outcome,
        debited_at: row.recorded_at_iso,
        observed_at: nullable_text(evidence.get("observedAt").copied())?,
        expires_at: nullable_text(evidence.get("expiresAt").copied())?,
    }
    .project(now_ms)
}

struct Spend {
    debit_id: String,
    quote_id: String,
    kind: String,
    outcome: String,
    debited_at: String,
    observed_at: Option<String>,
    expires_at: Option<String>,
}

impl Spend {
    fn from_wire(raw: &RawValue) -> Option<Self> {
        const FIELDS: [&str; 8] = [
            "debitId",
            "quoteId",
            "kind",
            "credits",
            "outcome",
            "debitedAt",
            "observedAt",
            "expiresAt",
        ];
        let fields: Fields<'_> = from_str(raw.get()).ok()?;
        if !shape(&fields, &FIELDS, &[]) || from_str::<f64>(fields["credits"].get()).ok()? != 1.0 {
            return None;
        }
        Some(Self {
            debit_id: string(fields["debitId"])?,
            quote_id: string(fields["quoteId"])?,
            kind: string(fields["kind"])?,
            outcome: string(fields["outcome"])?,
            debited_at: string(fields["debitedAt"])?,
            observed_at: nullable_text(Some(fields["observedAt"]))?,
            expires_at: nullable_text(Some(fields["expiresAt"]))?,
        })
    }

    fn project(self, now_ms: i64) -> Option<Value> {
        if self.debit_id.is_empty()
            || self.quote_id.is_empty()
            || !matches!(self.kind.as_str(), "cards" | "sealed")
            || !matches!(
                self.outcome.as_str(),
                "acquiring" | "complete" | "failed" | "uncertain"
            )
            || instant_millis(&self.debited_at)? > now_ms
            || self.observed_at.as_deref().is_some_and(|text| {
                instant_millis(text).is_none_or(|observed_ms| observed_ms > now_ms)
            })
            || self
                .expires_at
                .as_deref()
                .is_some_and(|text| instant_millis(text).is_none())
        {
            return None;
        }
        Some(json!({
            "debitId": self.debit_id,
            "quoteId": self.quote_id,
            "kind": self.kind,
            "credits": 1,
            "outcome": self.outcome,
            "debitedAt": self.debited_at,
            "observedAt": self.observed_at,
            "expiresAt": self.expires_at,
        }))
    }
}
