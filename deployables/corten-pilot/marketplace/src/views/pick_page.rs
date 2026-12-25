//! The same form carries counts through searches, view changes and package disclosure.
use corten::prelude::*;
use corten_ui::PrintButton;
use platform::ui::{
    button::{Button, ButtonSize, ButtonVariant},
    input::Input,
    missing_picture::MissingPicture,
    progress::{Progress, ProgressSize, ProgressTone},
    table::{CellLabel, Table, TableLayout},
};

use super::product_picture;
use crate::{
    app::url,
    picks::{List, PickInput, Ready, Row, Screen},
    text::{Pilot, pilot},
};

#[derive(Id)]
pub struct PickListId;

#[component(css, js)]
pub fn PickPage<'a>(t: Pilot, input: &'a PickInput, screen: &'a Screen) -> impl Patch {
    let notice = match screen {
        Screen::Refused(message) => message.as_str(),
        Screen::List(list) => list.notice.as_deref().unwrap_or_default(),
        _ => "",
    };
    html! {
        <section id={PickListId} class={Page}>
            <div class={Tools}><a href={url::SaleShipments::default()}>{t.picks_back()}</a></div>
            <h1 class={Title}>{t.picks_title()}</h1>
            <PickNotice message={notice} />
            match screen {
                Screen::Preparing{delay,attempt} => {
                    <p role="status">{t.picks_preparing()}</p>
                    <form
                        method="post"
                        action={url::PickList}
                        data-patch
                        on:connect={js::retry(target,signal,&delay.to_string())}
                    >
                        for id in &input.order { <input type="hidden" name={PickInput::FIELDS.order} value={id}> }
                        if let Some(cursor) = &input.more { <input type="hidden" name={PickInput::FIELDS.more} value={cursor}> }
                        <input type="hidden" name={PickInput::FIELDS.retry} value={attempt.to_string()}>
                        <button class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}} type="submit">
                            {t.picks_retry()}
                        </button>
                    </form>
                }
                Screen::Refused(_) => { <Draft t={t} input={input} /> }
                Screen::Ready(page,can_support) => { <Choose t={t} page={page} input={input} can_support={*can_support} /> }
                Screen::List(list) => { <Work t={t} list={list} input={input} /> }
                Screen::Unavailable(message) => {
                    <div role="alert" class={Warning}>{message}</div>
                    <a href={url::PickList}>{t.picks_retry()}</a>
                }
            }
        </section>
    }
}

#[derive(Id)]
struct PickNoticeId;

#[component(css = PickPage)]
pub fn PickNotice<'a>(message: &'a str) -> impl Patch {
    html! {
        <div id={PickNoticeId} role="alert">
            if !message.is_empty() { <p class={Warning}>{message}</p> }
        </div>
    }
}

#[component(css = PickPage)]
fn Draft<'a>(t: Pilot, input: &'a PickInput) -> impl Render {
    let f = PickInput::FIELDS;
    html! {
        if !input.order.is_empty() {
            <form method="post" action={url::PickList} data-patch class={Panel}>
                for id in &input.order { <input type="hidden" name={f.order} value={id}> }
                <input type="hidden" name={f.query} value={&input.query}>
                <input type="hidden" name={f.view} value={&input.view}>
                <input type="hidden" name={f.sort} value={&input.sort}>
                <input type="hidden" name={f.applied_sort} value={&input.applied_sort}>
                <input type="hidden" name={f.applied_query} value={input.shown_query()}>
                <input type="hidden" name={f.applied_view} value={input.shown_view()}>
                <input type="hidden" name={f.applied} value="1">
                <input type="hidden" name={f.detail} value={&input.detail}>
                if let Some(revision) = &input.revision { <input type="hidden" name={f.revision} value={revision}> }
                if let Some(replace) = &input.replace { <input type="hidden" name={f.replace} value={replace}> }
                if let Some(start) = input.start { <input type="hidden" name={f.start} value={start.to_string()}> }
                if !input.row.is_empty() { <h2>{t.picks_draft()}</h2> }
                for (index,id) in input.row.iter().enumerate() {
                    <input type="hidden" name={f.row} value={id}>
                    if let Some(label) = input.label.get(index) {
                        <strong>{label}</strong>
                        <input type="hidden" name={f.label} value={label}>
                    }
                    <div class={CountsLine}>
                        <label>
                            {t.picks_picked()}
                            <input
                                class={Input {}}
                                type="number"
                                min="0"
                                required
                                name={f.picked}
                                aria-label={t.picks_for_item(pilot::PicksForItem{field:t.picks_picked(),item:input.label.get(index).map_or(t.picks_card(),String::as_str)}).to_string()}
                                value={input.picked.get(index).map_or("",String::as_str)}
                            >
                        </label>
                        <label>
                            {t.picks_missing()}
                            <input
                                class={Input {}}
                                type="number"
                                min="0"
                                required
                                name={f.missing}
                                aria-label={t.picks_for_item(pilot::PicksForItem{field:t.picks_missing(),item:input.label.get(index).map_or(t.picks_card(),String::as_str)}).to_string()}
                                value={input.missing.get(index).map_or("",String::as_str)}
                            >
                        </label>
                    </div>
                }
                <button type="submit" class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}>
                    {t.picks_retry()}
                </button>
            </form>
        }
        <a href={url::PickList}>{t.picks_change()}</a>
    }
}

