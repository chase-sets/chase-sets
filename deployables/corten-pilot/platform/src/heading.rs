//! The five sizes a heading comes in, as classes for the element you write. The level (`<h1>` to
//! `<h3>`) says where a heading stands in the page's outline; the class says how loud it is.
//!
//! ```rust,ignore
//! <h1 class={PageTitle {}}>{t.title()}</h1>
//! <h2 class={PartTitle {}} id="orders">{t.orders()}</h2>
//! ```
//!
//! They set a face, a size and no margin: the space around a heading is its page's. A page that needs
//! a class of its own for that gives both, `class={(PageTitle {}, Title)}`. Give a new page one of
//! these instead of a font of its own; `scripts/check-corten-paint-drift.mjs` counts the ones left.
use corten::prelude::*;

use crate::{glyphs, ui::icon::Icon};

/// What the page is: its one `<h1>`.
#[component(css)]
pub fn PageTitle() -> impl ClassList {
    PageTitle
}

/// The title of something that stands for the page: a sheet, the state an order is in, a chapter of
/// a page that is read.
#[component(css = PageTitle)]
pub fn LeadTitle() -> impl ClassList {
    LeadTitle
}

/// A part of the page, and a panel or a list with a name.
#[component(css = PageTitle)]
pub fn PartTitle() -> impl ClassList {
    PartTitle
}

/// A group inside a part, and one item of a list.
#[component(css = PageTitle)]
pub fn SubTitle() -> impl ClassList {
    SubTitle
}

/// The `<h1>` of a public page that is read rather than worked in: help, a policy, a comparison.
#[component(css = PageTitle)]
pub fn ReadingTitle() -> impl ClassList {
    ReadingTitle
}

/// The small line above a page's title that says which part of the app the page belongs to. It never
/// repeats the title.
#[component(css = PageTitle)]
pub fn Eyebrow() -> impl ClassList {
    Eyebrow
}

/// The way back to the page above this one, as the first line of its `HeadStack`. It takes the
/// `Eyebrow`'s place: a head has one line above its title. `label` names where it goes.
#[component(css = PageTitle)]
pub fn BackLink<'a>(href: &'a str, label: &'a str) -> impl Render {
    html! {
        <a class={BackLink} href={href}>
            <Icon glyph={glyphs::CHEVRON_LEFT} />
            {label}
        </a>
    }
}

/// A page's head: its eyebrow or its way back, its title and what the page is for, one under the other.
#[component(css = PageTitle)]
pub fn HeadStack() -> impl ClassList {
    HeadStack
}

/// A page's head with its actions beside the `HeadStack`, or under it where there is no room.
#[component(css = PageTitle)]
pub fn HeadRow() -> impl ClassList {
    HeadRow
}
