//! A field with its unit inside the box ("4.2 oz"): the kit's `InputGroup` around an `<input>` and an
//! `Adornment`.
//!
//! ```rust,ignore
//! <span class={UnitBox {}}>
//!     <input class={Input {}} type="number" name={f.weight} value={weight}>
//!     <Adornment>{t.ounces()}</Adornment>
//! </span>
//! ```
//!
//! Use this rather than `InputGroup` on its own: every bare field has a height, corners and a fill
//! (page_canvas.css), which would cover the border the box draws. An app lists `UnitBox` after the kit's `InputGroup`.
use corten::prelude::*;

use crate::ui::input_group::InputGroup;

/// One painted control around a typed value and its unit.
#[component(css)]
pub fn UnitBox() -> impl ClassList {
    (InputGroup {}, Unit)
}