fn support_draft(t: Pilot, reference: &str) -> Option<String> {
    support_mailto(reference, &t.picks_mail_subject(reference).to_string())
}

/// A draft email to the configured support address about one order, or none when the reference
/// could not be a channel order's.
pub(crate) fn support_mailto(reference: &str, subject: &str) -> Option<String> {
    if reference.is_empty()
        || reference.len() > 128
        || !reference.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
    {
        return None;
    }
    let subject = crate::api::segment(subject);
    let contact: serde_json::Value = serde_json::from_str(include_str!("../../support-contact.json")).ok()?;
    let address = contact["address"].as_str()?;
    Some(format!("mailto:{address}?subject={subject}"))
}

#[component(css = PickPage)]
fn Choose<'a>(t: Pilot, page: &'a Ready, input: &'a PickInput, can_support: bool) -> impl Render {
    let f = PickInput::FIELDS;
    html! {
        if input.order.is_empty() && !page.resume.is_empty() {
            <section class={Panel}>
                <h2>{t.picks_saved()}</h2>
                for saved in &page.resume {
                    <form method="post" action={url::PickList} data-patch class={Tools}>
                        for id in &saved.record_ids { <input type="hidden" name={f.order} value={id}> }
                        <div class={Field}>
                            <strong>{orders_named(t, &saved.references)}</strong>
                            if saved.references.len() > 2 {
                                <details>
                                    <summary>{t.picks_saved_all()}</summary>
                                    <ul class={References}>
                                        for reference in &saved.references { <li>{t.picks_order(reference)}</li> }
                                    </ul>
                                </details>
                            }
                        </div>
                        <button type="submit" class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}>
                            {t.picks_resume()}
                        </button>
                    </form>
                }
            </section>
        }
        <form method="post" action={url::PickList} data-patch class={Panel}>
            <h2>{t.picks_ready_summary(pilot::PicksReadySummary{orders:page.order_count,units:page.quantity})}</h2>
            if !input.order.is_empty() {
                <p>{t.picks_summary(pilot::PicksSummary{label:t.picks_selected(),value:input.order.len()})}</p>
                for id in &input.order { <input type="hidden" name={f.order} value={id}> }
            }
            if page.items.is_empty() {
                <p>{t.picks_empty()}</p>
            } else {
                <p class={Muted}>{t.picks_hint()}</p>
                for order in &page.items {
                    <label class={Choice}>
                        <input type="checkbox" name={f.order} value={&order.record_id} checked>
                        <span>{t.picks_order(&order.external_order_reference)}</span>
                        <strong>{t.picks_summary(pilot::PicksSummary{label:t.picks_units(),value:order.quantity})}</strong>
                    </label>
                }
            }
            <div class={Tools}>
                if !page.items.is_empty() || !input.order.is_empty() {
                    <button class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}} type="submit">
                        {t.picks_start()}
                    </button>
                }
                if let Some(next) = &page.next_cursor {
                    <button
                        type="submit"
                        class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                        name={f.more}
                        value={next}
                    >
                        {t.picks_more()}
                    </button>
                }
            </div>
        </form>
        if page.needs_owner { <p class={Warning}>{t.picks_needs_owner()}</p> }
        if !page.blocked.is_empty() {
            <section class={Panel}>
                <h2>{t.picks_summary(pilot::PicksSummary{label:t.picks_fix(),value:page.blocked_count})}</h2>
                for block in &page.blocked {
                    <div class={Warning}>
                        <strong>{t.picks_order(&block.external_order_reference)}</strong>
                        if let Some(item) = &block.item_title { <p>{item}</p> }
                        if block.contact_support {
                            <p>{&block.reason}</p>
                            if let Some(draft) = can_support.then(||support_draft(t,&block.external_order_reference)).flatten() {
                                <a href={&draft}>{t.picks_support(&block.external_order_reference)}</a>
                            } else {
                                <p>{t.picks_ask_owner()}</p>
                            }
                        } else {
                            <p>{t.picks_recovery(pilot::PicksRecovery{reason:&block.reason,action:&block.next_action})}</p>
                        }
                    </div>
                }
            </section>
        }
    }
}

