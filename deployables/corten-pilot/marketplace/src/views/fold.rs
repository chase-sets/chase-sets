//! A form or a list behind its title: closed until it is wanted, or open when it has something to
//! say (a refused form, or nothing else to do). What it holds is in the page either way, so it
//! works without a script.
use corten::prelude::*;
use platform::{glyphs, ui::icon::Icon};

/// `note` is what the fold holds now, read beside its title, or below it where both do not fit.
#[component(css)]
pub fn Fold<'a, C: Render>(title: &'a str, note: Option<&'a str>, open: bool, children: C) -> impl Render {
    html! {
        <details class={Fold} open={open}>
            <summary>
                <span class={Words}>
                    <span class={Name}>{title}</span>
                    if let Some(note) = note {
                        <span class={Note}>{note}</span>
                    }
                </span>
                <Icon glyph={glyphs::CHEVRON_DOWN} />
            </summary>
            <div class={Body}>{children}</div>
        </details>
    }
}
