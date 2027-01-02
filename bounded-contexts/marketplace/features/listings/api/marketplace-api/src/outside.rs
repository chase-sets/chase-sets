//! Whether an item may still sell in a listing outside Chase Sets. Channels knows it, and whoever decides to sell
//! the item here is asked first: `isListedElsewhere`.

use crate::CHANNELS;
use chase_sets_api_mounts::{
    Failed, Hosted,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_listing_command_runner::outside::LISTED;

/// `OutsideListingUnavailableError`
pub const UNKNOWN: &str = "Whether the item is listed elsewhere is unavailable.";

/// Channels' database.
pub struct Outside(Pool);

impl Outside {
    /// # Panics
    /// When the host has no database of Channels, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self(hosted.database(CHANNELS))
    }

    /// Whether it may, as far as the account's item goes. An error says nothing either way, so the item stays
    /// off sale.
    pub async fn sells(&self, account: &str, item: &str) -> Result<bool, Failed> {
        let found = rows::all(&self.0, LISTED, &[Bind::Text(account), Bind::Text(item)]).await?;
        Ok(!found.is_empty())
    }
}
