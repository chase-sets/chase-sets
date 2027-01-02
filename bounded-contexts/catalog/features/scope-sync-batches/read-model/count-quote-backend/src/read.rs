use std::{collections::HashMap, future::Future};

use serde_json::{
    from_str, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    QuoteOwner, count_fingerprint,
    fingerprint::{Fields, canonical_object, sha256},
    schema::{complete_evidence, instant_millis, string, valid_uuid},
    verify_owned_quote,
};

mod spend;
pub use spend::*;

pub const STORED_QUOTE_SQL: &str =
    "SELECT event_id,payload,recorded_at FROM catalog_scope_sync_count_history
WHERE account_slot=$1 AND quote_id=$2 AND event_kind='quoted' LIMIT 1";

pub const HISTORICAL_RESULTS_SQL: &str = "SELECT query_key,debit_id,payload FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND quote_id=$2 AND event_kind='result'";

pub const LATEST_DEBIT_SQL: &str = "SELECT d.event_id, d.payload, d.recorded_at, r.payload AS result
FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result'
WHERE d.account_slot=$1 AND d.query_key=$2 AND d.event_kind='debit' ORDER BY d.position DESC LIMIT 1";

pub const QUOTE_STATE_SQL: &str = "SELECT
(SELECT count(*) FROM catalog_scope_sync_count_history WHERE quote_id=$1 AND event_kind='debit')::text AS debits,
(SELECT count(*) FROM catalog_scope_sync_count_history WHERE quote_id=$1 AND event_kind='approved')::text AS approvals,
(SELECT jsonb_agg(r.payload->>'outcome') FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result' WHERE d.quote_id=$1 AND d.event_kind='debit') AS outcomes";

/// The slot is derived from trusted Catalog count configuration, not client input.
pub struct CountAccountSlot {
    pub(crate) fingerprint: String,
    pub(crate) permits_preparation: bool,
    pub(crate) keeps_usage: bool,
}

impl CountAccountSlot {
    pub fn from_configuration(environment: &str, account_revision: &str) -> Self {
        Self {
            fingerprint: sha256(
                &json!({
                    "environment": environment,
                    "provider": "scrydex",
                    "revision": account_revision,
                })
                .to_string(),
            ),
            permits_preparation: environment == "staging",
            keeps_usage: matches!(environment, "staging" | "production"),
        }
    }

    pub fn binding(&self) -> &str {
        &self.fingerprint
    }

    /// The existing staging-only preparation fence, for callers that must refuse
    /// before opening a ledger session. It does not widen write authority.
    pub fn permits_preparation(&self) -> bool {
        self.permits_preparation
    }

    /// Whether what the provider says of the account is kept for this environment: in staging and
    /// in production, and nowhere else. It permits no preparation.
    pub fn keeps_usage(&self) -> bool {
        self.keeps_usage
    }
}

#[derive(Clone, Copy)]
pub struct QuoteId<'a>(pub(crate) &'a str);

impl<'a> QuoteId<'a> {
    pub fn parse(value: &'a str) -> Option<Self> {
        valid_uuid(value).then_some(Self(value))
    }
}

pub struct StoredQuoteQuery<'a>([&'a str; 2]);
pub struct HistoricalResultsQuery<'a>([&'a str; 2]);
pub struct LatestDebitQuery<'a>([&'a str; 2]);
pub struct QuoteStateQuery<'a>([&'a str; 1]);

impl StoredQuoteQuery<'_> {
    pub fn bindings(&self) -> [&str; 2] {
        self.0
    }
}

impl HistoricalResultsQuery<'_> {
    pub fn bindings(&self) -> [&str; 2] {
        self.0
    }
}

impl LatestDebitQuery<'_> {
    pub fn bindings(&self) -> [&str; 2] {
        self.0
    }
}

impl QuoteStateQuery<'_> {
    pub fn bindings(&self) -> [&str; 1] {
        self.0
    }
}

pub struct HistoricalResult {
    pub query_key: Option<String>,
    pub debit_id: Option<String>,
    pub payload: Box<RawValue>,
}

pub struct LatestDebit {
    pub event_id: String,
    pub result: Option<Box<RawValue>>,
}

pub struct LatestObservation {
    /// The host's current time taken after this SELECT, in Unix milliseconds.
    pub read_at_ms: i64,
    pub debit: Option<LatestDebit>,
}

pub struct QuoteStateRow {
    pub approvals: u64,
    /// A NULL aggregate becomes an empty vector, not a vector containing NULL.
    pub outcomes: Vec<Option<String>>,
}

/// Read-only capability. Implementations execute only the named fixed SELECTs.
/// Latest reads may run concurrently but results must keep request order and
/// include an observation for each query, including a missing debit.
pub trait RetainedQuoteReads {
    type Error;

