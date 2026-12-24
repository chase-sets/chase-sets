//! The light panel behind Stripe's payment fields. Stripe keeps its own default appearance
//! (docs/architecture/embedded-stripe-appearance.md), which is dark text on a light page, so the
//! page around the fields stays light in the dark theme too. The element also carries
//! `data-theme="light"`.
use corten::prelude::*;

#[component(css)]
pub fn StripePaper() -> impl ClassList {
    Paper
}
