//! The end of a checkout as a guest: `POST /guest-checkout/exit` of `support/api-support/guest-checkout-routes.ts`.

use crate::secrets;
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_auth_request_actor::Credentials;
use chase_sets_event_store::{Pool, Type};
use http::HeaderMap;
use serde_json::json;

/// `revokeGuestCheckoutTokenByHash`
const REVOKE: &str = "UPDATE identity_guest_checkout_tokens \
    SET revoked_at = now(), updated_at = now() WHERE token_hash = $1 AND revoked_at IS NULL";

/// Ends the checkout whose cookie comes along, whoever sends it. Without one, or a second time, there is nothing
/// to end and the answer is the same.
pub async fn exit(db: &Pool, headers: &HeaderMap) -> Result<Answer, Failed> {
    if let Some(token) = Credentials::of(headers).guest_token() {
        let hash = secrets::hashed(&token);
        let mut db = db.session().await?;
        db.execute(REVOKE, &[(&hash, Type::TEXT)]).await?;
    }
    Ok(Answer::ok(json!({ "status": "guest-checkout-ended" })))
}
