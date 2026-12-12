//! Native en-US collation candidate for the existing offer-ranking contract.
//! Its compiled data must be checked against the deployed incumbent before use.

use std::cmp::Ordering;

use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;

use crate::projection::OfferCollation;

pub struct EnglishOfferCollation(CollatorBorrowed<'static>);

#[derive(Debug)]
pub struct OfferCollationUnavailable;

impl EnglishOfferCollation {
    pub fn try_new() -> Result<Self, OfferCollationUnavailable> {
        Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
            .map(Self)
            .map_err(|_| OfferCollationUnavailable)
    }
}

impl OfferCollation for EnglishOfferCollation {
    fn compare_text(&self, left: &str, right: &str) -> Ordering {
        self.0.compare(left, right)
    }
}
