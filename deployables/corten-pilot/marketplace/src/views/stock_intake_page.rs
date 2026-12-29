//! Add to inventory (see `stock_intake`): find a set or a card, type how many copies there are beside
//! each, and count them all in. Everything is one form that posts to the page, so it works without
//! JavaScript; its search and page buttons keep the counts typed. With a script, Enter in a count
//! moves to the next one. One cost for all the cards is checked on a page of its own before they are added.
use corten::prelude::*;
use platform::{
    callout::Callout,
    glyphs,
    heading::{BackLink, PageTitle},
    ui::{
        button::{Button, ButtonSize, ButtonVariant},
        icon::Icon,
    },
};

use super::{Fold, item_detail::similar_image, printing_line::PrintingLine};
use crate::{
    api::segment,
    app::url,
    stock_intake::{AllCost, CARDS, Card, CostBy, Counted, IntakeForm, IntakeScreen, Notice, Pick, ReviewScreen},
    text::{Pilot, pilot},
};

#[derive(Id)]
pub struct StockIntakeId;
/// The folds a redraw of the form finds again: what the cards cost, and the counts kept from other pages.
#[derive(Id)]
struct IntakeCostId;
#[derive(Id)]
struct IntakeKeptId;

/// The words under a count that is not one.
const WRONG: &str = "count-wrong";

/// What the page says about the last form. An add with no answer says so until it has one.
fn said(p: Pilot, notice: Option<&Notice>, unsure: &str) -> Option<String> {
    Some(match notice {
        Some(Notice::Count) => p.stock_intake_wrong_count().to_owned(),
        Some(Notice::Nothing) => p.stock_intake_nothing().to_owned(),
        // The same total typed for each part would be recorded for each part.
        Some(Notice::TooMany(CostBy::Total)) => p.stock_intake_over_limit_total().to_owned(),
        Some(Notice::TooMany(_)) => p.stock_intake_over_limit().to_owned(),
        Some(Notice::Cost(CostBy::Each)) => p.stock_intake_wrong_cost().to_owned(),
        Some(Notice::Cost(CostBy::Total)) => p.stock_intake_wrong_total().to_owned(),
        Some(Notice::Cost(CostBy::Market)) => p.stock_intake_wrong_percent().to_owned(),
        Some(Notice::Unpriced) => p.stock_intake_unpriced().to_owned(),
        Some(Notice::Location) => p.stock_intake_choose_location().to_owned(),
        Some(Notice::Refused { card: Some(card), message }) => {
            p.stock_intake_refused_card(pilot::StockIntakeRefusedCard { card, message }).to_string()
        }
        Some(Notice::Refused { card: None, message }) => p.stock_intake_refused(message).to_string(),
        Some(Notice::Unconfirmed) => p.stock_intake_unconfirmed().to_owned(),
        None if !unsure.is_empty() => p.stock_intake_unconfirmed().to_owned(),
        None => return None,
    })
}

#[component(css, js)]
pub fn StockIntakePage<'a>(p: Pilot, screen: &'a IntakeScreen) -> impl Patch {
    html! {
        <section id={StockIntakeId} class={Page}>
            <header class={Intro}>
                <BackLink href={&url::Inventory::default().href()} label={p.stock_intake_back()} />
                <h1 class={PageTitle {}}>{p.stock_intake_title()}</h1>
                <p class={Muted}>{p.stock_intake_hint()}</p>
            </header>
            <div role="status">
                if let Some(said) = said(p, screen.notice.as_ref(), &screen.unsure) { <p class={Callout::WARNING}>{said}</p> }
            </div>
            if screen.sell {
                <p>
                    <a
                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                        href={url::UnlistedStock::default()}
                    >
                        {p.unlisted_stock_banner_start()}
                    </a>
                </p>
            }
            if !screen.manage {
                <p>{p.stock_intake_read_only()}</p>
            } else if screen.locations.is_empty() {
                <p>{p.stock_intake_no_location()}</p>
                <p>
                    <a
                        class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                        href={url::Locations::default()}
                    >
                        {p.stock_intake_add_location()}
                    </a>
                </p>
            } else {
                <Intake p={p} screen={screen} />
            }
        </section>
    }
}

