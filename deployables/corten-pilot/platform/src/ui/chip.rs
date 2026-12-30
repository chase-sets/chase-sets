//! A choice drawn as a pill, or a filter in use that takes itself off: the class of the `<a>` or
//! `<label>` you write, in a [`Chips`] row that wraps.
//!
//! ```rust,ignore
//! <nav class={Chips {}} aria-label={t.status()}>
//!     <a class={Chip {}} href={all} aria-current={current(None)}>{t.all()}</a>
//!     <a class={Chip {}} href={open} aria-current={current(Some(Open))}>{t.open()}</a>
//! </nav>
//! <a class={Chip {}} href={without} aria-label={&t.remove_filter(name)}>{name}<ChipRemove /></a>
//! <label class={Chip {}}><input type="checkbox" name="games" value="one">"One game"</label>
//! ```
//!
//! What is chosen says so in the markup (`aria-current`, `aria-pressed`, a checked input), and that
//! draws it: soft primary, as every chosen link and filter is. A filled primary button is an action,
//! never a choice. Two to four choices that swap one view are the kit's `Segmented` instead.
use corten::prelude::*;

/// One choice. A part without a rule in `chip.css` does not compile.
#[component(css)]
pub fn Chip() -> impl ClassList {
    Chip
}

/// The row the chips wrap in: a `<nav>`, a `<ul>` or a `<div>`.
#[component(css = Chip)]
pub fn Chips() -> impl ClassList {
    Chips
}

/// The cross at the end of a chip that takes its filter off. The link's name says what it does.
#[component(css = Chip)]
pub fn ChipRemove() -> impl Render {
    html! { <span class={Remove} aria-hidden="true">"\u{d7}"</span> }
}
