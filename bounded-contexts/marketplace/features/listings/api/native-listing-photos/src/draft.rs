//! Whether a draft takes one more photo: `judge` and `open` of `api/draft-photos.ts`.
use crate::{limits::Limits, photos, stalled};
use chase_sets_marketplace_inventory_supply_runner::{
    Stop,
    listing::{Listing, Status},
};
use chase_sets_projection_runner::Fact;
use serde_json::Value;

/// Whether a draft's graded card, as the draft has it now, is still the one a photo shows
/// (`isCard`). It is null where the draft has none.
pub type IsCard<'a> = &'a (dyn Fn(&Value) -> bool + Sync);

/// What came of a photo that was to go into a draft.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// It is in the draft now, by this id.
    Added(String),
    /// The draft had it already.
    Known(String),
    /// The listing is no draft of this seller's, or was on sale before.
    Closed,
    /// Its graded card is not the one the photo shows.
    OtherCard,
    /// It has as many photos as it may, or as many bytes of them.
    Full,
    TooLarge,
    /// It is no picture that can be read.
    Unreadable,
}

/// A seller's own listing, as far as its photos go.
#[derive(Debug, Clone, PartialEq)]
pub struct Draft {
    /// Whether photos can still be brought in: it was never on sale. A listing is a draft from
    /// its creation until it first goes on sale or is withdrawn, and never again.
    pub open: bool,
    /// Every photo it was ever given.
    pub photos: Vec<Value>,
    /// Its graded card, or null.
    pub graded: Value,
    pub version: i64,
}

impl Draft {
    /// The listing `id` from its events. None where it is not this seller's.
    pub fn read(history: &[Fact], id: &str, account: &str) -> Result<Option<Self>, Stop> {
        let created = history.iter().rev();
        let created = created
            .filter(|event| event.kind == "marketplace.listing.created")
            .find_map(|event| event.payload["inventoryItemId"].as_str());
        let Some(item) = created else {
            // One that was never created. Anything else is a history no command writes.
            return stalled(history.is_empty().then_some(None));
        };
        let listing = Listing::fold(history, id, item)?;
        let Some(listing) = listing.filter(|listing| listing.account == account) else {
            return Ok(None);
        };
        Ok(Some(Self {
            open: listing.status == Status::Draft,
            photos: photos::folded(history)?,
            graded: graded(history),
            version: history.last().map_or(0, |event| event.version),
        }))
    }

    /// The ids of the photos it shows.
    pub fn shown(&self) -> Vec<String> {
        let shown = photos::active(&self.photos);
        let ids = shown.filter_map(|photo| photo["photoId"].as_str());
        ids.map(str::to_owned).collect()
    }

    /// How many more photos fit.
    pub fn room(&self, limits: &Limits) -> usize {
        let shown = photos::active(&self.photos).count();
        limits.count.saturating_sub(shown)
    }

    /// What the draft as it is now says about the photo with this hash, or None when it can
    /// take it. Without `is_card` the photo may be of any card.
    pub fn judge(
        &self,
        hash: &str,
        limits: &Limits,
        is_card: Option<IsCard<'_>>,
    ) -> Option<Outcome> {
        if !self.open {
            return Some(Outcome::Closed);
        }
        if is_card.is_some_and(|is_card| !is_card(&self.graded)) {
            return Some(Outcome::OtherCard);
        }
        let mut shown = photos::active(&self.photos);
        let known = shown.find(|photo| photo["assetSet"]["sourceHash"] == hash);
        if let Some(id) = known.and_then(|photo| photo["photoId"].as_str()) {
            return Some(Outcome::Known(id.to_owned()));
        }
        (self.room(limits) == 0).then_some(Outcome::Full)
    }

    /// `judge` where the photo may have been recorded already, by this id, without an answer. Then it is
    /// in the draft, whatever became of that since.
    pub fn judge_again(
        &self,
        id: &str,
        hash: &str,
        limits: &Limits,
        is_card: Option<IsCard<'_>>,
    ) -> Option<Outcome> {
        if self.photos.iter().any(|photo| photo["photoId"] == id) {
            return Some(Outcome::Added(id.to_owned()));
        }
        self.judge(hash, limits, is_card)
    }

    /// `mergeListingPhotos` with one more, in the last place.
    pub fn with(&self, mut photo: Value) -> Vec<Value> {
        photo["sortOrder"] = photos::active(&self.photos).count().into();
        photos::merged(&self.photos, photo)
    }
}

/// `gradedCard`: the one the listing was created with, and the number it was given since.
fn graded(history: &[Fact]) -> Value {
    let mut card = Value::Null;
    for event in history {
        match event.kind.as_str() {
            "marketplace.listing.created" => card = event.payload["gradedCard"].clone(),
            "marketplace.listing.certification-number-set" => {
                if let Some(card) = card.as_object_mut() {
                    let number = event.payload["certificationNumber"].clone();
                    card.insert("certificationNumber".into(), number);
                }
            }
            _ => {}
        }
    }
    card
}
