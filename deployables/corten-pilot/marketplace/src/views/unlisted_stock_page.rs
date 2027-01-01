//! What a seller has in stock that is not for sale yet (see `unlisted_stock`): how many items are
//! priced and what they ask for, one button that puts them all on sale, and the items by list, with
//! a price to change on each. Everything is one form that posts to the page, so it works without
//! JavaScript; its list and page buttons keep the prices typed.
use corten::{i18n::Currency, prelude::*};
use platform::{
    buttons::outline,
    callout::Callout,
    heading::{BackLink, PageTitle, PartTitle, SubTitle},
    ui::{
        button::{Button, ButtonSize, ButtonVariant},
        chip::{Chip, Chips},
    },
};

use super::product_options::options;
use crate::{
    api::{StockReview, StockReviewStatus, StockView, UnlistedItem},
    app::url,
    clock::Clock,
    text::{Pilot, pilot},
    unlisted_stock::{Notice, PAGE, Place, StockForm, StockScreen, TypedPrice},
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

/// Why an item has no price or is not for sale. Any other code has general words, which say what to do next.
fn reason(p: Pilot, code: &str, draft: bool) -> &'static str {
    match code {
        "no-market-price" => p.unlisted_stock_no_market_price(),
        "rules-set-no-price" => p.unlisted_stock_rules_set_no_price(),
        "shipping-measure-missing" => p.unlisted_stock_shipping_measure_missing(),
        "already-listed" => p.unlisted_stock_already_listed(),
        "out-of-stock" => p.unlisted_stock_out_of_stock(),
        "inventory-item-not-found" => p.unlisted_stock_item_gone(),
        "photos-required" => p.unlisted_stock_photos_required(),
        "listed-elsewhere" => p.unlisted_stock_listed_elsewhere(),
        "certification-number-required" => p.unlisted_stock_certification_number(),
        "certification-number-invalid" => p.unlisted_stock_certification_wrong(),
        _ if draft => p.unlisted_stock_unexpected_draft(),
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
pub fn UnlistedStockPage<'a>(p: Pilot, clock: Clock, screen: &'a StockScreen) -> impl Patch {
    let unlisted = screen.stock.unlisted.items;
    let review = screen.stock.review.as_ref();
    let status = review.map(|review| review.status);
    html! {
        <section id={UnlistedStockId} class={Page}>
            <header class={Intro}>
                <BackLink href={&url::Inventory::default().href()} label={p.unlisted_stock_back()} />
                <h1 class={PageTitle {}}>{p.unlisted_stock_title()}</h1>
            </header>
            <div role="status">
                match screen.notice {
                    Some(Notice::Saved) => { <p class={Callout::SUCCESS}>{p.unlisted_stock_saved()}</p> }
                    Some(Notice::Changed | Notice::Price) if screen.too_late() => {
                        <p class={Callout::WARNING}>{p.unlisted_stock_too_late()}</p>
                    }
                    Some(Notice::Unconfirmed) if screen.too_late() => {
                        <p class={Callout::WARNING}>{p.unlisted_stock_unconfirmed_late()}</p>
                    }
                    Some(Notice::Changed) => { <p class={Callout::WARNING}>{p.unlisted_stock_changed()}</p> }
                    Some(Notice::Price) => { <p class={Callout::WARNING}>{p.unlisted_stock_wrong_price()}</p> }
                    Some(Notice::Unconfirmed) => { <p class={Callout::WARNING}>{p.unlisted_stock_unconfirmed()}</p> }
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
                    <UnsavedForm p={p} screen={screen} review={review} hint={p.unlisted_stock_unsaved_pricing()} />
                }
                (Some(StockReviewStatus::Listing), Some(review)) => {
                    <Working
                        p={p}
                        title={p.unlisted_stock_listing()}
                        done={review.views.listed.items + review.views.not_listed.items}
                        total={review.views.listed.items + review.views.not_listed.items + review.views.ready.items}
                    />
                    <NotKept p={p} screen={screen} />
                }
                (Some(StockReviewStatus::Ready), Some(review)) => {
                    <Ready p={p} clock={clock} screen={screen} review={review} />
                }
                (Some(StockReviewStatus::Completed), Some(review)) => {
                    <div class={Summary}>
                        <h2 class={PartTitle {}}>{p.unlisted_stock_done(review.views.listed.items)}</h2>
                        <p><a href={url::SellerListings::default()}>{p.unlisted_stock_see_listings()}</a></p>
                    </div>
                    <NotKept p={p} screen={screen} />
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
                        <h2 class={PartTitle {}}>{p.unlisted_stock_count(unlisted)}</h2>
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
            <h2 class={PartTitle {}}>{title}</h2>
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
fn Ready<'a>(p: Pilot, clock: Clock, screen: &'a StockScreen, review: &'a StockReview) -> impl Render {
    let f = StockForm::FIELDS;
    let ready = review.views.ready.items;
    let asking: Vec<String> =
        review.asking_totals.iter().map(|total| money(p, &total.amount, Some(&total.currency_code))).collect();
    let priced = review.priced_at.as_deref().and_then(|at| clock.known_moment(at));
    html! {
        <div class={Summary}>
            <h2 class={PartTitle {}}>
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
            } else if let Some(at) = &priced {
                <p class={Muted}>{p.unlisted_stock_priced(at)}</p>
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
                <Unsaved
                    p={p}
                    screen={screen}
                    hint={if screen.unconfirmed() {
                        p.unlisted_stock_unsure_hint()
                    } else {
                        p.unlisted_stock_unsaved_hint()
                    }}
                />
                <Tabs p={p} screen={screen} review={review} />
                <Rows p={p} screen={screen} />
                <Pages p={p} screen={screen} review={review} />
            </form>
            <Start hint={p.unlisted_stock_again_hint()} label={p.unlisted_stock_again()} quiet={true} />
        } else {
            <UnsavedForm p={p} screen={screen} review={review} hint={p.unlisted_stock_unsaved_hint()} />
            <Tabs p={p} screen={screen} review={review} />
            <Rows p={p} screen={screen} />
            <Pages p={p} screen={screen} review={review} />
        }
    }
}

/// How many changed prices are not saved, or may not be.
fn unsaved_title(p: Pilot, screen: &StockScreen, count: usize) -> String {
    if screen.unconfirmed() {
        p.unlisted_stock_unsure(count as u64).to_string()
    } else {
        p.unlisted_stock_unsaved(count as u64).to_string()
    }
}

/// Changed prices that were not saved and have no field among the items shown, to save again.
#[component(css = UnlistedStockPage)]
fn Unsaved<'a>(p: Pilot, screen: &'a StockScreen, hint: &'a str) -> impl Render {
    let unsaved = screen.unsaved();
    html! {
        if !unsaved.is_empty() {
            <div class={Summary} data-unsaved>
                <h2 class={PartTitle {}}>{unsaved_title(p, screen, unsaved.len())}</h2>
                <p class={Muted}>{hint}</p>
                <ul class={List}>
                    for (at, typed) in unsaved.into_iter().enumerate() {
                        let name = if typed.name.is_empty() { p.unlisted_stock_untitled() } else { typed.name.as_str() };
                        // Clearing a new price drops it. One already cleared leaves its item out until it is typed back.
                        let was = if typed.text.is_empty() { typed.was.as_str() } else { "" };
                        <li class={Listing}>
                            <h3 class={SubTitle {}}>{name}</h3>
                            <div class={Price}>
                                <PriceField
                                    p={p}
                                    item={&typed.item}
                                    name={name}
                                    was={was}
                                    typed={Some(typed)}
                                    currency={&typed.currency}
                                    wrong={&format!("unsaved-wrong-{at}")}
                                />
                            </div>
                        </li>
                    }
                </ul>
            </div>
        }
    }
}

/// The same where the page has no other form to save them with.
#[component(css = UnlistedStockPage)]
fn UnsavedForm<'a>(p: Pilot, screen: &'a StockScreen, review: &'a StockReview, hint: &'a str) -> impl Render {
    let f = StockForm::FIELDS;
    html! {
        if !screen.unsaved().is_empty() {
            <form class={Review} method="post" action={url::UnlistedStock::default()} data-patch>
                <input type="hidden" name={f.revision} value={review.revision}>
                <input type="hidden" name={f.view} value={screen.view.param()}>
                <input type="hidden" name={f.offset} value={screen.offset}>
                <Unsaved p={p} screen={screen} hint={hint} />
                <div class={Actions}>
                    <button
                        type="submit"
                        name={f.intent}
                        value="save"
                        class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                    >
                        {p.unlisted_stock_save()}
                    </button>
                </div>
            </form>
        }
    }
}