/// The orders of a saved list, named as a seller knows them: the first two, then how many more.
fn orders_named(t: Pilot, references: &[String]) -> String {
    match references {
        [] => String::new(),
        [first] => t.picks_order(first).to_string(),
        [first, second] => t.picks_saved_pair(pilot::PicksSavedPair { first, second }).to_string(),
        [first, second, rest @ ..] => t.picks_saved_more(pilot::PicksSavedMore { first, second, count: rest.len() }).to_string(),
    }
}

fn matches(row: &Row, query: &str) -> bool {
    query.is_empty()
        || [&row.bin, &row.location_code, &row.item_title, &row.sku, &row.condition]
            .into_iter()
            .chain(row.set_name.iter())
            .chain(row.number.iter())
            .chain(row.printing.iter())
            .chain(row.language.iter())
            .chain(row.order_references.iter())
            .any(|text| text.to_lowercase().contains(query))
}

#[derive(Id)]
struct PickFormId;

/// The rows one page of the list shows. A page, and what its form posts, stay small on any list.
const PAGE: usize = 100;

#[component(css = PickPage,js=PickPage)]
fn Work<'a>(t: Pilot, list: &'a List, input: &'a PickInput) -> impl Render {
    let f = PickInput::FIELDS;
    let printing = input.detail == "all";
    let pictures = input.shown_view() == "pictures";
    let query = input.shown_query().trim().to_lowercase();
    let tone = match list.status.as_str() {
        "blocked" | "short" => ProgressTone::Warning,
        "picked" => ProgressTone::Success,
        _ => ProgressTone::Primary,
    };
    let progress = match list.remaining_quantity {
        0 if list.shortage_quantity > 0 => t.picks_done_short(&list.shortage_quantity.to_string()).to_string(),
        0 if list.status == "blocked" => t.picks_review().to_owned(),
        0 => t.picks_done().to_owned(),
        left => t.picks_left(&left.to_string()).to_string(),
    };
    let matching: Vec<&Row> = list.rows.iter().filter(|row| printing || matches(row, &query)).collect();
    let last = matching.len().saturating_sub(1) / PAGE * PAGE;
    // A newly asked-for search or sort starts at its first page.
    let searched = input.apply.is_some() && input.applied.is_some() && input.applied_query != input.query;
    let first = if searched || input.changes_sort() { None } else { input.start };
    let sort = input.chosen_sort(list);
    let start = if printing { 0 } else { (input.turn.or(first).unwrap_or_default() / PAGE * PAGE).min(last) };
    let end = if printing { matching.len() } else { (start + PAGE).min(matching.len()) };
    let total = matching.len();
    let shown: Vec<&Row> = matching[start..end].to_vec();
    // After a 409 the page waits for the picker's next change rather than sending counts typed
    // before they saw the latest ones.
    let hold = if list.conflict { "hold" } else { "save" };
    html! {
        <div class={Panel}>
            <div class={Summary}>
                <span>{t.picks_summary(pilot::PicksSummary{label:t.picks_orders(),value:list.order_count})}</span>
                <span>{t.picks_summary(pilot::PicksSummary{label:t.picks_packages(),value:list.package_count})}</span>
                <strong>
                    {t.picks_progress_summary(pilot::PicksProgressSummary{picked:list.picked_quantity,total:list.quantity})}
                </strong>
                <strong>{t.picks_summary(pilot::PicksSummary{label:t.picks_missing(),value:list.shortage_quantity})}</strong>
                if list.blocked_count > 0 {
                    <strong>{t.picks_summary(pilot::PicksSummary{label:t.picks_fix(),value:list.blocked_count})}</strong>
                }
            </div>
            <strong>{&list.next_action}</strong>
            if list.replaces_saved && list.can_update {
                <div class={Warning}>
                    <p>{t.picks_replaces()}</p>
                    <a href={url::PickList}>{t.picks_see_saved()}</a>
                </div>
            }
        </div>
        <form
            id={PickFormId}
            method="post"
            action={url::PickList}
            data-patch
            class={Page}
            on:connect={js::autosave(target,signal,hold,f.row,f.label,f.picked,f.missing)}
        >
            if list.can_update {
                <input type="hidden" name={f.revision} value={&list.revision}>
                if list.replaces_saved { <input type="hidden" name={f.replace} value="1"> }
            }
            for id in &input.order { <input type="hidden" name={f.order} value={id}> }
            if !printing { <input type="hidden" name={f.start} value={start.to_string()}> }
            <input type="hidden" name={f.applied_query} value={input.shown_query()}>
            <input type="hidden" name={f.applied_view} value={input.shown_view()}>
            <input type="hidden" name={f.applied_sort} value={&list.sort}>
            <input type="hidden" name={f.applied} value="1">
            <div class={Tools}>
                <label class={Field}>
                    {t.picks_search()}
                    <input type="search" class={Input {}} name={f.query} value={&input.query}>
                </label>
                <label class={Field}>
                    {t.picks_view()}
                    <select class={Input {}} name={f.view}>
                        <option value="table" selected={input.view != "pictures"}>{t.picks_table()}</option>
                        <option value="pictures" selected={input.view == "pictures"}>{t.picks_pictures()}</option>
                    </select>
                </label>
                if !list.sort.is_empty() {
                    <label class={Field}>
                        {t.picks_sort()}
                        <select class={Input {}} name={f.sort}>
                            <option value="set" selected={sort != "name"}>{t.picks_sort_set()}</option>
                            <option value="name" selected={sort == "name"}>{t.picks_sort_name()}</option>
                        </select>
                    </label>
                }
                <button
                    class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                    type="submit"
                    name={f.apply}
                    value="1"
                >
                    {t.picks_update()}
                </button>
                if printing {
                    <PrintButton class={Print} label={t.picks_print()} />
                } else {
                    <button
                        class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                        type="submit"
                        name={f.detail}
                        value="all"
                    >
                        {t.picks_print_view()}
                    </button>
                }
            </div>
            <p class={Help}>{if list.can_update { t.picks_session() } else {t.picks_read_only()}}</p>
            if total == 0 { <p role="status">{t.picks_none()}</p> }
            if printing {
                <Sheet t={t} rows={&shown} />
            } else if pictures {
                <div class={Pictures}>
                    for row in &shown {
                        <article class={Panel}>
                            <div class={Photo}><Picture row={row} /></div>
                            <strong>{t.picks_shelf(pilot::PicksShelf{location:&row.location_code,bin:&row.bin})}</strong>
                            <Identity t={t} row={row} />
                            <strong>{t.picks_summary(pilot::PicksSummary{label:t.picks_needed(),value:row.quantity})}</strong>
                            <Counts t={t} row={row} can_update={list.can_update} />
                        </article>
                    }
                </div>
            } else {
                <Table layout={TableLayout::Stack}>
                    <table>
                        <thead>
                            <tr>
                                <th scope="col">{t.picks_bin()}</th>
                                <th scope="col">{t.picks_card()}</th>
                                <th scope="col">{t.picks_needed()}</th>
                                <th scope="col">{t.picks_progress()}</th>
                            </tr>
                        </thead>
                        <tbody>
                            for row in &shown {
                                <tr>
                                    <th scope="row">
                                        {t.picks_shelf(pilot::PicksShelf{location:&row.location_code,bin:&row.bin})}
                                    </th>
                                    <td>
                                        <div class={Thumb}><Picture row={row} /></div>
                                        <Identity t={t} row={row} />
                                    </td>
                                    <td>
                                        <CellLabel>{t.picks_needed()}</CellLabel>
                                        {row.quantity}
                                    </td>
                                    <td><Counts t={t} row={row} can_update={list.can_update} /></td>
                                </tr>
                            }
                        </tbody>
                    </table>
                </Table>
            }
            if !printing && total > PAGE {
                <div class={Tools}>
                    <span>
                        {t.picks_showing(pilot::PicksShowing{from:start + 1,to:end,total})}
                    </span>
                    if start > 0 {
                        <button
                            class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                            type="submit"
                            name={f.turn}
                            value={(start - PAGE).to_string()}
                        >
                            {t.picks_previous()}
                        </button>
                    }
                    if end < total {
                        <button
                            class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                            type="submit"
                            name={f.turn}
                            value={end.to_string()}
                        >
                            {t.picks_next()}
                        </button>
                    }
                </div>
            }
            <div class={Tools}>
                if list.can_update {
                    <button
                        class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                        type="submit"
                        name={f.apply}
                        value="1"
                        on:connect={js::conceal(target)}
                    >
                        {t.picks_update()}
                    </button>
                } else {
                    <button
                        class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                        type="submit"
                        name={f.apply}
                        value="1"
                    >
                        {t.picks_update()}
                    </button>
                }
                <a href={url::PickList}>{t.picks_change()}</a>
            </div>
            <div class={Footer}>
                <strong role="status">{progress}</strong>
                <progress
                    class={Progress {size:ProgressSize::Md,tone}}
                    max={list.quantity}
                    value={list.quantity.saturating_sub(list.remaining_quantity)}
                    aria-label={t.picks_progress()}
                ></progress>
                if list.can_update { <span class={Saving} aria-hidden="true">{t.picks_saving()}</span> }
            </div>
        </form>
    }
}

