use corten::{Href, form::keep_query, prelude::*};

use super::ids;
use crate::{
    catalog::form::BulkInput,
    text::{Cat, Pilot},
    views::small,
};

/// The bulk bar's part of a list's rows: what it changes, where it goes, and the action labels.
pub struct Bar<'a> {
    /// The plural name of the records (`Dimensions`).
    pub entity: &'a str,
    /// The preview's route, with the list's filters.
    pub action: &'a dyn Href,
    /// Every record the filters match, on every page.
    pub total: u32,
    /// The actions it offers: value and label.
    pub actions: &'a [(&'a str, &'a str)],
}

/// A list's rows (`ids::ROWS`, what a change to the list draws again) for staff who may change
/// them, with the bulk bar above them. The rows' boxes and the select-all box belong to the
/// bar's form (`form="catalog-bulk"`), so it sends the checked ids without JavaScript, and
/// Clear Selection is the form's reset. A preview writes nothing, so the form is a `GET` of the
/// preview's route, which keeps the list's filters (`keep_query`): its answer, the list with the
/// preview open, is at an address that can be reloaded and shared. With it, the script keeps the count, the select-all box
/// and the buttons in step with the boxes. It runs again when the rows are drawn again, so the
/// count follows a live change; a box the user checked keeps its mark through it.
///
/// The count's text for checked rows is the catalog's message, sent unfilled (`t.js()`), so the
/// script formats it in the page's locale.
///
/// `fields` are drawn after the action (what an action takes, such as the catalog items' tags)
/// and `more` after the preview buttons (another submit of the form, with its `formaction`).
/// A submit marked `data-checked` is enabled only while a row is checked (admin-web's Remove
/// drafts); without the script the API refuses none checked.
#[component(css, js)]
pub fn BulkRows<'a, F: Render, M: Render, C: Render>(
    t: Cat,
    p: Pilot,
    bar: Bar<'a>,
    fields: F,
    more: M,
    children: C,
) -> impl Patch {
    let (form, count, preview, clear) = refs();
    let f = BulkInput::FIELDS;
    let matching = t.bulk_matching(crate::text::cat::BulkMatching { count: bar.total, entity_name: bar.entity }).to_string();
    let sel = js::Selection { form, count, preview, clear };
    html! {
        <div
            id={ids::ROWS}
            class={Rows}
            on:connect={js::drawn(sel, js::Count { matching: &matching, entity: bar.entity, selected: t.js().bulk_selected() })}
            on:change={js::changed(event, sel)}
            on:reset={js::cleared(event, sel)}
        >
            <form
                ref={form}
                id={ids::BULK}
                class={Bar}
                method="get"
                action={bar.action}
                data-patch
                aria-label={p.bulk_label()}
            >
                <output ref={count} class={Count}>{&matching}</output>
                {keep_query(bar.action, &html! {
                    <div class={Actions}>
                        <label class={Pick}>
                            <span class={Label}>{t.bulk_action()}</span>
                            <select name={f.action}>
                                for (value, label) in bar.actions {
                                    <option value={*value}>{*label}</option>
                                }
                            </select>
                        </label>
                        {&fields}
                        <button ref={preview} type="submit" class={small::primary()} name={f.mode} value="ids">{t.bulk_preview()}</button>
                        <button type="submit" class={small::outline()} name={f.mode} value="filter">
                            {t.bulk_preview_matching()}
                        </button>
                        {&more}
                        <button ref={clear} type="reset" class={small::outline()}>{t.bulk_clear_selection()}</button>
                    </div>
                })}
            </form>
            {children}
        </div>
    }
}

/// The select-all box in a list's head, in the bulk form. Without JavaScript it is hidden (it
/// could do nothing); the bar's script shows it. On a phone the head's names are not drawn, so
/// the box is a line above the rows with its words beside it.
#[component(css = BulkRows)]
pub fn SelectAll(p: Pilot) -> impl Render {
    let f = BulkInput::FIELDS;
    html! {
        <label class={Every}>
            <input type="checkbox" class={Box} name={f.all} form={ids::BULK} aria-label={p.bulk_select_all()} hidden>
            <span class={EveryWords} aria-hidden="true">{p.bulk_select_all()}</span>
        </label>
    }
}

/// A row's box, in the bulk form.
#[component(css = BulkRows)]
pub fn SelectRow<'a>(p: Pilot, id: &'a str) -> impl Render {
    let f = BulkInput::FIELDS;
    let label = p.bulk_select_row(id).to_string();
    html! {
        <input type="checkbox" class={Box} name={f.ids} value={id} form={ids::BULK} aria-label={&label}>
    }
}