/// What each card costs, before anything is added. Its form is the counts, the cost and the market values
/// shown, so adding records exactly this; going back keeps everything typed.
#[component(css = StockIntakePage)]
pub fn StockIntakeReview<'a>(p: Pilot, screen: &'a ReviewScreen) -> impl Patch {
    let f = IntakeForm::FIELDS;
    let place = &screen.place;
    let words = place.q.as_deref().unwrap_or_default();
    let set = place.set.as_deref().unwrap_or_default();
    let unvalued = screen.rows.iter().filter(|row| row.market.is_none()).count() as u64;
    let (by, how) = match &screen.said {
        AllCost::Total(total) if unvalued == 0 => (CostBy::Total, p.stock_intake_by_value(total).to_string()),
        AllCost::Total(total) => (CostBy::Total, p.stock_intake_by_copy(total).to_string()),
        AllCost::Market(percent) => (CostBy::Market, p.stock_intake_by_market(percent).to_string()),
    };
    html! {
        <section id={StockIntakeId} class={Page}>
            <header class={Intro}>
                <h1 class={PageTitle {}} tabindex="-1" autofocus>{p.stock_intake_review()}</h1>
                <p>{how}</p>
                if by == CostBy::Market && unvalued > 0 { <p>{p.stock_intake_unvalued(unvalued)}</p> }
                if screen.unsure.is_empty() { <p class={Muted}>{p.stock_intake_not_yet()}</p> }
            </header>
            <div role="status">
                if let Some(said) = said(p, screen.notice.as_ref(), &screen.unsure) { <p class={Callout::WARNING}>{said}</p> }
            </div>
            <form class={Form} method="post" action={url::AddStock::default()} data-patch>
                {SubmitKey::field(f.key)}
                <input type="hidden" name={f.unsure} value={&screen.unsure}>
                <input type="hidden" name={f.q} value={words}>
                <input type="hidden" name={f.asked} value={words}>
                <input type="hidden" name={f.set} value={set}>
                <input type="hidden" name={f.asked_set} value={set}>
                <input type="hidden" name={f.offset} value={place.offset.as_deref().unwrap_or("0")}>
                <input type="hidden" name={f.condition} value={place.condition.as_deref().unwrap_or_default()}>
                <input type="hidden" name={f.location} value={place.location.as_deref().unwrap_or_default()}>
                <input type="hidden" name={f.cost_by} value={by.value()}>
                <input type="hidden" name={f.cost} value={&screen.cost}>
                <ul class={List}>
                    for row in &screen.rows {
                        <li class={Costed}>
                            <input type="hidden" name={f.card} value={&row.counted.card}>
                            <input type="hidden" name={f.name} value={&row.counted.name}>
                            <input type="hidden" name={f.count} value={&row.counted.text}>
                            <input type="hidden" name={f.market} value={row.market.as_deref().unwrap_or_default()}>
                            <input type="hidden" name={f.shown} value={row.cost.as_deref().unwrap_or_default()}>
                            <div class={About}>
                                <p class={Name}>{&row.counted.name}</p>
                                <p class={Muted}>{p.stock_intake_copies(row.counted.copies.unwrap_or_default())}</p>
                            </div>
                            <p class={Stock}>
                                if let Some(cost) = &row.cost { {cost} } else { {p.stock_intake_no_value()} }
                            </p>
                        </li>
                    }
                </ul>
                <div class={Bar}>
                    <button
                        type="submit"
                        name={f.intent}
                        value="find"
                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                    >
                        {p.stock_intake_change()}
                    </button>
                    <button
                        type="submit"
                        name={f.intent}
                        value="add"
                        class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                    >
                        {p.stock_intake_add()}
                    </button>
                </div>
            </form>
        </section>
    }
}

/// What a cost can be.
fn cost_by(p: Pilot, by: CostBy) -> &'static str {
    match by {
        CostBy::Each => p.stock_intake_cost_each(),
        CostBy::Total => p.stock_intake_cost_total(),
        CostBy::Market => p.stock_intake_cost_market(),
    }
}

