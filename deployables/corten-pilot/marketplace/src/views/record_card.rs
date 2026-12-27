//! What an account keeps, one card each: the places a seller ships from, the addresses orders are sent
//! to, its people, its sign-ins, its agreements. Every page draws them the same way: a titled list of
//! cards, each with its name, its badges and what can be done with it.
use corten::prelude::*;
use platform::heading::{PartTitle, SubTitle};

/// Records under their title, one card each. `id` names the list for the page's outline, and `about`
/// is what is true of all of them.
#[component(css = RecordCard)]
pub fn RecordList<'a, C: Render>(id: &'a str, title: &'a str, about: Option<&'a str>, children: C) -> impl Render {
    html! {
        <section class={Records} aria-labelledby={id}>
            <h2 id={id} class={PartTitle {}}>{title}</h2>
            if let Some(about) = about {
                <p class={About}>{about}</p>
            }
            <RecordCards>{children}</RecordCards>
        </section>
    }
}

/// The cards alone, for a part of a page that has a title and more than its cards.
#[component(css = RecordCard)]
pub fn RecordCards<C: Render>(children: C) -> impl Render {
    html! { <ul class={List}>{children}</ul> }
}

/// One record: its name, its badges beside it, then what the page says and offers about it. One that
/// is `retired` is drawn back from the ones in use.
#[component(css)]
pub fn RecordCard<N: Render, B: Render, C: Render>(name: N, retired: bool, badges: B, children: C) -> impl Render {
    html! {
        <li class={Card} data-archived={retired.then_some("")}>
            <div class={Head}>
                <p class={SubTitle {}}>{name}</p>
                {badges}
            </div>
            {children}
        </li>
    }
}
