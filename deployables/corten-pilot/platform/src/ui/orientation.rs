//! A first-visit orientation rail: a short, responsive set of intent paths that helps a visitor
//! choose a next step without turning a route into a bespoke marketing layout.
use corten::{Href, prelude::*};

use super::icon::{Glyph, Icon};

/// One intent path in an [`OrientationRail`].
pub struct OrientationPath<'a> {
    pub glyph: Glyph,
    pub label: &'a str,
    pub detail: &'a str,
    pub action: &'a str,
    pub destination: OrientationDestination<'a>,
    pub cta: Option<&'a str>,
}

/// A destination for an orientation choice. Typed routes carry Corten's route prefetch policy;
/// raw destinations are reserved for an in-page fragment or a deliberately external origin.
pub enum OrientationDestination<'a> {
    Href(Box<dyn Href + 'a>),
    Raw(&'a str),
}

/// A shared, mobile-first orientation rail. The route owns the copy and links; this component
/// owns the hierarchy, spacing, focus treatment and responsive layout.
#[component(css)]
pub fn OrientationRail<'a>(
    title_id: &'a str,
    eyebrow: &'a str,
    title: &'a str,
    description: &'a str,
    choices: Vec<OrientationPath<'a>>,
) -> impl Render {
    html! {
        <section class={OrientationRail} aria-labelledby={title_id}>
            <div class={OrientationHead}>
                <p class={OrientationEyebrow}>{eyebrow}</p>
                <h2 id={title_id}>{title}</h2>
                <p>{description}</p>
            </div>
            <ul class={OrientationChoices}>
                for choice in choices.iter() {
                    <li class={OrientationChoice}>
                        <Icon glyph={choice.glyph} />
                        <div>
                            <h3>{choice.label}</h3>
                            <p>{choice.detail}</p>
                            match &choice.destination {
                                OrientationDestination::Href(href) => {
                                    <a class={OrientationAction} href={href} data-cta={choice.cta}>{choice.action}</a>
                                }
                                OrientationDestination::Raw(href) => {
                                    <a class={OrientationAction} href={href} data-cta={choice.cta}>{choice.action}</a>
                                }
                            }
                        </div>
                    </li>
                }
            </ul>
        </section>
    }
}
