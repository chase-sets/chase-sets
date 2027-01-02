//! What this mount reads of the environment. The names and values are the TypeScript API's
//! (`deployables/platform-api/src/config.ts`).

use chase_sets_channels_ebay::{
    Custody,
    settings::{Unusable, is_on},
};

pub use chase_sets_channels_ebay::settings::{
    CLIENT_ID, CLIENT_SECRET, ENVIRONMENT, KEYRING, PRODUCTION, RU_NAME, STAND_IN,
};
pub const LABELS: &str = "EBAY_LISTING_LABELS_ENABLED";
pub const STOCK: &str = "EBAY_LISTING_STOCK_ENABLED";
pub const PHOTOS: &str = "EBAY_LISTING_PHOTOS_ENABLED";

pub struct Settings {
    pub(crate) custody: Custody,
    pub(crate) rest: Rest,
}

/// What is no secret.
pub(crate) struct Rest {
    /// Where eBay sends a seller back to, which each sign-in names.
    pub ru_name: String,
    /// Whether sellers give their listings labels here.
    pub has_labels: bool,
    /// Whether they make stock of the graded cards they have on eBay.
    pub has_stock: bool,
    /// Whether the photos of those come along.
    pub has_photos: bool,
}

impl Settings {
    /// The settings, or the one that cannot be used and why. The reason holds nothing of its value.
    pub fn read<'a>(set: impl Fn(&str) -> Option<&'a str>) -> Result<Self, Unusable> {
        Ok(Self {
            custody: Custody::read(&set)?,
            rest: Rest {
                ru_name: set(RU_NAME).unwrap_or_default().to_owned(),
                has_labels: is_on(&set, LABELS)?,
                has_stock: is_on(&set, STOCK)?,
                has_photos: is_on(&set, PHOTOS)?,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_sellers_can_do_here_is_turned_on_by_name() {
        let read = |given: &'static [(&str, &str)]| {
            Settings::read(|name| {
                let found = given.iter().find(|(given, _)| *given == name);
                found.map(|(_, value)| *value)
            })
        };
        let on = read(&[(LABELS, "1"), (PHOTOS, " On "), (STOCK, "no")]);
        let on = on.ok().unwrap().rest;
        assert_eq!(
            (on.has_labels, on.has_stock, on.has_photos),
            (true, false, true)
        );
        for given in [
            &[(LABELS, "maybe")][..],
            &[(STOCK, "maybe")],
            &[(PHOTOS, "maybe")],
            &[(KEYRING, "{}")],
        ] {
            assert_eq!(read(given).err().map(|(name, _)| name), Some(given[0].0));
        }
    }
}
