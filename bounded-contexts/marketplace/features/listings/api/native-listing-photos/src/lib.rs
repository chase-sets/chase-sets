//! The photos of a seller's listing: which it has, whether it can take one more, and how one is
//! made, stored and recorded (`api/draft-photos.ts` and `api/listing-photo-normalization.ts`).
//! Another context can bring photos into a seller's drafts with it, one at a time.
use chase_sets_marketplace_inventory_supply_runner::Stop;
use sha2::{Digest, Sha256};

pub mod draft;
#[cfg(feature = "elsewhere")]
pub mod elsewhere;
pub mod limits;
pub mod photos;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(feature = "elsewhere")]
pub mod sides;
#[cfg(feature = "studio")]
pub mod studio;
#[cfg(test)]
mod tests;

/// `LISTING_PHOTO_UPLOAD_CONTENT_TYPES`
pub const CONTENT_TYPES: [&str; 3] = ["image/jpeg", "image/png", "image/webp"];

/// What a photo is known by, whatever is made of it.
pub fn sha256(bytes: &[u8]) -> String {
    let hash = Sha256::digest(bytes);
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A stored value that no command writes.
fn stalled<T>(value: Option<T>) -> Result<T, Stop> {
    value.ok_or(Stop::Stall)
}
