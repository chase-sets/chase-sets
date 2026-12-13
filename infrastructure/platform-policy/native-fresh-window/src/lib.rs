//! Fresh public policy-window resolution. The owner supplies the policy
//! definition and a read capability bound to that definition and its database.
//! Unlike the general policy resolver, this path may not serve a cached value.

use std::future::Future;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

/// The owner-side adapter must bind the fixed policy key, not a caller's
/// arbitrary key. PostgreSQL is the authority for row ordering and active state.
pub const ACTIVE_ORDERED_SQL: &str = "
  SELECT
    document_id,
    policy_key,
    context_name,
    schema_summary,
    status,
    value,
    effective_from,
    effective_until,
    created_at,
    updated_at
  FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

pub struct ActivePolicyRow<Raw> {
    pub value: Raw,
    pub effective_from: String,
    pub effective_until: Option<String>,
}

/// Reads active rows for one already-bound owner policy, in query order.
/// Adapter timestamps must be RFC3339 as supplied at the owner read boundary.
pub trait OrderedActiveDocuments: Sync {
    type Raw: Send;
    type Error: Send;

    fn read_active(
        &self,
    ) -> impl Future<Output = Result<Vec<ActivePolicyRow<Self::Raw>>, Self::Error>> + Send;
}

#[derive(Debug, PartialEq, Eq)]
pub struct Current<V> {
    pub value: V,
    pub effective_from: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Upcoming<V> {
    pub value: V,
    pub effective_from: String,
    pub effective_until: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct FreshWindow<V> {
    pub resolved_at: String,
    pub current: Current<V>,
    pub upcoming: Vec<Upcoming<V>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum WindowError<R, D> {
    InvalidResolutionInstant,
    CurrentRead(R),
    CurrentDecode(D),
    UpcomingRead(R),
    UpcomingDecode(D),
}

fn unix_ms(input: &str) -> Option<i128> {
    Some(
        OffsetDateTime::parse(input, &Rfc3339)
            .ok()?
            .unix_timestamp_nanos()
            .div_euclid(1_000_000),
    )
}

/// Resolve with two independent reads, honoring the incumbent owner-selected
/// fallback and decoding only the winning current row and future rows.
pub async fn resolve_fresh_window<Source, Value, DecodeError>(
    source: &Source,
    at: &str,
    default_value: impl FnOnce() -> Value,
    decode: impl Fn(Source::Raw) -> Result<Value, DecodeError>,
) -> Result<FreshWindow<Value>, WindowError<Source::Error, DecodeError>>
where
    Source: OrderedActiveDocuments,
{
    let at_ms = unix_ms(at).ok_or(WindowError::InvalidResolutionInstant)?;
    let active = source
        .read_active()
        .await
        .map_err(WindowError::CurrentRead)?
        .into_iter()
        .find(|row| {
            unix_ms(&row.effective_from).is_some_and(|from| from <= at_ms)
                && row
                    .effective_until
                    .as_deref()
                    .is_none_or(|until| unix_ms(until).is_some_and(|until| at_ms < until))
        });
    let current = match active {
        Some(row) => Current {
            value: decode(row.value).map_err(WindowError::CurrentDecode)?,
            effective_from: Some(row.effective_from),
        },
        None => Current {
            value: default_value(),
            effective_from: None,
        },
    };
    let upcoming = source
        .read_active()
        .await
        .map_err(WindowError::UpcomingRead)?
        .into_iter()
        .filter(|row| unix_ms(&row.effective_from).is_some_and(|from| from > at_ms))
        .map(|row| {
            Ok(Upcoming {
                value: decode(row.value).map_err(WindowError::UpcomingDecode)?,
                effective_from: row.effective_from,
                effective_until: row.effective_until,
            })
        })
        .collect::<Result<_, _>>()?;
    Ok(FreshWindow {
        resolved_at: at.into(),
        current,
        upcoming,
    })
}
