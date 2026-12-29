//! Whether the person signed in has a password: `GET /password` of
//! `support/api-support/password-routes.ts`.

use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

pub const OWN_SESSION: &str = "Only the person signed in can change their password.";

/// One that was set aside signs nobody in until its person confirms or replaces it.
const STANDS: &str = "SELECT CASE WHEN set_aside_at IS NULL THEN 'active' \
        ELSE 'needs-confirmation' END AS status \
    FROM identity_password_credentials WHERE user_id = $1";

pub async fn stands(db: &Pool, user: &str) -> Result<Value, Failed> {
    let rows = rows::all(db, STANDS, &[Bind::Text(user)]).await?;
    let status = rows.first().and_then(|row| row.get("status"));
    Ok(json!({ "status": status.cloned().unwrap_or_else(|| "none".into()) }))
}
