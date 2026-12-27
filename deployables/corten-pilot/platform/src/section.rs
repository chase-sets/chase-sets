use crate::ui::card::{CardPanel, CardSize, CardSurface};
use crate::{
    callout::Callout,
    heading::{BackLink, Eyebrow, HeadStack, PageTitle, PartTitle},
};
use corten::prelude::*;

/// A titled part of the page with an outlined panel for its content, which stands apart from the page in
/// both color modes. A muted panel is the page's own color in light mode.
/// Register `platform::ui::card::Card` in each area that renders this panel.
#[component(css)]
pub fn Section<'a, C: Render>(title: &'a str, children: C) -> impl Render {
    html! {
        <section class={Part}>
            <h2 class={PartTitle {}}>{title}</h2>
            <div class={CardPanel { size: CardSize::Md, surface: CardSurface::Outline }}>{children}</div>
        </section>
    }
}

/// The page's eyebrow, title and description. An empty eyebrow is left out.
#[component(css = Section)]
pub fn PageHeader<'a>(eyebrow: &'a str, title: &'a str, description: &'a str) -> impl Render {
    html! {
        <header class={(HeadStack {}, Header)}>
            if !eyebrow.is_empty() {
                <p class={Eyebrow {}}>{eyebrow}</p>
            }
            <h1 class={PageTitle {}}>{title}</h1>
            <p class={Description}>{description}</p>
        </header>
    }
}

/// The same head for a page with a way back, which stands where the eyebrow would. An empty
/// description is left out.
#[component(css = Section)]
pub fn BackHeader<'a>(href: &'a str, back: &'a str, title: &'a str, description: &'a str) -> impl Render {
    html! {
        <header class={(HeadStack {}, Header)}>
            <BackLink href={href} label={back} />
            <h1 class={PageTitle {}}>{title}</h1>
            if !description.is_empty() {
                <p class={Description}>{description}</p>
            }
        </header>
    }
}

/// An information banner.
#[component(css = Section)]
pub fn Banner<'a>(title: &'a str, description: &'a str) -> impl Render {
    html! {
        <div class={Callout::INFO} role="note">
            <p class={InfoTitle}>{title}</p>
            <p>{description}</p>
        </div>
    }
}
