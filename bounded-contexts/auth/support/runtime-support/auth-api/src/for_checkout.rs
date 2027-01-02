//! What Checkout asks Auth for while it answers a request of its own: whether a guest has said how to reach
//! them. The TypeScript asks this API's route over HTTP as one of our own servers. Here it is one call, which is
//! counted as the route counts it.

use crate::{
    NAME,
    guests::{Guests, Token},
};
use chase_sets_api_mounts::{Acting, Call, Failed, Hosted};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::Value;

/// The settings a [`Contacts`] is made from. None has to be there.
pub const SETTINGS: [&str; 6] = [
    "CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION_MAX",
    "CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION_WINDOW_MS",
    "CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION_DISABLED",
    "CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_IP_MAX",
    "CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_IP_WINDOW_MS",
    "CHASE_SETS_RATE_LIMIT_AUTH_GUEST_CHECKOUT_CONTACT_READ_IP_DISABLED",
];

pub struct Contacts {
    db: Pool,
    guests: Guests,
}

impl Contacts {
    /// # Panics
    /// When the host has no database of Auth, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            guests: Guests::new(hosted),
        }
    }

    /// `GET /guest-checkout/contact`: whether the guest who asks has given a name and an email address. Nobody
    /// has who is refused an answer.
    pub fn is_known<'a>(
        &'a self,
        call: &Call,
        acting: Option<&Acting>,
    ) -> impl Future<Output = Result<bool, Failed>> + Send + use<'a> {
        // A call is not kept while Auth reads, because its body can't be shared between threads.
        let (token, from) = (Token::of(call, acting), call.address());
        async move {
            let told = self.guests.contact(&self.db, &from, token).await?;
            Ok(told.status.is_success() && is_whole(&told.body))
        }
    }
}

/// `guestContactAuthorityFromOwnContact`
fn is_whole(contact: &Value) -> bool {
    ["contactEmail", "contactName"].iter().all(|part| {
        let said = contact.get(part).and_then(Value::as_str);
        said.is_some_and(|said| !js::trim(said).is_empty())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_guest_is_known_by_a_name_and_an_address() {
        for (contact, is_known) in [
            (
                json!({ "contactEmail": "a@b.c", "contactName": "Ada" }),
                true,
            ),
            (
                json!({ "contactEmail": "a@b.c", "contactName": " " }),
                false,
            ),
            (json!({ "contactEmail": null, "contactName": "Ada" }), false),
            (json!({ "contactEmail": "a@b.c" }), false),
            (Value::Null, false),
        ] {
            assert_eq!(is_whole(&contact), is_known, "{contact}");
        }
    }

    #[test]
    fn the_counts_are_set_as_the_route_s_are() {
        let mut known = crate::CONTEXT.settings.iter().map(|setting| setting.name);
        for name in SETTINGS {
            assert!(known.any(|known| known == name), "{name}");
        }
    }
}
