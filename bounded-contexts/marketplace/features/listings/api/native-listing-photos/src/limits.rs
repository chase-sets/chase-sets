//! How many photos a listing may have and how large they may be: `domain/listing-gate-policy.ts`.
use serde_json::Value;

pub const KEY: &str = "marketplace.listing-gate";
const MEBIBYTE: i64 = 1024 * 1024;

/// Every member with the most it may be, and what counts where a stored policy leaves it out,
/// which only some may be.
pub(crate) const MEMBERS: [(&str, i64, Option<i64>); 6] = [
    ("maxActiveAnonymousListingDrafts", 1_000, None),
    ("anonymousListingDraftTtlDays", 365, None),
    ("maxListingEvidenceUploadBytes", 100 * MEBIBYTE, None),
    ("maxListingEvidenceCount", 200, Some(24)),
    (
        "maxListingEvidenceTotalBytes",
        1024 * MEBIBYTE,
        Some(60 * MEBIBYTE),
    ),
    (
        "evidenceGarbageCollectionSafeDelayHours",
        8_760,
        Some(24 * 7),
    ),
];

/// What the policy says of photos.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// The most bytes of one photo as it comes.
    pub upload: usize,
    /// The most photos that a listing shows.
    pub count: usize,
    /// The most bytes of everything that is kept of them.
    pub total: i64,
}

/// `MARKETPLACE_LISTING_GATE_LAUNCH_POLICY_VALUE`
pub const LAUNCH: Limits = Limits {
    upload: 10 << 20,
    count: 24,
    total: 60 * MEBIBYTE,
};

impl Limits {
    /// `decodeMarketplaceListingGatePolicyValue`, or the launch values where no document is in
    /// force. None is a document that is refused, whichever of its members is wrong. A number
    /// written as anything else than a number is refused here too.
    pub fn read(document: Option<&Value>) -> Option<Self> {
        let Some(document) = document else {
            return Some(LAUNCH);
        };
        let document = document.as_object()?;
        let mut read = [0; MEMBERS.len()];
        for (value, (name, most, usual)) in read.iter_mut().zip(MEMBERS) {
            let stored = document.get(name).filter(|stored| !stored.is_null());
            *value = match (stored, usual) {
                (None, Some(usual)) => usual,
                (stored, _) => whole(stored?, most)?,
            };
        }
        let [_, _, upload, count, total, _] = read;
        Some(Self {
            upload: usize::try_from(upload).ok()?,
            count: usize::try_from(count).ok()?,
            total,
        })
    }
}

/// `normalizePositiveInteger`
fn whole(value: &Value, most: i64) -> Option<i64> {
    let number = value.as_f64()?;
    let fits = number.fract() == 0.0 && (1.0..=most as f64).contains(&number);
    fits.then_some(number as i64)
}
