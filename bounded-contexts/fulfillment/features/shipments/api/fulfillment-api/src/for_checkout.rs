//! What Checkout asks Fulfillment for while it answers a request of its own. The TypeScript does it in the
//! same process too.

use crate::{NAME, setup};
use chase_sets_api_mounts::{Commits, Failed, Hosted};
use chase_sets_event_store::{Context, Pool};
use serde_json::Value;

/// Where sellers ship from.
pub struct Setups(Pool);

impl Setups {
    /// # Panics
    /// When the host has no database of Fulfillment, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self(hosted.database(NAME))
    }

    /// Ends what a guest said of how it ships, because the account of `context` takes its Sell List over.
    /// To ask again for the same account changes nothing.
    pub async fn taken_over(
        &self,
        commits: &Commits,
        context: &Context,
        guest: &str,
    ) -> Result<(), Failed> {
        let taken = setup::take_over(&self.0, commits, context, guest).await;
        taken.map_err(|said| {
            Failed(format!(
                "the shipping setup of a guest is not ended: {said}"
            ))
        })
    }

    /// Whether what a seller says of how they ship is what they saved, and which labels they can make with it:
    /// `resolveOrigin` and `readFulfillment`. The second is null unless the first is accepted. Turns shipping on
    /// for an active account that saved its setup before that happened by itself, and stores nothing else.
    pub async fn resolved(
        &self,
        commits: &Commits,
        seller: &str,
        origin: &Value,
        label: &str,
    ) -> (Value, Value) {
        setup::resolve(&self.0, commits, seller, origin, label).await
    }
}
