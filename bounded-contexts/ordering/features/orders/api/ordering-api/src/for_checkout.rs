//! What Checkout asks Ordering for while it answers a request of its own. The TypeScript asks this API's
//! route over HTTP with the buyer's own credentials. Here it is one call, with the same answer.

use crate::{checkout, routes};
use chase_sets_api_mounts::{
    Answer, Failed, Hosted,
    launch::{self, Checkout},
};
use serde_json::Value;

/// The settings a [`Previews`] is made from, besides [`launch::CLOSED`], which whoever asks needs as well.
/// Neither has to be there.
pub const SETTINGS: [&str; 2] = [routes::TAX_QUOTES, routes::DEPLOYMENT];

/// `POST /account/purchases/checkout/preview`, which waits for no projection and stores nothing.
pub struct Previews {
    sources: checkout::Sources,
    checkout: Checkout,
}

impl Previews {
    /// # Panics
    /// When the host has no database of Ordering, Checkout or Commercial Terms, as
    /// [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            sources: routes::sources(hosted),
            checkout: Checkout::told(hosted.setting(launch::CLOSED)),
        }
    }

    /// What the route answers this buyer, a refusal too, that checkout is closed among them. That
    /// somebody is signed in is for the caller to see to, as it is all the route asks.
    pub async fn preview(&self, buyer: &str, body: &Value) -> Result<Answer, Failed> {
        if let Some(refused) = self.checkout.refusal() {
            return Ok(refused);
        }
        let told = checkout::preview(&self.sources, body, buyer).await;
        told.map(Answer::ok).or_else(crate::changes::Stop::answer)
    }
}
