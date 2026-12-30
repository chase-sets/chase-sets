//! A guest's own contact and the end of a checkout as a guest: `GET /guest-checkout/contact` and
//! `POST /guest-checkout/exit` of `support/api-support/guest-checkout-routes.ts`.

use crate::{
    attempts::{Counted, Surface},
    secrets,
};
use chase_sets_api_mounts::{
    Acting, Answer, Call, Failed, Hosted, Limit,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::Credentials;
use chase_sets_event_store::{Pool, Type};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// `AUTH_GUEST_CHECKOUT_ROLE_KEY`
pub const ROLE: &str = "guest-buyer";
pub const NOT_A_GUEST: &str = "Guest checkout token required.";

const HOUR: i64 = 60 * 60 * 1000;
/// How often one checkout may read its contact, and how often one place may.
pub const READS_OF_ONE: Limit = Limit {
    max: 60,
    window_ms: HOUR,
    disabled: false,
};
pub const READS_BY_PLACE: Limit = Limit {
    max: 300,
    window_ms: HOUR,
    disabled: false,
};
pub const OF_ONE: Surface = Surface {
    name: "auth.guest-checkout.contact-read.session",
    key: "AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION",
};
pub const BY_PLACE: Surface = Surface {
    name: "auth.guest-checkout.contact-read.ip",
    key: "AUTH_GUEST_CHECKOUT_CONTACT_READ_IP",
};

/// `getGuestCheckoutTokenByHash`
const CONTACT: &str = "SELECT account_id, contact_email, contact_name \
    FROM identity_guest_checkout_tokens \
    WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()";
/// `revokeGuestCheckoutTokenByHash`
const REVOKE: &str = "UPDATE identity_guest_checkout_tokens \
    SET revoked_at = now(), updated_at = now() WHERE token_hash = $1 AND revoked_at IS NULL";

/// What a request says of the guest who sends it.
pub struct Asking {
    token: Option<String>,
    /// The account of the guest. Somebody signed in, or an agent, is no guest, whatever cookie comes along.
    account: Option<String>,
    from: String,
}

impl Asking {
    pub fn of(call: &Call, acting: Option<&Acting>) -> Self {
        let is_guest = acting.is_some_and(|acting| acting.role_key == ROLE);
        let guest = call.caller.as_ref().filter(|_| is_guest);
        Self {
            token: Credentials::of(&call.headers).guest_token(),
            account: guest.map(|guest| guest.account_id.clone()),
            from: call.address(),
        }
    }
}

pub struct Guests {
    of_one: Counted,
    by_place: Counted,
}

impl Guests {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            of_one: Counted::new(hosted, OF_ONE, READS_OF_ONE),
            by_place: Counted::new(hosted, BY_PLACE, READS_BY_PLACE),
        }
    }

    /// What the guest gave as their email and name, or two nulls until both are there.
    pub async fn contact(&self, db: &Pool, asking: Asking) -> Result<Answer, Failed> {
        if let Some(refused) = self.by_place.one_more(&asking.from).await {
            return Ok(refused);
        }
        let (Some(token), Some(account)) = (asking.token, asking.account) else {
            return Ok(not_a_guest());
        };
        let hash = secrets::hashed(&token);
        let rows = rows::all(db, CONTACT, &[Bind::Text(&hash)]).await?;
        let row = rows.first();
        let Some(row) = row.filter(|row| row["account_id"] == *account) else {
            return Ok(not_a_guest());
        };
        if let Some(refused) = self.of_one.one_more(&hash).await {
            return Ok(refused);
        }
        Ok(Answer::ok(told(
            &row["contact_email"],
            &row["contact_name"],
        )))
    }
}

/// `readBoundGuestContact`
fn told(email: &Value, name: &Value) -> Value {
    let text = |value: &Value| js::trim(value.as_str().unwrap_or_default()).to_owned();
    let (email, name) = (text(email).to_lowercase(), text(name));
    if email.is_empty() || name.is_empty() {
        return json!({ "contactEmail": null, "contactName": null });
    }
    json!({ "contactEmail": email, "contactName": name })
}

/// Ends the checkout whose cookie comes along, whoever sends it. Without one, or a second time, there is nothing
/// to end and the answer is the same.
pub async fn exit(db: &Pool, asking: Asking) -> Result<Answer, Failed> {
    if let Some(token) = asking.token {
        let hash = secrets::hashed(&token);
        let mut db = db.session().await?;
        db.execute(REVOKE, &[(&hash, Type::TEXT)]).await?;
    }
    Ok(Answer::ok(json!({ "status": "guest-checkout-ended" })))
}

fn not_a_guest() -> Answer {
    Answer::new(StatusCode::UNAUTHORIZED, json!({ "error": NOT_A_GUEST }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_contact_is_told_once_both_its_parts_are_there() {
        let none = json!({ "contactEmail": null, "contactName": null });
        for (email, name) in [
            (Value::Null, Value::Null),
            (json!("a@example.test"), json!(" ")),
            (json!(""), json!("A")),
        ] {
            assert_eq!(told(&email, &name), none);
        }
        let both = told(&json!(" A@Example.Test\u{a0}"), &json!(" A B "));
        assert_eq!(
            both,
            json!({ "contactEmail": "a@example.test", "contactName": "A B" })
        );
    }
}
