//! What a seller has in stock that is not for sale yet (see `unlisted_stock`): how many items are
//! priced and what they ask for, one button that puts them all on sale, and the items by list, with
//! a price to change on each. Everything is one form that posts to the page, so it works without
//! JavaScript; its list and page buttons keep the prices typed.
use corten::{
    i18n::{Currency, DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::{
    glyphs,
    ui::{
        button::{Button, ButtonSize, ButtonVariant},
        icon::Icon,
    },
};

use super::cart_item::options;
use crate::{
    api::{StockReview, StockReviewStatus, StockView, UnlistedItem},
    app::url,
    text::{Pilot, pilot},
    unlisted_stock::{Notice, PAGE, Place, StockForm, StockScreen},
};

#[derive(Id)]
pub struct UnlistedStockId;

fn view_name(p: Pilot, view: StockView) -> &'static str {
    match view {
        StockView::Ready => p.unlisted_stock_ready(),
        StockView::NeedsPrice => p.unlisted_stock_needs_price(),
        StockView::LeftOut => p.unlisted_stock_left_out(),
        StockView::CannotList => p.unlisted_stock_cannot_list(),
        StockView::Listed => p.unlisted_stock_listed(),
        StockView::NotListed => p.unlisted_stock_not_listed(),
    }
}

/// Why an item has no price or is not for sale; a code from later has general words.
fn reason(p: Pilot, code: &str) -> &'static str {
    match code {
        "no-market-price" => p.unlisted_stock_no_market_price(),
        "rules-set-no-price" => p.unlisted_stock_rules_set_no_price(),
        "shipping-measure-missing" => p.unlisted_stock_shipping_measure_missing(),
        "already-listed" => p.unlisted_stock_already_listed(),
        "out-of-stock" => p.unlisted_stock_out_of_stock(),
        "photos-required" => p.unlisted_stock_photos_required(),
        "certification-number-required" | "certification-number-invalid" => p.unlisted_stock_certification_number(),
        _ => p.unlisted_stock_unexpected(),
    }
}

fn money(p: Pilot, amount: &str, currency: Option<&str>) -> String {
    match (platform::money::decimal(amount), currency.and_then(|c| Currency::parse(c.trim()))) {
        (Some(decimal), Some(currency)) => p.money(decimal, currency).to_string(),
        _ => amount.to_owned(),
    }
}

#[component(css)]
pub fn UnlistedStockPage<'a>(p: Pilot, screen: &'a StockScreen) -> impl Patch {
    let unlisted = screen.stock.unlisted.items;
    let review = screen.stock.review.as_ref();
    let status = review.map(|review| review.status);
    html! {
        <section id={UnlistedStockId} class={Page}>
            <header class={Intro}>
                <a class={Back} href={url::Inventory::default()}>
                    <Icon glyph={glyphs::CHEVRON_LEFT} />
                    {p.unlisted_stock_back()}
                </a>
                <h1 class={Title}>{p.unlisted_stock_title()}</h1>
            </header>
            <div role="status">
                match screen.notice {
                    Some(Notice::Saved) => { <p class={Saved}>{p.unlisted_stock_saved()}</p> }
                    Some(Notice::Changed) => { <p class={Warning}>{p.unlisted_stock_changed()}</p> }
                    Some(Notice::Price) => { <p class={Warning}>{p.unlisted_stock_wrong_price()}</p> }
                    Some(Notice::Unconfirmed) => { <p class={Warning}>{p.unlisted_stock_unconfirmed()}</p> }
                    None => {}
                }
            </div>
            match (status, review) {
                (Some(StockReviewStatus::Pricing), Some(review)) => {
                    <Working
                        p={p}
                        title={p.unlisted_stock_pricing()}
                        done={review.views.total()}
                        total={unlisted}
                    />
                }
                (Some(StockReviewStatus::Listing), Some(review)) => {
                    <Working
                        p={p}
                        title={p.unlisted_stock_listing()}
                        done={review.views.listed.items + review.views.not_listed.items}
                        total={review.views.listed.items + review.views.not_listed.items + review.views.ready.items}
                    />
                }
                (Some(StockReviewStatus::Ready), Some(review)) => {
                    <Ready p={p} screen={screen} review={review} />
                }
                (Some(StockReviewStatus::Completed), Some(review)) => {
                    <div class={Summary}>
                        <h2 class={PartTitle}>{p.unlisted_stock_done(review.views.listed.items)}</h2>
                        <p><a href={url::SellerListings::default()}>{p.unlisted_stock_see_listings()}</a></p>
                    </div>
                    <Tabs p={p} screen={screen} review={review} />
                    <Rows p={p} screen={screen} />
                    <Pages p={p} screen={screen} review={review} />
                    if screen.manage {
                        <Start hint={p.unlisted_stock_more_hint()} label={p.unlisted_stock_start()} quiet={true} />
                    }
                }
                _ if unlisted == 0 => {
                    <p>{p.unlisted_stock_none()}</p>
                }
                _ => {
                    <div class={Summary}>
                        <h2 class={PartTitle}>{p.unlisted_stock_count(unlisted)}</h2>
                        if screen.manage {
                            <Start hint={p.unlisted_stock_start_hint()} label={p.unlisted_stock_start()} quiet={false} />
                        } else {
                            <p class={Muted}>{p.unlisted_stock_read_only()}</p>
                        }
                    </div>
                }
            }
        </section>
    }
}

