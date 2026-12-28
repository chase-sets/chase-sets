//! A record's id under its name: secondary text, with a button that copies it.
use corten::prelude::*;
use corten_ui::CopyButton;

use super::small;
use crate::text::Ops;

/// The id's text, which its button copies, by its `text_key`.
#[derive(Id)]
pub struct RecordIdText<'a>(pub &'a str);

/// What tells an id from the others on the page: the list or the panel it is in, and its row there.
pub fn text_key(place: &str, row: &str) -> String {
    format!("{place}-{row}")
}

/// A page can show one id in several lists, and one list can show it in several rows: `place` names the
/// list and `row` the row. An area that draws it lists `RecordId` and `corten_ui::CopyButton` in its
/// components.
#[component(css)]
pub fn RecordId<'a>(t: Ops, place: &'static str, row: &'a str, id: &'a str) -> impl Render {
    let key = text_key(place, row);
    html! {
        <span class={RecordId}>
            <code id={RecordIdText(&key)} class={Text}>{id}</code>
            <CopyButton
                text={RecordIdText(&key)}
                label={t.projections_copy_id()}
                copied={t.projections_copied()}
                class={small::ghost()}
            />
        </span>
    }
}
