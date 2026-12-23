//! `resolvePolicy(channelStockAllocationBufferPolicy)` at the current instant,
//! over the context's active policy document rows, read in the fact's
//! transaction.
use crate::Stop;
use crate::compose::Buffer;
use crate::shape::whole;
use serde_json::Value;

pub const POLICY_KEY: &str = "inventory.channel-stock-allocation-buffer";

/// `listActivePolicyDocuments`' candidates in its order. Only the value and
/// the window are read.
pub const ACTIVE_SQL: &str =
    "SELECT value, effective_from, effective_until FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

/// One active candidate: its value and `Date.parse` of each window bound,
/// `None` for a bound this port does not render.
pub struct Candidate {
    pub value: Value,
    pub from_ms: Option<i64>,
    pub until_ms: Option<Option<i64>>,
}

/// `pickEffectiveCandidate` then `decodeValue`. No candidate, and a value the
/// policy refuses, is the fallback: nothing held back.
pub fn resolve(candidates: &[Candidate], at_ms: i64) -> Result<Buffer, Stop> {
    for candidate in candidates {
        let (Some(from), Some(until)) = (candidate.from_ms, candidate.until_ms) else {
            return Err(Stop::Shape);
        };
        if from <= at_ms && until.is_none_or(|until| at_ms < until) {
            return Ok(decode(&candidate.value).unwrap_or_default());
        }
    }
    Ok(Buffer::default())
}

/// `decodeChannelStockAllocationBufferPolicy`: exactly the two units.
fn decode(raw: &Value) -> Option<Buffer> {
    let record = raw.as_object().filter(|record| record.len() == 2)?;
    let units = |name: &str| whole(record.get(name)?).filter(|units| *units <= 1_000);
    Some(Buffer {
        threshold: units("bufferThresholdUnits")?,
        holdback: units("bufferHoldbackUnits")?,
    })
}
