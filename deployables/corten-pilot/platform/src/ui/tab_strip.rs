//! The kit's [`Tabs`] with every tab in view. The kit draws its tab list on one line that neither
//! wraps nor scrolls, so on a phone the last tabs would stand past the screen's edge. Here the tabs
//! are equal columns on a phone, as many to a row as fit, and one line that wraps from the `wide`
//! breakpoint. Every tab keeps the kit's height, a thumb's size.
//!
//! ```rust,ignore
//! <TabStrip><TabGroup id={BookId} label={t.market()} tabs={&tabs} selected={0} /></TabStrip>
//! ```
use corten::prelude::*;

use super::tabs::Tabs;

/// A `TabGroup`'s look. The app lists `Tabs` before it.
#[component(css)]
pub fn TabStrip<C: Render>(children: C) -> impl Render {
    html! {
        <div class={TabStrip}>
            <Tabs>{children}</Tabs>
        </div>
    }
}