/// Prices being worked out, or items being listed.
#[component(css = UnlistedStockPage)]
fn Working<'a>(p: Pilot, title: &'a str, done: u64, total: u64) -> impl Render {
    html! {
        <div class={Summary}>
            <h2 class={PartTitle}>{title}</h2>
            if done > 0 && done <= total {
                <p>{p.unlisted_stock_progress(pilot::UnlistedStockProgress { done: p.number(done), total: p.number(total) })}</p>
            }
            <p class={Muted}>{p.unlisted_stock_leave()}</p>
        </div>
    }
}

/// Work out prices for everything not for sale.
#[component(css = UnlistedStockPage)]
fn Start<'a>(hint: &'a str, label: &'a str, quiet: bool) -> impl Render {
    let variant = if quiet { ButtonVariant::Outline } else { ButtonVariant::Primary };
    html! {
        <form class={Again} method="post" action={url::UnlistedStock::default()} data-patch>
            <input type="hidden" name={StockForm::FIELDS.intent} value="start">
            <p class={Muted}>{hint}</p>
            <button type="submit" class={Button { variant, size: ButtonSize::Md }}>{label}</button>
        </form>
    }
}

/// The priced review: the totals and the one button, then the items by list.
#[component(css = UnlistedStockPage)]
fn Ready<'a>(p: Pilot, screen: &'a StockScreen, review: &'a StockReview) -> impl Render {
    let f = StockForm::FIELDS;
    let ready = review.views.ready.items;
    let asking: Vec<String> =
        review.asking_totals.iter().map(|total| money(p, &total.amount, Some(&total.currency_code))).collect();
    let priced = review.priced_at.as_deref().and_then(parse_timestamp);
    html! {
        <div class={Summary}>
            <h2 class={PartTitle}>
                if ready > 0 {
                    {p.unlisted_stock_ready_count(ready)}
                } else {
                    {p.unlisted_stock_nothing_ready()}
                }
            </h2>
            if ready > 0 && !asking.is_empty() {
                <p class={Asking}>{p.unlisted_stock_asking(&asking.join(" + "))}</p>
            }
            if review.prices_expired {
                <p>{p.unlisted_stock_expired()}</p>
            } else if let Some(at) = priced {
                <p class={Muted}>{p.unlisted_stock_priced(&p.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string())}</p>
            }
            if !screen.manage { <p class={Muted}>{p.unlisted_stock_read_only()}</p> }
            if screen.manage && review.prices_expired {
                <Start hint={p.unlisted_stock_again_hint()} label={p.unlisted_stock_again()} quiet={false} />
            }
        </div>
        if screen.editable() {
            <form class={Review} method="post" action={url::UnlistedStock::default()} data-patch>
                <input type="hidden" name={f.revision} value={review.revision}>
                <input type="hidden" name={f.view} value={screen.view.param()}>
                <input type="hidden" name={f.offset} value={screen.offset}>
                // Enter in a price presses the form's first button, so that is the one that lists nothing.
                <div class={Actions}>
                    <button
                        type="submit"
                        name={f.intent}
                        value="save"
                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                    >
                        {p.unlisted_stock_save()}
                    </button>
                    if ready > 0 {
                        <button
                            type="submit"
                            name={f.intent}
                            value="confirm"
                            class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                        >
                            {p.unlisted_stock_confirm(ready)}
                        </button>
                    }
                </div>
                <Tabs p={p} screen={screen} review={review} />
                <Rows p={p} screen={screen} />
                <Pages p={p} screen={screen} review={review} />
            </form>
            <Start hint={p.unlisted_stock_again_hint()} label={p.unlisted_stock_again()} quiet={true} />
        } else {
            <Tabs p={p} screen={screen} review={review} />
            <Rows p={p} screen={screen} />
            <Pages p={p} screen={screen} review={review} />
        }
    }
}

