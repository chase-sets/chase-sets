//! How the TypeScript puts the options of an offer in order.

use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use std::{cmp::Ordering, sync::LazyLock};

/// `String.prototype.localeCompare` of the API's Node release.
pub fn compared(left: &str, right: &str) -> Ordering {
    static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
        Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
            .expect("the collation is compiled in")
    });
    COLLATOR.compare(left, right)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn texts_are_ordered_as_a_reader_orders_them() {
        let mut texts = ["b", "a_2", "B", "a-1", "a", "\u{e4}", "A"];
        texts.sort_by(|left, right| compared(left, right));
        assert_eq!(texts, ["a", "A", "\u{e4}", "a_2", "a-1", "b", "B"]);
    }
}
