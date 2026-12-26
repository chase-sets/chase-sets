//! The way through a list of more than one page: where the reader is, between the way back and the way on.
use corten::prelude::*;

use super::small;
use crate::text::{Pilot, pilot::PagesCurrent};

/// Draws nothing for a list of one page.
#[component(css)]
pub fn Pager<'a>(p: Pilot, page: u32, pages: u32, previous: Option<&'a str>, next: Option<&'a str>) -> impl Render {
    html! {
        if previous.is_some() || next.is_some() {
            <nav class={Pager} aria-label={p.pages_label()}>
                if let Some(href) = previous { <a class={small::outline()} href={href} rel="prev">{p.pages_previous()}</a> }
                <span>{p.pages_current(PagesCurrent { page, pages })}</span>
                if let Some(href) = next { <a class={small::outline()} href={href} rel="next">{p.pages_next()}</a> }
            </nav>
        }
    }
}