/// The paper list: every row by shelf, a box to tick, and where each copy goes. No fields, so the
/// form posts the same few values however long the list is.
#[component(css = PickPage)]
fn Sheet<'a>(t: Pilot, rows: &'a [&'a Row]) -> impl Render {
    let shelves: Vec<(Option<String>, &Row)> = rows
        .iter()
        .enumerate()
        .map(|(index, row)| {
            let first = index == 0 || rows[index - 1].location_code != row.location_code || rows[index - 1].bin != row.bin;
            let shelf = t.picks_shelf(pilot::PicksShelf { location: &row.location_code, bin: &row.bin }).to_string();
            (first.then_some(shelf), *row)
        })
        .collect();
    html! {
        <Table layout={TableLayout::Stack}>
            <table class={Paper}>
                <thead>
                    <tr>
                        <th scope="col">{t.picks_picked()}</th>
                        <th scope="col">{t.picks_card()}</th>
                        <th scope="col">{t.picks_needed()}</th>
                    </tr>
                </thead>
                <tbody>
                    for (shelf, row) in &shelves {
                        if let Some(shelf) = shelf {
                            <tr><th scope="colgroup" colspan="3">{shelf}</th></tr>
                        }
                        <tr>
                            <td><span class={Tick}></span></td>
                            <td><Identity t={t} row={row} /></td>
                            <td>
                                <CellLabel>{t.picks_needed()}</CellLabel>
                                {row.quantity}
                            </td>
                        </tr>
                    }
                </tbody>
            </table>
        </Table>
    }
}

