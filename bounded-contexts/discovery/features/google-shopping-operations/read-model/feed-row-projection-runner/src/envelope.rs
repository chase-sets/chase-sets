use chase_sets_discovery_google_shopping_feed_row_projection::{DecodeError, Plan, plan as decode};
pub(crate) use chase_sets_projection_runner::Fact;
use serde_json::json;

/// The stored fact as the incumbent's transport event: its type, stream, data
/// and recorded time (milliseconds, `Z`), which becomes the sync request time.
pub(crate) fn plan(row: &Fact) -> Result<Plan, DecodeError> {
    decode(&json!({
        "type": row.kind,
        "streamId": row.stream,
        "data": row.payload,
        "timing": { "recordedAt": row.recorded_at },
    }))
}
