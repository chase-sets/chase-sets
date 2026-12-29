//! How many founder numbers are taken: `founders-cohort/read-model/queries.ts`.

use crate::counted;
use chase_sets_api_mounts::{Answer, Failed, rows};
use chase_sets_event_store::Pool;
use serde_json::json;

/// `FOUNDERS_COHORT_CAP`
pub const CAP: i64 = 500;

/// `GET /api/public/identity/founders-cohort`, which every known caller may read.
pub async fn count(db: &Pool) -> Result<Answer, Failed> {
    let sql = "SELECT COUNT(*)::integer AS claimed FROM identity_founder_claims";
    let claimed = counted(&rows::all(db, sql, &[]).await?, "claimed")?;
    let remaining = (CAP - claimed).max(0);
    Ok(Answer::ok(
        json!({ "claimed": claimed, "cap": CAP, "remaining": remaining }),
    ))
}