/// A row's picture, beside the words that name it, or the space where one is missing.
#[component(css = PickPage)]
fn Picture<'a>(row: &'a Row) -> impl Render {
    html! {
        match product_picture(row.image_url.as_deref()) {
            Some(src) => { <img src={&src} alt="" loading="lazy"> }
            None => { <MissingPicture caption={None} /> }
        }
    }
}

/// Which card it is, in the order a seller looks for it: `Fossil · #2/62 · Near Mint · Holofoil ·
/// English`. A detail that is not known, or that the item does not have, is left out, as is a number
/// the title already ends with.
pub(crate) fn card_details(
    t: Pilot,
    title: &str,
    set_name: Option<&str>,
    number: Option<&str>,
    others: [Option<&str>; 3],
) -> Option<String> {
    let known = |detail: Option<&str>| detail.filter(|detail| !detail.is_empty()).map(str::to_owned);
    let last = title.split_whitespace().next_back().unwrap_or_default().trim_start_matches('#').trim_end_matches(')');
    let titled = |number: &str| last.strip_prefix(number).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
    let number = number.filter(|number| !titled(number));
    [known(set_name), known(number).map(|number| t.picks_number(&number).to_string())]
        .into_iter()
        .chain(others.map(known))
        .flatten()
        .reduce(|first, second| t.picks_variant(pilot::PicksVariant { first: &first, second: &second }).to_string())
}

