//! The place of a product picture that does not exist yet: a neutral outline, never another product's
//! picture or a card back.
//!
//! It is as large as its container lets it be, at a card's 5 by 7. Give `caption` where the picture
//! is most of what a tile shows; leave it out beside a title or in a small space, where the outline
//! says enough and a screen reader has nothing to hear.
use corten::prelude::*;

use super::icon::Icon;

/// A missing picture, with its words when it has room for them. The app lists `Icon` with it.
#[component(css)]
pub fn MissingPicture<'a>(caption: Option<&'a str>) -> impl Render {
    html! {
        <span class={MissingPicture} data-missing-picture>
            <Icon glyph={crate::glyphs::IMAGE} />
            if let Some(caption) = caption {
                <span class={Caption}>{caption}</span>
            }
        </span>
    }
}
