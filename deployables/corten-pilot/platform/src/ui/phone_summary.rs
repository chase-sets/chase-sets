//! What a page's side summary says, folded above the work where there is no side column: a title, the
//! amount that matters, and the whole summary when it is opened.
//!
//! It is a native `<details>`, so it opens without a script, and a redraw leaves one the reader opened
//! open. It hides from 64rem, where the page draws the same summary beside its work; the page owns
//! that column. `children` is that summary: a single `<section>` with a frame of its own loses the
//! frame here, because the fold already draws one.
use corten::prelude::*;

use super::icon::Icon;
use crate::numeric_value::MoneyDisplay;

/// A folded summary. `note` is read beside the title, such as how many items it covers. `amount`
/// says itself whether it is a figure or words. The app lists `Icon` with it.
#[component(css)]
pub fn PhoneSummary<'a, C: Render>(title: &'a str, note: Option<&'a str>, amount: &'a MoneyDisplay, children: C) -> impl Render {
    html! {
        <details class={PhoneSummary} data-phone-summary>
            <summary>
                <span class={Label}>
                    <span class={Title}>{title}</span>
                    if let Some(note) = note {
                        <span class={Note}>{note}</span>
                    }
                </span>
                <span class={Amount}>{amount}</span>
                <Icon glyph={crate::glyphs::CHEVRON_DOWN} />
            </summary>
            <div class={Body}>{children}</div>
        </details>
    }
}