#[component(css = StockIntakePage)]
fn Intake<'a>(p: Pilot, screen: &'a IntakeScreen) -> impl Render {
    let f = IntakeForm::FIELDS;
    let elsewhere = screen.elsewhere();
    let place = &screen.place;
    let kept = p.stock_intake_kept(elsewhere.len() as u64).to_string();
    html! {
        <form class={Form} method="post" action={url::AddStock::default()} data-patch>
            {SubmitKey::field(f.key)}
            <input type="hidden" name={f.unsure} value={&screen.unsure}>
            <input type="hidden" name={f.asked} value={place.q.as_deref().unwrap_or_default()}>
            <input type="hidden" name={f.asked_set} value={place.set.as_deref().unwrap_or_default()}>
            <input type="hidden" name={f.offset} value={screen.offset}>
            <div class={Find} role="search" aria-label={p.stock_intake_find_label()}>
                <label class={(Field, Words)}>
                    {p.stock_intake_search()}
                    <input
                        type="search"
                        name={f.q}
                        value={place.q.as_deref().unwrap_or_default()}
                        placeholder={p.stock_intake_search_example()}
                        autocomplete="off"
                    >
                </label>
                if !screen.sets.is_empty() {
                    <label class={Field}>
                        {p.stock_intake_set()}
                        <select name={f.set}>
                            <option value="">{p.stock_intake_every_set()}</option>
                            <Options picks={&screen.sets} />
                        </select>
                    </label>
                }
                // Enter in a field presses the form's first button, so that is the one that adds nothing.
                <button
                    type="submit"
                    name={f.intent}
                    value="find"
                    class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                    formnovalidate
                >
                    {p.stock_intake_find()}
                </button>
            </div>
            if screen.asked && screen.cards.is_empty() {
                <p>{p.stock_intake_none_found()}</p>
            }
            if !screen.cards.is_empty() || !elsewhere.is_empty() {
                <div class={How}>
                    if !screen.conditions.is_empty() {
                        <label class={Field}>
                            {p.stock_intake_condition()}
                            <select name={f.condition}><Options picks={&screen.conditions} /></select>
                        </label>
                    } else if let Some(condition) = &place.condition {
                        <input type="hidden" name={f.condition} value={condition}>
                    }
                    match screen.locations.as_slice() {
                        [only] => { <input type="hidden" name={f.location} value={&only.value}> }
                        several => {
                            <label class={Field}>
                                {p.stock_intake_location()}
                                <select name={f.location} required>
                                    <option value="">{p.stock_intake_pick_location()}</option>
                                    <Options picks={several} />
                                </select>
                            </label>
                        }
                    }
                </div>
                <div id={IntakeCostId}>
                    <Fold
                        title={p.stock_intake_cost()}
                        note={None}
                        open={!screen.cost.is_empty() || screen.by != CostBy::Each}
                    >
                        <div class={(How, Cost)}>
                            <label class={Field}>
                                {p.stock_intake_cost_by()}
                                <select name={f.cost_by}>
                                    for by in CostBy::ALL {
                                        <option value={by.value()} selected={by == screen.by}>{cost_by(p, by)}</option>
                                    }
                                </select>
                            </label>
                            <label class={Field}>
                                {p.stock_intake_cost_amount()}
                                <input
                                    type="text"
                                    name={f.cost}
                                    value={&screen.cost}
                                    inputmode="decimal"
                                    autocomplete="off"
                                    aria-invalid={matches!(screen.notice, Some(Notice::Cost(_))).then_some("true")}
                                >
                            </label>
                        </div>
                        <p class={Muted}>{p.stock_intake_cost_hint()}</p>
                    </Fold>
                </div>
            }
            if !elsewhere.is_empty() {
                <div id={IntakeKeptId}>
                    <Fold title={&kept} note={None} open={elsewhere.iter().any(|counted| counted.copies.is_none())}>
                        <ul class={(List, Kept)}>
                            for (at, counted) in elsewhere.into_iter().enumerate() {
                                <li class={Row}>
                                    <p class={Name}>{&counted.name}</p>
                                    <Count
                                        p={p}
                                        card={&counted.card}
                                        name={&counted.name}
                                        typed={Some(counted)}
                                        at={&format!("kept-{at}")}
                                    />
                                </li>
                            }
                        </ul>
                    </Fold>
                </div>
            }
            if !screen.cards.is_empty() {
                <ul class={List}>
                    for (at, card) in screen.cards.iter().enumerate() {
                        <CardRow p={p} card={card} typed={screen.typed(&card.item.card.catalog_item_id)} at={at} />
                    }
                </ul>
                <Pages p={p} screen={screen} />
            }
            if !screen.cards.is_empty() || !screen.counted.is_empty() {
                <div class={Bar}>
                    <button
                        type="submit"
                        name={f.intent}
                        value="add"
                        class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                    >
                        {p.stock_intake_add()}
                    </button>
                </div>
            }
        </form>
    }
}

#[component(css = StockIntakePage)]
fn Options<'a>(picks: &'a [Pick]) -> impl Render {
    html! {
        for pick in picks {
            <option value={&pick.value} selected={pick.chosen}>{&pick.label}</option>
        }
    }
}

