//! The place of a product picture that does not exist yet: a neutral outline, never another product's
//! picture or a card back.
//!
//! It is as large as its container lets it be, at a card's 5 by 7. Give `caption` where the picture
//! is most of what a tile shows; leave it out beside a title or in a small space, where the outline
//! says enough and a screen reader has nothing to hear.
use corten::prelude::*;

use super::icon::Icon;

corten::script::script!(pub mod lost = "missing_picture.js");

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

/// The outline for every picture whose file does not load, with its words where there is room for
/// them. Each layout draws it once, and the app lists `lost::COMPONENT` with `MissingPicture`. Without
/// JavaScript the browser shows such a picture its own way. One that only decorates what is behind it
/// says so with `data-own-fallback`, and is hidden instead.
#[component(css = MissingPicture)]
pub fn LostPictures<'a>(words: &'a str) -> impl Render {
    html! {
        <template class={Lost} on:connect={lost::watch(target, signal)}>
            <Icon glyph={crate::glyphs::IMAGE} />
            {words}
        </template>
    }
}
