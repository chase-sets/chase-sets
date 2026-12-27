//! The order JavaScript gives texts that people read.

use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use std::{cmp::Ordering, collections::HashSet, sync::LazyLock};

static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .expect("the collation of en-US is compiled in")
});

/// `localeCompare` in the API's default locale.
pub fn compare(left: &str, right: &str) -> Ordering {
    COLLATOR.compare(left, right)
}

/// `toSortedUniqueList`
pub fn sorted_unique(mut texts: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    texts.retain(|text| seen.insert(text.clone()));
    texts.sort_by(|left, right| compare(left, right));
    texts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_small_letter_comes_before_its_capital_and_every_capital_before_the_next_letter() {
        let given = [
            "chc_B", "chc_a", "chc_b", "chc_A", "chc_a", "chc_10", "chc_9",
        ];
        let sorted = sorted_unique(given.map(str::to_owned).to_vec());
        assert_eq!(
            sorted,
            ["chc_10", "chc_9", "chc_a", "chc_A", "chc_b", "chc_B"]
        );
    }
}