/// To another list or page: a button that keeps the prices typed first, or a link when there is
/// nothing to keep.
#[component(css = UnlistedStockPage)]
fn Go<'a>(screen: &'a StockScreen, view: StockView, offset: u64, current: bool, label: &'a str) -> impl Render {
    let current = current.then_some("page");
    html! {
        if screen.editable() {
            <button class={Tab} type="submit" name={StockForm::FIELDS.go} value={format!("{}.{offset}", view.param())} aria-current={current}>
                {label}
            </button>
        } else {
            <a class={Tab} href={url::UnlistedStock { place: Place::of(view, offset) }} aria-current={current}>{label}</a>
        }
    }
}

#[component(css = UnlistedStockPage)]
fn Tabs<'a>(p: Pilot, screen: &'a StockScreen, review: &'a StockReview) -> impl Render {
    let views = StockView::ALL.into_iter().filter(|view| review.views.of(*view).items > 0);
    html! {
        <nav class={Lists} aria-label={p.unlisted_stock_lists()}>
            for view in views {
                let count = p.number(review.views.of(view).items);
                let label = p.unlisted_stock_list(pilot::UnlistedStockList { name: view_name(p, view), count }).to_string();
                <Go screen={screen} view={view} offset={0} current={view == screen.view} label={&label} />
            }
        </nav>
    }
}

#[component(css = UnlistedStockPage)]
fn Pages<'a>(p: Pilot, screen: &'a StockScreen, review: &'a StockReview) -> impl Render {
    let (total, offset) = (review.views.of(screen.view).items, screen.offset);
    html! {
        if total > PAGE {
            <nav class={Lists} aria-label={p.unlisted_stock_pages()}>
                if offset > 0 {
                    <Go
                        screen={screen}
                        view={screen.view}
                        offset={offset.saturating_sub(PAGE)}
                        current={false}
                        label={p.inventory_previous()}
                    />
                }
                <span>
                    {p.unlisted_stock_shown(pilot::UnlistedStockShown {
                        first: p.number(offset + 1),
                        last: p.number((offset + PAGE).min(total)),
                        total: p.number(total),
                    })}
                </span>
                if offset + PAGE < total {
                    <Go screen={screen} view={screen.view} offset={offset + PAGE} current={false} label={p.inventory_next()} />
                }
            </nav>
        }
    }
}

