//! Current retained Scrydex evidence. The only effects are the two fixed
//! Catalog SELECTs, on the caller's transaction when used for reservation.

use std::future::Future;

use serde::Serialize;
use serde_json::{Value, from_str, json, value::to_raw_value};

use crate::{
    CountAccountSlot, LatestObservation, count_fingerprint,
    fingerprint::sha256,
    read::newest_source,
    schema::{count_query, instant_millis},
};

pub const OPTION_CACHE_SQL: &str = "SELECT cache_key, provider_key, profile_key, profile_version,
  ingestion_unit_key, query_kind, language_code, parent_value, items_json,
  item_count, total_count, page_size, fetched_at, expires_at, stale_until
FROM catalog_provider_option_query_cache WHERE cache_key=$1";

const LORCANA_CARD_UNIT: &str = "scrydex:lorcana:single-card:source-observation-import";

pub struct OptionCacheQuery(String);

impl OptionCacheQuery {
    pub fn binding(&self) -> &str {
        &self.0
    }
}

pub struct RetainedDebitQuery<'a>(&'a str, String);

impl RetainedDebitQuery<'_> {
    pub fn bindings(&self) -> [&str; 2] {
        [self.0, &self.1]
    }
}

pub struct OptionCacheRow {
    pub cache_key: String,
    pub provider_key: String,
    pub profile_key: String,
    pub profile_version: String,
    pub ingestion_unit_key: String,
    pub query_kind: String,
    pub language_code: String,
    pub parent_value: String,
    pub items: Value,
    pub item_count: i32,
    pub total_count: Option<i32>,
    pub page_size: Option<i32>,
    /// PostgreSQL timestamps in the incumbent's UTC ISO milliseconds form.
    pub fetched_at: String,
    pub expires_at: String,
    pub stale_until: String,
}

pub trait CurrentCountReads {
    type Error;

    /// Execute OPTION_CACHE_SQL, with no cache fill or provider fallback.
    fn retained_option_cache(
        &mut self,
        query: OptionCacheQuery,
    ) -> impl Future<Output = Result<Option<OptionCacheRow>, Self::Error>> + Send;

    /// Execute LATEST_DEBIT_SQL, including the latest debit without a result.
    fn retained_latest_debit(
        &mut self,
        query: RetainedDebitQuery<'_>,
    ) -> impl Future<Output = Result<LatestObservation, Self::Error>> + Send;
}

#[derive(Debug, PartialEq, Eq)]
pub enum CurrentCountError<E> {
    InvalidQuery,
    Storage(E),
}

/// The two reads of a current count, and what they come to.
pub struct CurrentCount<'a> {
    slot: &'a CountAccountSlot,
    query: &'a Value,
    query_key: String,
    cache_key: Option<String>,
}

impl<'a> CurrentCount<'a> {
    /// None when the query is not one of a count.
    pub fn of(slot: &'a CountAccountSlot, query: &'a Value) -> Option<Self> {
        let raw = to_raw_value(query).ok()?;
        if !count_query(&raw) {
            return None;
        }
        Some(Self {
            slot,
            query,
            query_key: count_fingerprint(&raw).ok()?,
            cache_key: cache_key(query),
        })
    }

    /// The read of OPTION_CACHE_SQL, unless no list of options has this count.
    pub fn cache(&self) -> Option<OptionCacheQuery> {
        self.cache_key.clone().map(OptionCacheQuery)
    }

    /// The read of LATEST_DEBIT_SQL.
    pub fn debit(&self) -> RetainedDebitQuery<'a> {
        RetainedDebitQuery(self.slot.binding(), self.query_key.clone())
    }

    /// Keep cache-first ties, but never substitute older debits when the latest debit lacks valid
    /// evidence. The cache row comes with the time after it was read.
    pub fn answer(
        &self,
        cache: Option<(OptionCacheRow, i64)>,
        observation: &LatestObservation,
        started_at: i64,
    ) -> Option<Value> {
        let cache = cache.and_then(|(row, at)| {
            let key = self.cache_key.as_deref()?;
            cache_evidence(row, key, self.query, at)
        });
        let debit = newest_source(observation, &self.query_key)
            .and_then(|raw| from_str::<Value>(raw.get()).ok())
            .and_then(|value| {
                let observed = evidence_time(&value, "observedAt")?;
                let expires = evidence_time(&value, "expiresAt")?;
                current(observed, expires, started_at).then_some((observed, value))
            });
        match (cache, debit) {
            (Some((cache_time, value)), Some((debit_time, _))) if cache_time >= debit_time => {
                Some(value)
            }
            (_, Some((_, value))) | (Some((_, value)), None) => Some(value),
            (None, None) => None,
        }
    }
}

