//! One item as a tile: its picture on a plain stage, then its words. Browse's results, the home
//! shelf, a set's items and an item's More like this are this tile, so an item looks the same
//! wherever it is offered.
//!
//! ```rust,ignore
//! <ul class={ItemShelf {}}>
//!     <li class={ItemTile {}}>
//!         <a class={TileStage {}} href={to} tabindex="-1" aria-hidden="true"><TileArt .. /></a>
//!         <div class={TileBody {}}>
//!             <h3 class={(SubTitle {}, TileTitle {})}><a href={to}>{title}</a></h3>
//!             <p class={TileNote {}}>{subtitle}</p>
//!             <p class={TilePrinting {}}>{printing}</p>
//!         </div>
//!     </li>
//! </ul>
//! ```
//!
//! The title is the tile's link; the picture goes to the same place for a pointer and is out of the
//! way of a keyboard. The stage has one color whatever the item is, so the picture is what differs.
use corten::prelude::*;
use platform::ui::missing_picture::MissingPicture;

use super::item_detail::Image;

/// The tile, an `<li>` in [`ItemShelf`] or [`ItemGrid`].
#[component(css)]
pub fn ItemTile() -> impl ClassList {
    Tile
}

/// The picture's link. A few items on a wide shelf keep a tile's shape.
#[component(css = ItemTile)]
pub fn TileStage() -> impl ClassList {
    Stage
}

/// The words, a column as tall as the row, so what ends each tile lines up.
#[component(css = ItemTile)]
pub fn TileBody() -> impl ClassList {
    Body
}

/// Its place in the tile; `SubTitle` is its size.
#[component(css = ItemTile)]
pub fn TileTitle() -> impl ClassList {
    Title
}

/// The line under the title: its set, size or format.
#[component(css = ItemTile)]
pub fn TileNote() -> impl ClassList {
    Note
}

/// The line under that: which printing of the card it is (`crate::printing`).
#[component(css = ItemTile)]
pub fn TilePrinting() -> impl ClassList {
    Printing
}

/// One row that scrolls.
#[component(css = ItemTile)]
pub fn ItemShelf() -> impl ClassList {
    Shelf
}

/// Rows that wrap.
#[component(css = ItemTile)]
pub fn ItemGrid() -> impl ClassList {
    Grid
}

/// The picture, or the outline of a missing one with `missing` in it, never a made-up product photo.
/// The tile's title names the item, so the picture says nothing.
#[component(css = ItemTile)]
pub fn TileArt<'a>(image: Option<&'a Image>, missing: &'a str, priority: bool) -> impl Render {
    html! {
        match image {
            Some(image) => {
                <img
                    src={&image.src}
                    srcset={image.srcset.as_deref()}
                    sizes={image.srcset.as_ref().filter(|s| s.ends_with('w')).map(|_| "(min-width: 768px) 200px, 42vw")}
                    width={image.width.unwrap_or(224)}
                    height={image.height.unwrap_or(314)}
                    loading={if priority { "eager" } else { "lazy" }}
                    fetchpriority={if priority { "high" } else { "auto" }}
                    decoding="async"
                    alt=""
                >
            }
            None => { <MissingPicture caption={Some(missing)} /> }
        }
    }
}