/// A card: its picture, its name, what the seller has of it already, and how many to add. One that
/// needs more than a condition is added on its own.
#[component(css = StockIntakePage)]
fn CardRow<'a>(p: Pilot, card: &'a Card, typed: Option<&'a Counted>, at: usize) -> impl Render {
    let item = &card.item.card;
    let image = similar_image(item);
    let name = crate::printing::named(&item.title, item.card_variant.as_deref());
    // The printing has its own line, or the subtitle says it.
    let badges = card
        .item
        .display_badges
        .iter()
        .filter(|badge| badge.kind == "variant" || badge.kind == "rarity")
        .filter(|badge| item.card_variant.as_deref() != Some(badge.label.as_str()));
    let about: Vec<&str> = item
        .subtitle
        .as_deref()
        .into_iter()
        .chain(badges.map(|badge| badge.label.as_str()))
        .filter(|text| !text.is_empty())
        .collect();
    let stock: Vec<String> = card
        .choices
        .iter()
        .filter(|choice| choice.on_hand > 0)
        .map(|choice| match &choice.label {
            Some(label) => {
                p.stock_intake_have_as(pilot::StockIntakeHaveAs { count: p.number(choice.on_hand), condition: label }).to_string()
            }
            None => p.stock_intake_have(&p.number(choice.on_hand).to_string()).to_string(),
        })
        .collect();
    html! {
        <li class={Row}>
            <span class={Picture}>
                if let Some(image) = &image {
                    <img
                        src={&image.src}
                        srcset={image.srcset.as_deref()}
                        sizes={image.srcset.as_ref().filter(|s| s.ends_with('w')).map(|_| "48px")}
                        width={image.width.unwrap_or(224)}
                        height={image.height.unwrap_or(314)}
                        loading="lazy"
                        decoding="async"
                        alt=""
                    >
                } else {
                    <Icon glyph={glyphs::IMAGE} />
                }
            </span>
            <div class={About}>
                <p class={Name}>{&item.title}</p>
                if !about.is_empty() { <p class={Muted}>{about.join(" \u{b7} ")}</p> }
                <PrintingLine printing={item.card_variant.as_deref()} said={item.subtitle.as_deref()} lead={false} />
                if !stock.is_empty() { <p class={Stock}>{stock.join(" \u{b7} ")}</p> }
            </div>
            if card.choices.is_empty() {
                <a
                    class={Alone}
                    href={format!("{}?catalogItemId={}", url::Inventory::default().href(), segment(&item.catalog_item_id))}
                >
                    {p.stock_intake_alone()}
                    <span class={Hidden}>{&name}</span>
                </a>
            } else {
                <Count p={p} card={&item.catalog_item_id} name={&name} typed={typed} at={&at.to_string()} />
            }
        </li>
    }
}

/// How many copies of a card to add.
#[component(css = StockIntakePage, js = StockIntakePage)]
fn Count<'a>(p: Pilot, card: &'a str, name: &'a str, typed: Option<&'a Counted>, at: &'a str) -> impl Render {
    let f = IntakeForm::FIELDS;
    let wrong = typed.is_some_and(|typed| typed.copies.is_none()).then(|| format!("{WRONG}-{at}"));
    html! {
        <div class={Copies}>
            <input type="hidden" name={f.card} value={card}>
            <input type="hidden" name={f.name} value={name}>
            <input
                type="text"
                name={f.count}
                value={typed.map(|typed| typed.text.as_str()).unwrap_or_default()}
                inputmode="numeric"
                autocomplete="off"
                placeholder="0"
                aria-label={p.stock_intake_count_for(name).to_string()}
                aria-invalid={wrong.is_some().then_some("true")}
                aria-describedby={wrong.as_deref()}
                on:keydown={js::advance(event, f.count.as_str())}
            >
            if let Some(id) = &wrong { <p id={id} class={Wrong}>{p.stock_intake_whole_number()}</p> }
        </div>
    }
}

#[component(css = StockIntakePage)]
fn Pages<'a>(p: Pilot, screen: &'a IntakeScreen) -> impl Render {
    let (total, offset) = (screen.total, screen.offset);
    let button = Button { variant: ButtonVariant::Outline, size: ButtonSize::Md };
    html! {
        if total > CARDS {
            <nav class={Pager} aria-label={p.stock_intake_pages()}>
                if offset > 0 {
                    <button
                        type="submit"
                        name={IntakeForm::FIELDS.go}
                        value={offset.saturating_sub(CARDS)}
                        class={button}
                        formnovalidate
                    >
                        {p.inventory_previous()}
                    </button>
                }
                <span>
                    {p.stock_intake_shown(pilot::StockIntakeShown {
                        first: p.number(offset + 1),
                        last: p.number((offset + CARDS).min(total)),
                        total: p.number(total),
                    })}
                </span>
                if offset + CARDS < total {
                    <button type="submit" name={IntakeForm::FIELDS.go} value={offset + CARDS} class={button} formnovalidate>
                        {p.inventory_next()}
                    </button>
                }
            </nav>
        }
    }
}