/// Transport errors abort the reservation.
pub async fn read_current_count<R: CurrentCountReads>(
    reads: &mut R,
    slot: &CountAccountSlot,
    query: &Value,
    now_ms: impl Fn() -> i64,
) -> Result<Option<Value>, CurrentCountError<R::Error>> {
    let count = CurrentCount::of(slot, query).ok_or(CurrentCountError::InvalidQuery)?;
    let started_at = now_ms();
    let cache = match count.cache() {
        Some(query) => reads
            .retained_option_cache(query)
            .await
            .map_err(CurrentCountError::Storage)?
            .map(|row| (row, now_ms())),
        None => None,
    };
    let observation = reads
        .retained_latest_debit(count.debit())
        .await
        .map_err(CurrentCountError::Storage)?;
    Ok(count.answer(cache, &observation, started_at))
}

pub(crate) fn count_deadline(observed: i64, expires: i64) -> Option<i64> {
    observed
        .checked_add(900_000)
        .map(|fresh| fresh.min(expires))
}

fn current(observed: i64, expires: i64, at: i64) -> bool {
    observed <= at && count_deadline(observed, expires).is_some_and(|deadline| at <= deadline)
}

pub(crate) fn evidence_time(value: &Value, key: &str) -> Option<i64> {
    instant_millis(value[key].as_str()?)
}

fn query_kind(query: &Value) -> &'static str {
    if query["kind"] == "sealed" {
        "sealed-products"
    } else {
        "cards"
    }
}

pub(crate) fn trim(value: &str) -> &str {
    value.trim_matches(|c: char| {
        matches!(c,
            '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}

fn cache_key(query: &Value) -> Option<String> {
    let unit = query["unitKey"].as_str()?;
    let parent = trim(query["parentValue"].as_str()?);
    let kind = query_kind(query);
    // The incumbent adds this cache-key field only for Lorcana's set predicate.
    // Other queries still use their full fingerprint for the count debit key.
    let fingerprint = if unit == LORCANA_CARD_UNIT && kind == "cards" && !parent.is_empty() {
        let fingerprint = query["requestFingerprint"].as_str()?;
        let request =
            crate::ScrydexCountRequest::page_one(crate::ScrydexCountKind::LorcanaCards, parent)?;
        if request.fingerprint().ok()? != fingerprint {
            return None;
        }
        Some(fingerprint)
    } else {
        None
    };

    // Unlike countFingerprint, option-cache v1 hashes this insertion order.
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Key<'a> {
        provider_key: &'static str,
        profile_key: String,
        profile_version: &'a str,
        ingestion_unit_key: String,
        query_kind: &'static str,
        language_code: String,
        parent_value: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_fingerprint: Option<&'a str>,
    }
    let key = Key {
        provider_key: "scrydex",
        profile_key: trim(query["profileKey"].as_str()?).to_lowercase(),
        profile_version: trim(query["profileVersion"].as_str()?),
        ingestion_unit_key: trim(unit).to_lowercase(),
        query_kind: kind,
        language_code: trim(query["languageCode"].as_str()?).to_lowercase(),
        parent_value: parent,
        request_fingerprint: fingerprint,
    };
    Some(format!(
        "sha256:{}",
        sha256(&serde_json::to_string(&key).ok()?)
    ))
}

fn cache_evidence(row: OptionCacheRow, key: &str, query: &Value, at: i64) -> Option<(i64, Value)> {
    let items = row.items.as_array()?;
    let observed = instant_millis(&row.fetched_at)?;
    let expires = instant_millis(&row.expires_at)?;
    instant_millis(&row.stale_until)?;
    let size = row.page_size?;
    if row.cache_key != key
        || row.provider_key != "scrydex"
        || query["profileKey"] != row.profile_key
        || query["profileVersion"] != row.profile_version
        || query["unitKey"] != row.ingestion_unit_key
        || query_kind(query) != row.query_kind
        || query["languageCode"] != row.language_code
        || query["parentValue"] != row.parent_value
        || row.total_count != Some(row.item_count)
        || usize::try_from(row.item_count).ok()? != items.len()
        || size <= 0
        || !items.iter().all(is_option)
        || !current(observed, expires, at)
    {
        return None;
    }
    Some((
        observed,
        json!({
            "query": query, "validationKind": "complete-cache", "sourceId": row.cache_key,
            "totalCount": row.item_count, "pageSize": size,
            "observedAt": row.fetched_at, "expiresAt": row.expires_at,
        }),
    ))
}

fn is_option(value: &Value) -> bool {
    ["providerKey", "queryKind", "value", "label"]
        .iter()
        .all(|key| value[*key].is_string())
        && ["description", "parentValue", "imageUrl"]
            .iter()
            .all(|key| {
                value
                    .get(*key)
                    .is_some_and(|entry| entry.is_string() || entry.is_null())
            })
        && value.get("aliases").is_none_or(Value::is_array)
        && value["metadata"].is_object()
}