    fn stored_quote(
        &mut self,
        query: StoredQuoteQuery<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::Error>> + Send;

    fn historical_results(
        &mut self,
        query: HistoricalResultsQuery<'_>,
    ) -> impl Future<Output = Result<Vec<HistoricalResult>, Self::Error>> + Send;

    fn latest_debits(
        &mut self,
        queries: &[LatestDebitQuery<'_>],
    ) -> impl Future<Output = Result<Vec<LatestObservation>, Self::Error>> + Send;

    fn quote_state(
        &mut self,
        query: QuoteStateQuery<'_>,
    ) -> impl Future<Output = Result<Option<QuoteStateRow>, Self::Error>> + Send;
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReadRetainedQuoteError<E> {
    Refused,
    Store(E),
    IncompleteStoreRead,
    InvalidProjection,
}

impl<E> From<serde_json::Error> for ReadRetainedQuoteError<E> {
    fn from(_: serde_json::Error) -> Self {
        Self::InvalidProjection
    }
}

/// Read an ordinary (non-preparation) retained quote for an admitted owner.
/// Failure to verify the stored quote stops before any related results read.
pub async fn read_retained_quote<R: RetainedQuoteReads>(
    reads: &mut R,
    slot: &CountAccountSlot,
    owner: &QuoteOwner,
    id: QuoteId<'_>,
) -> Result<Box<RawValue>, ReadRetainedQuoteError<R::Error>> {
    let bound = [slot.fingerprint.as_str(), id.0];
    let stored = reads
        .stored_quote(StoredQuoteQuery(bound))
        .await
        .map_err(ReadRetainedQuoteError::Store)?;
    let quote = verify_owned_quote(stored.as_deref(), id.0, owner)
        .map_err(|_| ReadRetainedQuoteError::Refused)?;
    let mut quote: Fields<'_> = from_str(quote.get())?;
    let history = reads
        .historical_results(HistoricalResultsQuery(bound))
        .await
        .map_err(ReadRetainedQuoteError::Store)?;
    let mut first_by_query = HashMap::new();
    for row in &history {
        if let Some(key) = row.query_key.as_deref() {
            first_by_query.entry(key).or_insert(row);
        }
    }

    let targets: Vec<Fields<'_>> = from_str(quote["targets"].get())?;
    let keys: Vec<_> = targets
        .iter()
        .map(|target| count_fingerprint(target["query"]))
        .collect::<Result<_, _>>()?;
    let queries: Vec<_> = keys
        .iter()
        .map(|key| LatestDebitQuery([&slot.fingerprint, key]))
        .collect();
    let latest = if queries.is_empty() {
        vec![]
    } else {
        reads
            .latest_debits(&queries)
            .await
            .map_err(ReadRetainedQuoteError::Store)?
    };
    if latest.len() != targets.len() {
        return Err(ReadRetainedQuoteError::IncompleteStoreRead);
    }
    let mut has_all_sources = true;
    let mut projected = Vec::with_capacity(targets.len());
    for ((mut target, key), observation) in targets.into_iter().zip(&keys).zip(&latest) {
        let source = newest_source(observation, key).or_else(|| {
            let row = first_by_query.get(key.as_str())?;
            matching_evidence(&row.payload, row.debit_id.as_deref()?, key).map(|(source, _)| source)
        });
        if let Some(source) = source {
            target.insert("source".to_owned(), source);
        }
        has_all_sources &= target["source"].get() != "null";
        projected.push(to_raw_value(&target)?);
    }

    let state_row = reads
        .quote_state(QuoteStateQuery([id.0]))
        .await
        .map_err(ReadRetainedQuoteError::Store)?;
    let zero_credits = quote["plannedCredits"]
        .get()
        .parse::<f64>()
        .is_ok_and(|value| value == 0.0);
    let state = to_raw_value(&retained_state(
        state_row.as_ref(),
        has_all_sources,
        zero_credits,
    ))?;
    let targets = to_raw_value(&projected)?;
    quote.insert("state".to_owned(), &state);
    quote.insert("targets".to_owned(), &targets);
    Ok(RawValue::from_string(canonical_object(quote)?)?)
}

fn matching_evidence<'a>(
    payload: &'a RawValue,
    debit_id: &str,
    key: &str,
) -> Option<(&'a RawValue, Fields<'a>)> {
    let (evidence, fields) = complete_evidence(payload)?;
    if string(fields["sourceId"])?.as_str() != debit_id
        || count_fingerprint(fields["query"]).ok()?.as_str() != key
    {
        return None;
    }
    Some((evidence, fields))
}

pub(crate) fn newest_source<'a>(
    observation: &'a LatestObservation,
    key: &str,
) -> Option<&'a RawValue> {
    let row = observation.debit.as_ref()?;
    let (evidence, fields) = matching_evidence(row.result.as_deref()?, &row.event_id, key)?;
    let observed_at = instant_millis(&string(fields["observedAt"])?)?;
    let expires_at = instant_millis(&string(fields["expiresAt"])?)?;
    let age = observation.read_at_ms.checked_sub(observed_at)?;
    ((0..=900_000).contains(&age) && expires_at >= observation.read_at_ms).then_some(evidence)
}

fn retained_state(
    row: Option<&QuoteStateRow>,
    has_all_sources: bool,
    zero_credits: bool,
) -> &'static str {
    let approved = row.is_some_and(|row| row.approvals != 0);
    let outcomes = row.map_or(&[][..], |row| &row.outcomes);
    if outcomes
        .iter()
        .any(|outcome| matches!(outcome.as_deref(), None | Some("uncertain")))
    {
        "uncertain"
    } else if outcomes
        .iter()
        .any(|outcome| outcome.as_deref() == Some("failed"))
    {
        "failed"
    } else if has_all_sources && (approved || zero_credits) {
        "complete"
    } else if approved {
        "failed"
    } else {
        "quoted"
    }
}
