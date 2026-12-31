//! What a seller's own TCGplayer SKU links say of a row
//! (channel-sku-links/api/import-gate.ts and domain/seller-copy.ts).
use crate::{selection::Choice, snapshot::Reference};

/// Of a listing matched to another product, which is corrected on the row.
const ELSEWHERE: &str = "linked-elsewhere";

/// Why a listing is not stocked, and what its seller reads of that.
pub(crate) const HELD: [(&str, &str); 16] = [
    (
        "confirm-raw-listings",
        "Confirm whether your TCGplayer listings are raw cards in your TCGplayer listing review to stock them.",
    ),
    (
        "choose-form",
        "Confirm whether this is a raw card or a graded slab in your TCGplayer listing review to stock it.",
    ),
    (
        "choose-condition",
        "Confirm this item's condition in your TCGplayer listing review to stock it.",
    ),
    (
        "choose-printing",
        "Confirm which printing this is in your TCGplayer listing review to stock it.",
    ),
    (
        "choose-language",
        "Confirm this item's language in your TCGplayer listing review to stock it.",
    ),
    (
        "choose-details",
        "Confirm this item's details in your TCGplayer listing review to stock it.",
    ),
    (
        "not-in-catalog",
        "This item isn't in the Chase Sets catalog yet, so it isn't stocked.",
    ),
    (
        "language-not-in-catalog",
        "This language isn't in the Chase Sets catalog yet, so it isn't stocked.",
    ),
    (
        "printing-not-in-catalog",
        "This printing isn't in the Chase Sets catalog yet, so it isn't stocked.",
    ),
    (
        "condition-not-in-catalog",
        "This condition isn't in the Chase Sets catalog for this item, so it isn't stocked.",
    ),
    (
        "catalog-reference-conflict",
        "TCGplayer's details for this listing don't match the Chase Sets catalog, so it isn't stocked.",
    ),
    (
        "not-found-on-channel",
        "TCGplayer no longer lists this item, so it isn't stocked.",
    ),
    (
        "ignored",
        "You chose to ignore this item, so it isn't stocked.",
    ),
    (
        "matching",
        "We're still matching this TCGplayer listing to the catalog. Check the import again in a few minutes.",
    ),
    (
        "not-read",
        "We couldn't get this listing's details from TCGplayer yet, so it isn't stocked. We keep trying.",
    ),
    (
        ELSEWHERE,
        "This TCGplayer listing is matched to a different product. Correct this import row's product to stock it.",
    ),
];

/// One of the reasons in `HELD`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hold(&'static str);

impl Hold {
    /// `channelSkuHeldReason`: a stored reason, or `other` for one that is not known.
    fn of(stored: Option<&str>, other: &'static str) -> Self {
        let mut known = HELD.iter().map(|(reason, _)| *reason);
        Self(known.find(|known| stored == Some(*known)).unwrap_or(other))
    }

    pub fn message(self) -> &'static str {
        let mut held = HELD.iter();
        held.find(|(reason, _)| *reason == self.0)
            .map_or("", |(_, message)| message)
    }

    /// `importRowHeldReason`: whether the row waits for the seller's listing review.
    pub fn waits(self) -> bool {
        self.0 != ELSEWHERE
    }
}

/// A seller's link of one TCGplayer SKU.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Link {
    pub sku: String,
    pub state: String,
    pub reason: Option<String>,
    pub ignored: bool,
    pub item: Option<String>,
    pub product: Option<String>,
    pub choices: Vec<Choice>,
    /// Whether a link still being matched has a TCGplayer product to read.
    pub readable: bool,
    /// `isUnreadChannelSku`: whether TCGplayer was asked about it eight times and has not said.
    pub unread: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Gate {
    /// None of the row's SKUs has a link.
    Unlinked,
    Linked {
        reference: Reference,
        item: String,
        product: String,
        choices: Vec<Choice>,
    },
    Held {
        reference: Reference,
        hold: Hold,
    },
}

/// `channelSkuIdOf`.
fn sku(reference: &Reference) -> Option<&str> {
    let sku = reference.key.strip_prefix("sku:")?;
    let plain = (1..=16).contains(&sku.len())
        && !sku.starts_with('0')
        && sku.bytes().all(|byte| byte.is_ascii_digit());
    (reference.provider == "tcgplayer" && plain).then_some(sku)
}

/// `channelSkuIdsOf`, in the order links are locked in: by number.
pub fn skus(references: &[Reference]) -> Vec<String> {
    let mut skus: Vec<_> = references.iter().filter_map(sku).collect();
    skus.sort_by_key(|sku| (sku.len(), *sku));
    skus.dedup();
    skus.into_iter().map(str::to_owned).collect()
}

impl Gate {
    /// `channelSkuImportGateOf`. Any link that is not a match the seller stocks by
    /// holds the row: no looser reference is tried while theirs is open.
    pub fn of(references: &[Reference], links: &[Link]) -> Self {
        let mut linked = None;
        for (at, reference) in references.iter().enumerate() {
            let Some(sku) = sku(reference) else { continue };
            let before = references[..at].iter();
            if before.filter_map(self::sku).any(|before| before == sku) {
                continue;
            }
            let Some(link) = links.iter().find(|link| link.sku == sku) else {
                continue;
            };
            let held = |hold: Hold| Self::Held {
                reference: reference.clone(),
                hold,
            };
            if link.ignored {
                return held(Hold("ignored"));
            }
            let matched = link.item.as_ref().zip(link.product.as_ref());
            let matched = matched
                .filter(|(item, product)| !item.is_empty() && !product.is_empty())
                .filter(|_| link.state == "matched");
            let Some((item, product)) = matched else {
                // A listing with nothing to read is not in the Catalog.
                return held(match link.state.as_str() {
                    "matching" if link.readable && link.unread => Hold("not-read"),
                    "matching" if link.readable => Hold("matching"),
                    "needs-you" => Hold::of(link.reason.as_deref(), "choose-details"),
                    _ => Hold::of(link.reason.as_deref(), "not-in-catalog"),
                });
            };
            match &linked {
                // Two SKUs of one row that name different products prove neither.
                Some(Self::Linked { product: other, .. }) if other != product => {
                    return held(Hold("catalog-reference-conflict"));
                }
                Some(_) => {}
                None => {
                    linked = Some(Self::Linked {
                        reference: reference.clone(),
                        item: item.clone(),
                        product: product.clone(),
                        choices: link.choices.clone(),
                    });
                }
            }
        }
        linked.unwrap_or(Self::Unlinked)
    }

    /// `channelSkuImportRefusal`: why the row may not stock what it came to.
    pub fn refuses(&self, item: Option<&str>, product: Option<&str>) -> Option<Hold> {
        match self {
            Self::Unlinked => None,
            Self::Held { hold, .. } => Some(*hold),
            Self::Linked {
                item: matched,
                product: exact,
                ..
            } => {
                let same = item == Some(matched.as_str()) && product == Some(exact.as_str());
                (!same).then_some(Hold(ELSEWHERE))
            }
        }
    }
}
