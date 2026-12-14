//! The same form carries counts through searches, view changes and package disclosure.
use corten::prelude::*;
use corten_ui::PrintButton;
use platform::ui::{
    button::{Button, ButtonSize, ButtonVariant},
    input::Input,
    progress::{Progress, ProgressSize, ProgressTone},
    table::{CellLabel, Table, TableLayout},
};

use super::{DEFAULT_PRODUCT_IMAGE, on_marketplace};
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
                <input type="hidden" name={f.detail} value={&input.detail}>
                if let Some(revision) = &input.revision { <input type="hidden" name={f.revision} value={revision}> }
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
    if reference.is_empty()
        || reference.len() > 128
        || !reference.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
    {
        return None;
    }
    let subject = crate::api::segment(&t.picks_mail_subject(reference).to_string());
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
                        <strong>
                            {t.picks_summary(pilot::PicksSummary{label:t.picks_orders(),value:saved.record_ids.len()})}
                        </strong>
                        if let Some(reference) = saved.references.first() { <span>{t.picks_order(reference)}</span> }
                        <button type="submit" class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}>
                            {t.picks_resume()}
                        </button>
                        <button
                            name={f.detail}
                            value="all"
                            type="submit"
                            class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                        >
                            {t.picks_handoff()}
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

fn matches(row: &Row, query: &str) -> bool {
    query.is_empty()
        || [&row.bin, &row.location_code, &row.item_title, &row.sku, &row.condition]
            .into_iter()
            .chain(row.printing.iter())
            .chain(row.language.iter())
            .chain(row.order_references.iter())
            .any(|text| text.to_lowercase().contains(query))
}

#[component(css = PickPage,js=PickPage)]
fn Work<'a>(t: Pilot, list: &'a List, input: &'a PickInput) -> impl Render {
    let f = PickInput::FIELDS;
    let pictures = input.view == "pictures";
    let query = input.query.trim().to_lowercase();
    let printing = input.detail == "all";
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
    let (visible, hidden): (Vec<_>, Vec<_>) = list.rows.iter().partition(|row| printing || matches(row, &query));
    html! {
        <div class={Panel}>
            <strong role="status">{progress}</strong>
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
            <progress
                class={Progress {size:ProgressSize::Md,tone}}
                max={list.quantity}
                value={list.quantity.saturating_sub(list.remaining_quantity)}
                aria-label={t.picks_progress()}
            ></progress>
            <strong>{&list.next_action}</strong>
        </div>
        <form method="post" action={url::PickList} data-patch class={Page} on:connect={js::autosave(target,signal)}>
            if list.can_update { <input type="hidden" name={f.revision} value={&list.revision}> }
            for id in &input.order { <input type="hidden" name={f.order} value={id}> }
            <div class={Tools}>
                <label class={Field}>
                    {t.picks_search()}
                    <input type="search" class={Input {}} name={f.query} value={&input.query}>
                </label>
                <label class={Field}>
                    {t.picks_view()}
                    <select class={Input {}} name={f.view}>
                        <option value="table" selected={!pictures}>{t.picks_table()}</option>
                        <option value="pictures" selected={pictures}>{t.picks_pictures()}</option>
                    </select>
                </label>
                <button class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}} type="submit">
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
            if visible.is_empty() { <p role="status">{t.picks_none()}</p> }
            for row in hidden {
                <input type="hidden" name={f.row} value={&row.row_id}>
                <input
                    type="hidden"
                    name={f.label}
                    value={t.picks_variant(pilot::PicksVariant{first:&row.item_title,second:&row.sku}).to_string()}
                >
                <input type="hidden" name={f.picked} value={row.picked_quantity.to_string()}>
                <input type="hidden" name={f.missing} value={row.shortage_quantity.to_string()}>
            }
            if pictures {
                <div class={Pictures}>
                    for row in visible {
                        <article class={Panel}>
                            <img
                                class={Photo}
                                src={&on_marketplace(row.image_url.as_deref().unwrap_or(DEFAULT_PRODUCT_IMAGE))}
                                alt=""
                                loading="lazy"
                            >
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
                            for row in visible {
                                <tr>
                                    <th scope="row">
                                        {t.picks_shelf(pilot::PicksShelf{location:&row.location_code,bin:&row.bin})}
                                    </th>
                                    <td><Identity t={t} row={row} /></td>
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
            <div class={Tools}>
                if list.can_update {
                    <button
                        class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                        type="submit"
                        on:connect={js::conceal(target)}
                    >
                        {t.picks_update()}
                    </button>
                    <span class={Saving} aria-hidden="true">{t.picks_saving()}</span>
                } else {
                    <button class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}} type="submit">
                        {t.picks_update()}
                    </button>
                }
                <a href={url::PickList}>{t.picks_change()}</a>
            </div>
        </form>
    }
}

#[component(css = PickPage)]
fn Identity<'a>(t: Pilot, row: &'a Row) -> impl Render {
    let variant = row
        .printing
        .iter()
        .chain(row.language.iter())
        .fold(row.condition.clone(), |first, second| t.picks_variant(pilot::PicksVariant { first, second }).to_string());
    let f = PickInput::FIELDS;
    html! {
        <div class={Field}>
            <strong>{&row.item_title}</strong>
            <span>{variant}</span>
            <span class={Muted}>{t.picks_sku(&row.sku)}</span>
            if let Some(block) = &row.blocker {
                <div class={Warning}>
                    <strong>{&block.reason}</strong>
                    <p>{&block.next_action}</p>
                </div>
            }
            if row.allocations.is_empty() {
                <button
                    type="submit"
                    class={Button {variant:ButtonVariant::Link,size:ButtonSize::Sm}}
                    name={f.detail}
                    value={&row.row_id}
                >
                    {t.picks_split()}
                </button>
            } else {
                for allocation in &row.allocations {
                    <span>
                        {t.picks_allocation(pilot::PicksAllocation{order:&allocation.external_order_reference,package:allocation.package_number,quantity:allocation.quantity})}
                    </span>
                }
            }
        </div>
    }
}

#[component(css = PickPage, js = PickPage)]
fn Counts<'a>(t: Pilot, row: &'a Row, can_update: bool) -> impl Render {
    let f = PickInput::FIELDS;
    let (picked, missing, warning) = refs();
    let item = t.picks_variant(pilot::PicksVariant { first: &row.item_title, second: &row.sku }).to_string();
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
