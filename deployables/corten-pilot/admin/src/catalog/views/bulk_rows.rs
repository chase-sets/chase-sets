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

/// The bar of a list whose rows are created rather than changed: one button, which posts the rows
/// checked (`PickRow`) and their fields.
pub struct Create<'a> {
    /// The plural name of the records, for the form and the count.
    pub entity: &'a str,
    /// Where the form posts.
    pub action: &'a str,
    /// The count while no row is checked.
    pub matching: &'a str,
    /// The button's words.
    pub submit: &'a str,
}

/// What a list's bar does with the checked rows.
pub enum Work<'a> {
    Preview(Bar<'a>),
    Create(Create<'a>),
}

impl<'a> From<Bar<'a>> for Work<'a> {
    fn from(bar: Bar<'a>) -> Self {
        Work::Preview(bar)
    }
}

impl<'a> From<Create<'a>> for Work<'a> {
    fn from(create: Create<'a>) -> Self {
        Work::Create(create)
    }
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
/// script formats it in the page's locale. So are the words of the buttons that take the checked rows,
/// which say how many those are; without the script they say only that it is the checked ones. The
/// button that takes every match says how many the filters match, which is what the API acts on.
///
/// `fields` are drawn after the action (what an action takes, such as the catalog items' tags)
/// and `more` after the preview buttons (another submit of the form, with its `formaction`).
/// A submit marked `data-checked` is enabled only while a row is checked; without the script the API
/// refuses none checked. The attribute's value names the words the script puts on the button, which say
/// how many rows it takes: `preview`, or `drafts` (admin-web's Remove drafts). A button that names none
/// keeps its own words.
///
/// A `Create` bar has neither: its form is a `POST` with one button, which works without the script
/// too, when the page's own answer says that none was checked. That button says what it creates in every
/// state, so its `data-checked` names no words.
#[component(css, js)]
pub fn BulkRows<'a, F: Render, M: Render, C: Render>(
    t: Cat,
    p: Pilot,
    bar: Work<'a>,
    fields: F,
    more: M,
    children: C,
) -> impl Patch {
    let (form, count, clear) = refs();
    let f = BulkInput::FIELDS;
    let (entity, matching) = match &bar {
        Work::Preview(bar) => {
            let matching = crate::text::cat::BulkMatching { count: bar.total, entity_name: bar.entity };
            (bar.entity, t.bulk_matching(matching).to_string())
        }
        Work::Create(create) => (create.entity, create.matching.to_owned()),
    };
    let sel = js::Selection { form, count, clear };
    html! {
        <div
            id={ids::ROWS}
            class={Rows}
            on:connect={js::drawn(sel, js::Count {
                matching: &matching,
                entity,
                selected: t.js().bulk_selected(),
                preview: t.bulk_preview(),
                previewing: t.js().bulk_preview_selected(),
                drafts: t.item_list_remove_drafts_from_selected(),
                removing: t.js().item_list_remove_drafts_from_count(),
            })}
            on:change={js::changed(event, sel)}
            on:reset={js::cleared(event, sel)}
        >
            if let Work::Preview(bar) = &bar {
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
                            <button type="submit" class={small::outline()} name={f.mode} value="ids" data-checked="preview">
                                {t.bulk_preview()}
                            </button>
                            <button type="submit" class={small::outline()} name={f.mode} value="filter">
                                if bar.total == 0 {
                                    {t.bulk_preview_matching()}
                                } else {
                                    {t.bulk_preview_all(bar.total)}
                                }
                            </button>
                            {&more}
                            <button ref={clear} type="reset" class={small::ghost()}>{t.bulk_clear_selection()}</button>
                        </div>
                    })}
                </form>
            } else if let Work::Create(create) = &bar {
                <form ref={form} id={ids::BULK} class={Bar} method="post" action={create.action} aria-label={create.entity}>
                    <output ref={count} class={Count}>{&matching}</output>
                    <div class={Actions}>
                        <button type="submit" class={small::primary()} data-checked>{create.submit}</button>
                        <button ref={clear} type="reset" class={small::ghost()}>{t.bulk_clear_selection()}</button>
                    </div>
                </form>
            }
            {children}
        </div>
    }
}

/// The select-all box in a list's head, in the bulk form. Without JavaScript it is hidden (it
/// could do nothing); the bar's script shows it.
#[component(css = BulkRows)]
pub fn SelectAll(p: Pilot) -> impl Render {
    let f = BulkInput::FIELDS;
    html! {
        <input type="checkbox" class={Box} name={f.all} form={ids::BULK} aria-label={p.bulk_select_all()} hidden>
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

/// A row's box in a `Create` bar's form, named for its record, and checked when the form came back so.
#[component(css = BulkRows)]
pub fn PickRow<'a>(id: &'a str, label: &'a str, checked: bool) -> impl Render {
    let f = BulkInput::FIELDS;
    html! {
        <input type="checkbox" class={Box} name={f.ids} value={id} form={ids::BULK} aria-label={label} checked={checked}>
    }
}
