//! The order JavaScript gives texts that people read.

use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use std::{cmp::Ordering, sync::LazyLock};

static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .expect("the collation of en-US is compiled in")
});

/// `localeCompare` in the API's default locale.
pub fn compare(left: &str, right: &str) -> Ordering {
    COLLATOR.compare(left, right)
}