/// Changed prices when listing has begun: there is nothing left to save them to, so they are only shown.
#[component(css = UnlistedStockPage)]
fn NotKept<'a>(p: Pilot, screen: &'a StockScreen) -> impl Render {
    let unsaved = screen.unsaved();
    html! {
        if !unsaved.is_empty() {
            <div class={Summary} data-unsaved>
                <h2 class={PartTitle {}}>{unsaved_title(p, screen, unsaved.len())}</h2>
                <p class={Muted}>
                    {if screen.unconfirmed() {
                        p.unlisted_stock_unsure_too_late()
                    } else {
                        p.unlisted_stock_unsaved_too_late()
                    }}
                </p>
                <p><a href={url::SellerListings::default()}>{p.unlisted_stock_see_listings()}</a></p>
                // The page does not read itself again over these.
                <p><a href={url::UnlistedStock::default()}>{p.unlisted_stock_banner_working()}</a></p>
                <ul class={List}>
                    for typed in unsaved {
                        <li class={Listing}>
                            <h3 class={SubTitle {}}>
                                {if typed.name.is_empty() { p.unlisted_stock_untitled() } else { typed.name.as_str() }}
                            </h3>
                            <p class={Amount}>
                                if let Some(amount) = &typed.amount {
                                    {money(p, amount, Some(code(&typed.currency)))}
                                } else if typed.text.is_empty() {
                                    {p.unlisted_stock_price_cleared()}
                                } else {
                                    {&typed.text}
                                }
                            </p>
                        </li>
                    }
                </ul>
            </div>
        }
    }
}