#[component(css = PickPage)]
fn Identity<'a>(t: Pilot, row: &'a Row) -> impl Render {
    let details = card_details(
        t,
        &row.item_title,
        row.set_name.as_deref(),
        row.number.as_deref(),
        [Some(&row.condition), row.printing.as_deref(), row.language.as_deref()],
    );
    html! {
        <div class={Field}>
            <strong>{&row.item_title}</strong>
            if let Some(details) = details { <span>{details}</span> }
            if !row.sku.is_empty() { <span class={Muted}>{t.picks_sku(&row.sku)}</span> }
            if row.unlinked { <span class={Muted}>{t.picks_unlinked()}</span> }
            if let Some(block) = &row.blocker {
                <div class={Warning}>
                    <strong>{&block.reason}</strong>
                    <p>{&block.next_action}</p>
                </div>
            }
            for allocation in &row.allocations {
                <span>
                    {t.picks_allocation(pilot::PicksAllocation{order:&allocation.external_order_reference,package:allocation.package_number,quantity:allocation.quantity})}
                </span>
            }
        </div>
    }
}

#[component(css = PickPage, js = PickPage)]
fn Counts<'a>(t: Pilot, row: &'a Row, can_update: bool) -> impl Render {
    let f = PickInput::FIELDS;
    let (picked, missing, warning) = refs();
    let item = if row.sku.is_empty() {
        row.item_title.clone()
    } else {
        t.picks_variant(pilot::PicksVariant { first: &row.item_title, second: &row.sku }).to_string()
    };
    html! {
        <div class={Field}>
            <input type="hidden" name={f.row} value={&row.row_id}>
            <input type="hidden" name={f.label} value={&item}>
            <div class={CountsLine}>
                <label class={Field}>
                    {t.picks_picked()}
                    <input
                        ref={picked}
                        id={&format!("picked-{}", row.row_id)}
                        readonly={!can_update}
                        class={Input {}}
                        type="number"
                        name={f.picked}
                        aria-label={t.picks_for_item(pilot::PicksForItem{field:t.picks_picked(),item:&item}).to_string()}
                        value={row.picked_quantity.to_string()}
                        min="0"
                        max={row.quantity.to_string()}
                        required
                        on:input={js::check(picked,missing,warning)}
                    >
                </label>
                <label class={Field}>
                    {t.picks_missing()}
                    <input
                        ref={missing}
                        id={&format!("missing-{}", row.row_id)}
                        readonly={!can_update}
                        class={Input {}}
                        type="number"
                        name={f.missing}
                        aria-label={t.picks_for_item(pilot::PicksForItem{field:t.picks_missing(),item:&item}).to_string()}
                        value={row.shortage_quantity.to_string()}
                        min={row.refused_quantity.to_string()}
                        max={row.quantity.to_string()}
                        required
                        on:input={js::check(picked,missing,warning)}
                    >
                </label>
            </div>
            <div class={Warning} ref={warning} role="alert" hidden>{t.picks_over()}</div>
            if can_update {
                <button
                    type="button"
                    hidden
                    class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                    on:connect={js::reveal(target)}
                    on:click={js::complete(picked,missing,warning)}
                >
                    {t.picks_all()}
                </button>
            }
            if let Some(shortage) = &row.shortage {
                <div class={Warning}>
                    <strong>{&shortage.reason}</strong>
                    <p>{&shortage.next_action}</p>
                </div>
            }
        </div>
    }
}

#[cfg(test)]
mod tests {
    use super::{Pilot, card_details};
    use corten::i18n::Messages as _;

    #[test]
    fn a_number_the_title_ends_with_is_not_repeated() {
        let details =
            |title: &str, number: &str| card_details(Pilot::for_locale("en"), title, Some("Fossil"), Some(number), [None; 3]);
        assert_eq!(details("Articuno #2/62", "2/62").as_deref(), Some("Fossil"));
        assert_eq!(details("Articuno 2/62", "2").as_deref(), Some("Fossil"));
        assert_eq!(details("Luffy (ルフィ OP01-003)", "OP01-003").as_deref(), Some("Fossil"));
        assert_eq!(details("Articuno 12/62", "2/62").as_deref(), Some("Fossil · #2/62"));
        assert_eq!(details("Articuno", "2/62").as_deref(), Some("Fossil · #2/62"));
    }
}
