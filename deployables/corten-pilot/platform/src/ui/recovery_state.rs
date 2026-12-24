//! A page that could not be shown: what happened, and the next step.
//!
//! The title is the page's `h1`. `retry` labels a link to the address asked for (`href=""`), which
//! loads it again with or without a script. Give it only when that address was read: after a write it
//! would hide that the write may have gone through. The caller owns any other way on (`children`),
//! kit `Button`s. `brand` names the product where the shell cannot be drawn. For an intentional empty
//! state use [`super::empty_state::EmptyState`].
use corten::prelude::*;

use super::button::{Button, ButtonSize, ButtonVariant};
use crate::brand_mark::BrandMark;

/// A failed page's title, explanation and actions. The app lists `Button` and `BrandMark` with it.
#[component(css)]
pub fn RecoveryState<'a, C: Render>(
    title: &'a str,
    text: &'a str,
    brand: Option<&'a str>,
    retry: Option<&'a str>,
    children: C,
) -> impl Render {
    let primary = Button { variant: ButtonVariant::Primary, size: ButtonSize::Md };
    html! {
        <div class={RecoveryState} data-state="error">
            if let Some(brand) = brand {
                <p class={Brand}>
                    <BrandMark gradient_id="recovery-brand" />
                    {brand}
                </p>
            }
            <h1>{title}</h1>
            <p class={Text}>{text}</p>
            <div class={Actions}>
                if let Some(retry) = retry {
                    <a class={primary} href="" data-reload>{retry}</a>
                }
                {children}
            </div>
        </div>
    }
}
