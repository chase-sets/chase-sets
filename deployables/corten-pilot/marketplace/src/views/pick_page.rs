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
    text::Pilot,
};

#[derive(Id)]
pub struct PickListId;

#[component(css, js)]
pub fn PickPage<'a>(t: Pilot, input: &'a PickInput, screen: &'a Screen) -> impl Patch {
    html! {
        <section id={PickListId} class={Page}>
            <div class={Tools}><a href={url::SaleShipments::default()}>{t.picks_back()}</a></div>
            <h1 class={Title}>{t.picks_title()}</h1>
            match screen {
                Screen::Preparing => {
                    <p role="status">{t.picks_preparing()}</p>
                    if let Some(cursor) = &input.more {
                        <form method="post" action={url::PickList} data-patch on:connect={js::retry(target, signal)}>
                            for id in &input.order { <input type="hidden" name={PickInput::FIELDS.order} value={id}> }
                            <input type="hidden" name={PickInput::FIELDS.more} value={cursor}>
                            <button class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}} type="submit">
                                {t.picks_retry()}
                            </button>
                        </form>
                    } else {
                        <form method="get" action={url::PickList} on:connect={js::retry(target, signal)}>
                            <button class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}} type="submit">
                                {t.picks_retry()}
                            </button>
                        </form>
                    }
                }
                Screen::Ready(page) => { <Choose t={t} page={page} input={input} /> }
                Screen::List(list) => { <Work t={t} list={list} input={input} /> }
                Screen::Unavailable(message) => {
                    <div role="alert" class={Warning}>{message}</div>
                    <a href={url::PickList}>{t.picks_refresh()}</a>
                }
            }
        </section>
    }
}

#[component(css = PickPage)]
fn Choose<'a>(t: Pilot, page: &'a Ready, input: &'a PickInput) -> impl Render {
    let f = PickInput::FIELDS;
    html! {
        <form method="post" action={url::PickList} data-patch class={Panel}>
            <h2>{t.picks_ready()}": "{page.order_count}" · "{t.picks_units()}": "{page.quantity}</h2>
            if !input.order.is_empty() {
                <p>{t.picks_selected()}": "{input.order.len()}</p>
                for id in &input.order { <input type="hidden" name={f.order} value={id}> }
            }
            if page.items.is_empty() {
                <p>{t.picks_empty()}</p>
            } else {
                <p class={Muted}>{t.picks_hint()}</p>
                for order in &page.items {
                    <label class={Choice}>
                        <input type="checkbox" name={f.order} value={&order.record_id} checked>
                        <span>{t.picks_order()}" "{&order.external_order_reference}</span>
                        <strong>{t.picks_units()}": "{order.quantity}</strong>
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
        if !page.blocked.is_empty() {
            <section class={Panel}>
                <h2>{t.picks_fix()}": "{page.blocked_count}</h2>
                for block in &page.blocked {
                    <div class={Warning}>
                        <strong>{t.picks_order()}" "{&block.external_order_reference}</strong>
                        if let Some(item) = &block.item_title { <p>{item}</p> }
                        <p>{&block.reason}" "{&block.next_action}</p>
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
            .any(|text| text.to_lowercase().contains(query))
}

#[component(css = PickPage)]
fn Work<'a>(t: Pilot, list: &'a List, input: &'a PickInput) -> impl Render {
    let f = PickInput::FIELDS;
    let pictures = input.view == "pictures";
    let query = input.query.trim().to_lowercase();
    let printing = input.detail == "all";
    let (visible, hidden): (Vec<_>, Vec<_>) = list.rows.iter().partition(|row| printing || matches(row, &query));
    html! {
        <div class={Panel} role="status">
            <div class={Summary}>
                <span>{t.picks_orders()}": "{list.order_count}</span>
                <span>{t.picks_packages()}": "{list.package_count}</span>
                <strong>{t.picks_picked()}": "{list.picked_quantity}" / "{list.quantity}</strong>
                <strong>{t.picks_missing()}": "{list.shortage_quantity}</strong>
                if list.blocked_count > 0 { <strong>{t.picks_fix()}": "{list.blocked_count}</strong> }
            </div>
            <progress
                class={Progress {size:ProgressSize::Md,tone:ProgressTone::Primary}}
                max={list.quantity}
                value={list.picked_quantity}
                aria-label={t.picks_progress()}
            ></progress>
            <strong>{&list.next_action}</strong>
        </div>
        <form method="post" action={url::PickList} data-patch class={Page}>
            for id in &input.order { <input type="hidden" name={f.order} value={id}> }
            <div class={Tools}>
                <label class={Field}>
                    {t.picks_search()}
                    <input type="search" class={Input {}} name={f.query} value={if printing { "" } else { &input.query }}>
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
            <p class={Help}>{t.picks_session()}</p>
            if visible.is_empty() { <p role="status">{t.picks_none()}</p> }
            for row in hidden {
                <input type="hidden" name={f.row} value={&row.row_id}>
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
                                alt={&row.item_title}
                                loading="lazy"
                            >
                            <strong>{&row.location_code}" · "{&row.bin}</strong>
                            <Identity t={t} row={row} />
                            <strong>{t.picks_needed()}": "{row.quantity}</strong>
                            <Counts t={t} row={row} />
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
                                    <th scope="row">{&row.location_code}" · "{&row.bin}</th>
                                    <td><Identity t={t} row={row} /></td>
                                    <td>
                                        <CellLabel>{t.picks_needed()}</CellLabel>
                                        {row.quantity}
                                    </td>
                                    <td><Counts t={t} row={row} /></td>
                                </tr>
                            }
                        </tbody>
                    </table>
                </Table>
            }
            <div class={Tools}>
                <button class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}} type="submit">
                    {t.picks_update()}
                </button>
                <a href={url::PickList}>{t.picks_change()}</a>
            </div>
        </form>
    }
}

#[component(css = PickPage)]
fn Identity<'a>(t: Pilot, row: &'a Row) -> impl Render {
    let f = PickInput::FIELDS;
    html! {
        <div class={Field}>
            <strong>{&row.item_title}</strong>
            <span>
                {&row.condition}
                if let Some(printing) = &row.printing { " · "{printing} }
                if let Some(language) = &row.language { " · "{language} }
            </span>
            <span class={Muted}>{t.picks_sku()}" "{&row.sku}</span>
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
                        {t.picks_order()}" "{&allocation.external_order_reference}" · "{t.picks_package()}" "
                        {allocation.package_number}" · "{allocation.quantity}
                    </span>
                }
            }
        </div>
    }
}

#[component(css = PickPage)]
fn Counts<'a>(t: Pilot, row: &'a Row) -> impl Render {
    let f = PickInput::FIELDS;
    html! {
        <div class={Field}>
            <input type="hidden" name={f.row} value={&row.row_id}>
            <div class={CountsLine}>
                <label class={Field}>
                    {t.picks_picked()}
                    <input
                        class={Input {}}
                        type="number"
                        name={f.picked}
                        value={row.picked_quantity.to_string()}
                        min="0"
                        max={row.quantity.to_string()}
                        required
                    >
                </label>
                <label class={Field}>
                    {t.picks_missing()}
                    <input
                        class={Input {}}
                        type="number"
                        name={f.missing}
                        value={row.shortage_quantity.to_string()}
                        min={row.refused_quantity.to_string()}
                        max={row.quantity.to_string()}
                        required
                    >
                </label>
            </div>
            if let Some(shortage) = &row.shortage {
                <div class={Warning}>
                    <strong>{&shortage.reason}</strong>
                    <p>{&shortage.next_action}</p>
                </div>
            }
        </div>
    }
}