/// To another list (a chip, `current` for the one shown) or another page of this one: a button that
/// keeps the prices typed first, or a link when there is nothing to keep.
#[component(css = UnlistedStockPage)]
fn Go<'a>(screen: &'a StockScreen, view: StockView, offset: u64, list: Option<bool>, label: &'a str) -> impl Render {
    let current = (list == Some(true)).then_some("page");
    let look = (list.is_none().then(outline), list.is_some().then_some(Chip {}));
    html! {
        if screen.editable() {
            <button
                class={look}
                type="submit"
                name={StockForm::FIELDS.go}
                value={format!("{}.{offset}", view.param())}
                aria-current={current}
            >
                {label}
            </button>
        } else {
            <a class={look} href={url::UnlistedStock { place: Place::of(view, offset) }} aria-current={current}>{label}</a>
        }
    }
}

#[component(css = UnlistedStockPage)]
fn Tabs<'a>(p: Pilot, screen: &'a StockScreen, review: &'a StockReview) -> impl Render {
    let views = StockView::ALL.into_iter().filter(|view| review.views.of(*view).items > 0);
    html! {
        <nav class={Chips {}} aria-label={p.unlisted_stock_lists()}>
            for view in views {
                let count = p.number(review.views.of(view).items);
                let label = p.unlisted_stock_list(pilot::UnlistedStockList { name: view_name(p, view), count }).to_string();
                <Go screen={screen} view={view} offset={0} list={Some(view == screen.view)} label={&label} />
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
                        list={None}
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
                    <Go screen={screen} view={screen.view} offset={offset + PAGE} list={None} label={p.inventory_next()} />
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
    // Where every price shown came the same way, that is said once, not under each of them.
    let shared = match screen.items.as_slice() {
        [first, rest @ ..] if !rest.is_empty() => {
            price_basis(first).filter(|shared| rest.iter().all(|item| price_basis(item) == Some(*shared)))
        }
        _ => None,
    };
    let all = shared.map(|shared| match shared {
        Basis::Rules => p.unlisted_stock_basis_all_rules(),
        Basis::Market => p.unlisted_stock_basis_all_market(),
        Basis::Seller => p.unlisted_stock_basis_all_seller(),
    });
    html! {
        if let Some(hint) = hint { <p class={Muted}>{hint}</p> }
        if let Some(all) = all { <p class={Muted} data-price-basis>{all}</p> }
        <ul class={List}>
            for (at, item) in screen.items.iter().enumerate() {
                <ItemRow p={p} screen={screen} item={item} at={at} own_basis={all.is_none()} />
            }
        </ul>
    }
}

/// How an item's price was reached.
#[derive(Clone, Copy, PartialEq)]
enum Basis {
    Rules,
    Market,
    Seller,
}

fn price_basis(item: &UnlistedItem) -> Option<Basis> {
    match item.price_basis.as_deref() {
        Some("rules") => Some(Basis::Rules),
        Some("market") => Some(Basis::Market),
        Some("seller") if item.price_amount.is_some() => Some(Basis::Seller),
        _ => None,
    }
}

#[component(css = UnlistedStockPage)]
fn ItemRow<'a>(p: Pilot, screen: &'a StockScreen, item: &'a UnlistedItem, at: usize, own_basis: bool) -> impl Render {
    let name = item.title.as_deref().unwrap_or(p.unlisted_stock_untitled());
    let about =
        item.subtitle.as_deref().into_iter().chain(options(item.product_summary.as_deref())).collect::<Vec<_>>().join(" \u{b7} ");
    let basis = price_basis(item).filter(|_| own_basis).map(|basis| match basis {
        Basis::Rules => p.unlisted_stock_basis_rules(),
        Basis::Market => p.unlisted_stock_basis_market(),
        Basis::Seller => p.unlisted_stock_basis_seller(),
    });
    html! {
        <li class={Listing}>
            <div class={About}>
                <h3 class={SubTitle {}}>{name}</h3>
                if !about.is_empty() { <p class={Muted}>{about}</p> }
                <p class={(Muted, Count)}>{p.unlisted_stock_quantity(item.quantity)}</p>
                if let Some(code) = &item.reason { <p class={Why}>{reason(p, code, item.listing_id.is_some())}</p> }
                if screen.view == StockView::NotListed {
                    <p class={Why}>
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
                if screen.takes_prices() {
                    <PriceField
                        p={p}
                        item={&item.inventory_item_id}
                        name={name}
                        was={item.price_amount.as_deref().unwrap_or_default()}
                        typed={screen.typed.iter().find(|typed| typed.item == item.inventory_item_id)}
                        currency={item.price_currency_code.as_deref().unwrap_or_default()}
                        wrong={&format!("price-wrong-{at}")}
                    />
                } else if let Some(amount) = &item.price_amount {
                    <p class={Amount}>{money(p, amount, item.price_currency_code.as_deref())}</p>
                }
                if let Some(basis) = basis { <p class={Muted}>{basis}</p> }
            </div>
        </li>
    }
}

/// The currency an item is priced in. One with no price yet gets one in dollars.
fn code(currency: &str) -> &str {
    match currency.trim() {
        "" => "USD",
        code => code,
    }
}

/// An item's price to change: `was`, or what the seller typed and could not save. `wrong` is the id of the
/// words under one that is not a price.
#[component(css = UnlistedStockPage)]
fn PriceField<'a>(
    p: Pilot,
    item: &'a str,
    name: &'a str,
    was: &'a str,
    typed: Option<&'a TypedPrice>,
    currency: &'a str,
    wrong: &'a str,
) -> impl Render {
    let f = StockForm::FIELDS;
    let (value, known) = typed.map_or((was, true), |typed| (typed.text.as_str(), typed.known));
    let wrong = (!known).then_some(wrong);
    let sign = match code(currency) {
        "USD" => "$",
        code => code,
    };
    html! {
        <input type="hidden" name={f.item} value={item}>
        <input type="hidden" name={f.name} value={name}>
        <input type="hidden" name={f.currency} value={currency}>
        <input type="hidden" name={f.was} value={was}>
        <span class={Money}>
            <span aria-hidden="true">{sign}</span>
            <input
                type="text"
                name={f.price}
                value={value}
                inputmode="decimal"
                autocomplete="off"
                aria-label={p.unlisted_stock_price_for(name).to_string()}
                aria-invalid={(!known).then_some("true")}
                aria-describedby={wrong}
            >
        </span>
        if let Some(id) = wrong { <p id={id} class={Wrong}>{p.inventory_price()}</p> }
    }
}
