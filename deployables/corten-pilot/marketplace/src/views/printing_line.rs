//! The line under a card's title and set that says which printing it is, so that two printings with the
//! same words are told apart before one is bought or stocked. Nothing without a printing, or where the
//! words above say it (`crate::printing`).
use corten::prelude::*;

use crate::printing::unsaid;

/// `said` is the line above it. `lead` is its size under a page's heading.
#[component(css)]
pub fn PrintingLine<'a>(printing: Option<&'a str>, said: Option<&'a str>, lead: bool) -> impl Render {
    html! {
        if let Some(printing) = unsaid(printing, said) {
            <span class={(Line, lead.then_some(Lead))}>{printing}</span>
        }
    }
}