#[component(css = UnlistedStockPage)]
fn Rows<'a>(p: Pilot, screen: &'a StockScreen) -> impl Render {
    let editable = screen.editable();
    let hint = match screen.view {
        StockView::Ready if editable => Some(p.unlisted_stock_ready_hint()),
        StockView::NeedsPrice if editable => Some(p.unlisted_stock_needs_price_hint()),
        StockView::LeftOut if editable => Some(p.unlisted_stock_left_out_hint()),
        _ => None,
    };
    html! {
        if let Some(hint) = hint { <p class={Muted}>{hint}</p> }
        <ul class={List}>
            for (at, item) in screen.items.iter().enumerate() {
                <ItemRow p={p} screen={screen} item={item} at={at} />
            }
        </ul>
    }
}

#[component(css = UnlistedStockPage)]
fn ItemRow<'a>(p: Pilot, screen: &'a StockScreen, item: &'a UnlistedItem, at: usize) -> impl Render {
    let name = item.title.as_deref().unwrap_or(p.unlisted_stock_untitled());
    let about =
        item.subtitle.as_deref().into_iter().chain(options(item.product_summary.as_deref())).collect::<Vec<_>>().join(" \u{b7} ");
    let basis = match item.price_basis.as_deref() {
        Some("rules") => Some(p.unlisted_stock_basis_rules()),
        Some("market") => Some(p.unlisted_stock_basis_market()),
        Some("seller") if item.price_amount.is_some() => Some(p.unlisted_stock_basis_seller()),
        _ => None,
    };
    let priced = matches!(screen.view, StockView::Ready | StockView::NeedsPrice | StockView::LeftOut);
    html! {
        <li class={Listing}>
            <div class={About}>
                <h3 class={Name}>{name}</h3>
                if !about.is_empty() { <p class={Muted}>{about}</p> }
                <p class={Muted}>{p.unlisted_stock_quantity(item.quantity)}</p>
                if let Some(code) = &item.reason { <p>{reason(p, code)}</p> }
                if screen.view == StockView::NotListed {
                    <p>
                        if let Some(id) = &item.listing_id {
                            <a href={url::SellerListing { id, place: Default::default() }}>{p.unlisted_stock_finish()}</a>
                        } else {
                            <a
                                href={url::StockItem {
                                    id: &item.inventory_item_id,
                                    place: Default::default(),
                                    check: Default::default(),
                                }}
                            >
                                {p.unlisted_stock_open_item()}
                            </a>
                        }
                    </p>
                }
            </div>
            <div class={Price}>
                if priced && screen.editable() {
                    <PriceField p={p} screen={screen} item={item} at={at} name={name} />
                } else if let Some(amount) = &item.price_amount {
                    <p class={Amount}>{money(p, amount, item.price_currency_code.as_deref())}</p>
                }
                if let Some(basis) = basis { <p class={Muted}>{basis}</p> }
            </div>
        </li>
    }
}

/// An item's price to change; with one that could not be read, what was typed.
#[component(css = UnlistedStockPage)]
fn PriceField<'a>(p: Pilot, screen: &'a StockScreen, item: &'a UnlistedItem, at: usize, name: &'a str) -> impl Render {
    let f = StockForm::FIELDS;
    let was = item.price_amount.as_deref().unwrap_or_default();
    let (value, known) = screen.typed.get(&item.inventory_item_id).map_or((was, true), |(text, known)| (text.as_str(), *known));
    let wrong = (!known).then(|| format!("price-wrong-{at}"));
    let currency = match item.price_currency_code.as_deref().map(str::trim) {
        None | Some("USD") => "$",
        Some(code) => code,
    };
    html! {
        <input type="hidden" name={f.item} value={&item.inventory_item_id}>
        <input type="hidden" name={f.was} value={was}>
        <span class={Money}>
            <span aria-hidden="true">{currency}</span>
            <input
                type="text"
                name={f.price}
                value={value}
                inputmode="decimal"
                autocomplete="off"
                aria-label={p.unlisted_stock_price_for(name).to_string()}
                aria-invalid={(!known).then_some("true")}
                aria-describedby={wrong.as_deref()}
            >
        </span>
        if let Some(id) = &wrong { <p id={id} class={Wrong}>{p.inventory_price()}</p> }
    }
}
