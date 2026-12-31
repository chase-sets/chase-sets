//! Whether a proof of the payment provider's test mode is under way, as `currentOpenWindow` of
//! `evidence-window-correlation.ts` finds it. What is made at Stripe meanwhile belongs to that proof, with names and
//! notes that only the TypeScript API gives it.

use chase_sets_event_store::{DbError, Pool, column};

const OPEN: &str = "SELECT EXISTS (SELECT FROM evidence_window WHERE state = 'open' AND expires_at > statement_timestamp())";

/// The platform's own database, where such a proof is registered.
pub const CONTROL: &str = "platform-control";

/// `is_live` says that the account at the provider is one where money moves. `control` is there wherever it is one for
/// tests.
pub async fn is_open(is_live: bool, control: Option<&Pool>) -> Result<bool, DbError> {
    let Some(control) = control.filter(|_| !is_live) else {
        return Ok(false);
    };
    let rows = control.session().await?.query(OPEN, &[]).await?;
    rows.first().map_or(Ok(false), |row| column(row, 0))
}
