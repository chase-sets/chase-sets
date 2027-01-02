//! The price preview for the same earnings on every channel (see `same_earnings`): the totals for
//! each channel, the seller's choices and fees as one GET form, and the listings with the price,
//! the fees, what the seller keeps and what a buyer pays on each channel.
use corten::{
    FieldName,
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::{
    buttons::outline,
    callout::Callout,
    heading::{BackLink, PageTitle, PartTitle, SubTitle},
    ui::button::{Button, ButtonSize, ButtonVariant},
};

use super::product_options::options;
use crate::{
    api::{ChannelEarnings, EarningsPreview, EarningsRow},
    app::url,
    same_earnings::{EarningsScreen, Figure, PAGE, Place},
    text::{Pilot, pilot},
};

fn dollars(p: Pilot, cents: i64) -> String {
    p.money(Decimal::new(i128::from(cents), 2), Currency::new("USD")).to_string()
}

/// Basis points as a percent without needless zeros: `2.5`, `13.25`, `25`.
fn percent(bps: i64) -> String {
    let text = format!("{}.{:02}", bps / 100, bps % 100);
    text.trim_end_matches('0').trim_end_matches('.').to_owned()
}

fn channel_name(p: Pilot, channel: &str) -> &'static str {
    match channel {
        "tcgplayer" => p.same_earnings_tcgplayer(),
        "ebay" => p.same_earnings_ebay(),
        _ => p.same_earnings_chase_sets(),
    }
}

/// Why a listing has no prices here.
fn reason(p: Pilot, code: &str) -> &'static str {
    match code {
        "currency" => p.same_earnings_no_currency(),
        "price" => p.same_earnings_no_price(),
        "too-high" => p.same_earnings_too_high(),
        "measure" => p.same_earnings_no_measure(),
        _ => p.same_earnings_no_fee_terms(),
    }
}

#[component(css)]
pub fn SameEarningsPage<'a>(p: Pilot, screen: &'a EarningsScreen) -> impl Render {
    html! {
        <section class={Page}>
            <header class={Intro}>
                <BackLink href={&url::SellerListings::default().href()} label={p.same_earnings_back()} />
                <h1 class={PageTitle {}}>{p.same_earnings_title()}</h1>
                <p>{p.same_earnings_intro()}</p>
                <p class={Muted}>{p.same_earnings_changes_nothing()}</p>
            </header>
            if screen.wrong() {
                <p class={Callout::WARNING} role="alert">{p.same_earnings_wrong()}</p>
            } else if screen.refused {
                <p class={Callout::WARNING} role="alert">{p.same_earnings_refused()}</p>
            } else if screen.missing() {
                <p class={Callout::INFO} role="status">{p.same_earnings_store_fees()}</p>
            }
            if let Some(preview) = &screen.preview { <Totals p={p} preview={preview} /> }
            <Choices p={p} screen={screen} />
            if let Some(preview) = &screen.preview { <Listings p={p} screen={screen} preview={preview} /> }
        </section>
    }
}

#[component(css = SameEarningsPage)]
fn Totals<'a>(p: Pilot, preview: &'a EarningsPreview) -> impl Render {
    let totals = &preview.totals;
    let unpriced = totals.unpriced.values().sum::<u64>();
    html! {
        <section class={Summary} aria-labelledby="earnings-totals">
            if totals.units == 0 {
                <h2 id="earnings-totals" class={PartTitle {}}>{p.same_earnings_none()}</h2>
            } else {
                <h2 id="earnings-totals" class={PartTitle {}}>{p.same_earnings_totals(totals.units)}</h2>
                <div class={Channels}>
                    for (channel, total) in totals.channels.each() {
                        <div class={Channel}>
                            <h3 class={SubTitle {}}>{channel_name(p, channel)}</h3>
                            <Amounts
                                p={p}
                                price={total.price_minor}
                                fees={total.fees_minor}
                                keeps={total.keeps_minor}
                                alone={total.alone_minor}
                            />
                            <LimitCounts p={p} counts={&total.limits} />
                        </div>
                    }
                </div>
                <p class={Muted}>{p.same_earnings_alone_note()}</p>
            }
            if unpriced > 0 { <p>{p.same_earnings_unpriced(unpriced)}</p> }
            if preview.listings_left_out > 0 { <p>{p.same_earnings_left_out(preview.listings_left_out)}</p> }
        </section>
    }
}

#[component(css = SameEarningsPage)]
fn LimitCounts<'a>(p: Pilot, counts: &'a std::collections::BTreeMap<String, u64>) -> impl Render {
    let count = |limit: &str| counts.get(limit).copied().unwrap_or_default();
    let (kept, stopped, lowest) = (count("never-above-reference"), count("most-below"), count("lowest-price"));
    html! {
        if kept > 0 { <p class={Muted}>{p.same_earnings_kept_count(kept)}</p> }
        if stopped > 0 { <p class={Muted}>{p.same_earnings_stopped_count(stopped)}</p> }
        if lowest > 0 { <p class={Muted}>{p.same_earnings_lowest_count(lowest)}</p> }
    }
}

/// The four amounts of a channel, for one card or all of them.
#[component(css = SameEarningsPage)]
fn Amounts(p: Pilot, price: i64, fees: i64, keeps: i64, alone: i64) -> impl Render {
    html! {
        <dl class={Figures}>
            <div>
                <dt>{p.same_earnings_price()}</dt>
                <dd class={Strong}>{dollars(p, price)}</dd>
            </div>
            <div>
                <dt>{p.same_earnings_fees()}</dt>
                <dd>{dollars(p, fees)}</dd>
            </div>
            <div>
                <dt>{p.same_earnings_keep()}</dt>
                <dd class={Strong}>{dollars(p, keeps)}</dd>
            </div>
            <div>
                <dt>{p.same_earnings_alone()}</dt>
                <dd>{dollars(p, alone)}</dd>
            </div>
        </dl>
    }
}

#[component(css = SameEarningsPage)]
fn Choices<'a>(p: Pilot, screen: &'a EarningsScreen) -> impl Render {
    let f = Place::FIELDS;
    let (reference, rules) = (&screen.request.reference, &screen.request.rules);
    let (rest, fee) = (rules.rest_of_order_minor, rules.fees.tcgplayer.order_fee_minor);
    // A $5.00 card's part of an order with the rest beside it.
    let share = (fee * 500 + (500 + rest) / 2) / (500 + rest);
    let (rest, share, fee) = (dollars(p, rest), dollars(p, share), dollars(p, fee));
    let tcgplayer_plan = screen.place.tcgplayer_plan.as_deref().unwrap_or("standard");
    let ebay_plan = screen.place.ebay_plan.as_deref().unwrap_or("no-store");
    html! {
        <form class={Form} method="get" action={url::SameEarnings::default()}>
            <h2 class={PartTitle {}}>{p.same_earnings_choices()}</h2>
            <div class={Fields}>
                <Reference name={f.raw} label={p.same_earnings_raw()} chosen={&reference.raw} p={p} />
                <Reference name={f.graded} label={p.same_earnings_graded()} chosen={&reference.graded} p={p} />
                <label class={Field}>
                    <span>{p.same_earnings_tcgplayer_plan()}</span>
                    <select name={f.tcgplayer_plan}>
                        <option value="standard" selected={tcgplayer_plan != "pro"}>{p.same_earnings_standard()}</option>
                        <option value="pro" selected={tcgplayer_plan == "pro"}>{p.same_earnings_pro()}</option>
                    </select>
                </label>
                <label class={Field}>
                    <span>{p.same_earnings_ebay_plan()}</span>
                    <select name={f.ebay_plan}>
                        <option value="no-store" selected={ebay_plan != "store"}>{p.same_earnings_no_store()}</option>
                        <option value="store" selected={ebay_plan == "store"}>{p.same_earnings_store()}</option>
                    </select>
                </label>
            </div>
            <p class={Muted}>{p.same_earnings_ebay_never()}</p>
            <div class={Fields}>
                for figure in &screen.general { <FigureField p={p} figure={figure} /> }
            </div>
            <p class={Muted}>
                {p.same_earnings_example(pilot::SameEarningsExample { rest: &rest, share: &share, fee: &fee })}
            </p>
            <details class={Fees} open={screen.corrected() || screen.ebay_unread}>
                <summary>{p.same_earnings_correct()}</summary>
                <p class={Muted}>{p.same_earnings_published(&rules.fees.tcgplayer.as_of)}</p>
                <fieldset class={Group}>
                    <legend>{p.same_earnings_tcgplayer()}</legend>
                    <div class={Fields}>
                        for figure in &screen.tcgplayer { <FigureField p={p} figure={figure} /> }
                    </div>
                </fieldset>
                <fieldset class={Group}>
                    <legend>{p.same_earnings_ebay()}</legend>
                    <div class={Fields}>
                        for figure in &screen.ebay { <FigureField p={p} figure={figure} /> }
                    </div>
                </fieldset>
            </details>
            <div>
                <button type="submit" class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}>
                    {p.same_earnings_show()}
                </button>
            </div>
        </form>
    }
}

/// Which channel's price stays.
#[component(css = SameEarningsPage)]
fn Reference<'a>(name: FieldName<String>, label: &'a str, chosen: &'a str, p: Pilot) -> impl Render {
    html! {
        <label class={Field}>
            <span>{label}</span>
            <select name={name}>
                for channel in ["tcgplayer", "ebay"] {
                    <option value={channel} selected={channel == chosen}>{channel_name(p, channel)}</option>
                }
            </select>
        </label>
    }
}

/// A number with the figure used while it is empty.
#[component(css = SameEarningsPage)]
fn FigureField<'a>(p: Pilot, figure: &'a Figure) -> impl Render {
    let hint = format!("{}-hint", figure.name);
    let used = figure.published.map(|value| if figure.percent { format!("{}%", percent(value)) } else { dollars(p, value) });
    html! {
        <label class={Field}>
            <span>{figure.label}</span>
            <span class={Typed}>
                if !figure.percent { <span aria-hidden="true">{"$"}</span> }
                <input
                    type="text"
                    name={figure.name}
                    value={&figure.typed}
                    inputmode="decimal"
                    autocomplete="off"
                    aria-invalid={figure.wrong.then_some("true")}
                    aria-describedby={&hint}
                >
                if figure.percent { <span aria-hidden="true">{"%"}</span> }
            </span>
            <span id={&hint} class={(figure.wrong.then_some(Wrong), (!figure.wrong).then_some(Muted))}>
                if figure.wrong {
                    {if figure.percent { p.same_earnings_wrong_percent() } else { p.same_earnings_wrong_amount() }}
                } else if let Some(used) = &used {
                    {p.same_earnings_used(used)}
                } else {
                    {p.same_earnings_unset()}
                }
            </span>
        </label>
    }
}

#[component(css = SameEarningsPage)]
fn Listings<'a>(p: Pilot, screen: &'a EarningsScreen, preview: &'a EarningsPreview) -> impl Render {
    let (total, offset) = (preview.totals.listings, screen.offset);
    html! {
        if total > 0 {
            <section class={Summary} aria-labelledby="earnings-listings">
                <h2 id="earnings-listings" class={PartTitle {}}>{p.same_earnings_listings()}</h2>
                <ul class={List}>
                    for row in &preview.items { <Row p={p} screen={screen} row={row} /> }
                </ul>
                if total > PAGE {
                    <nav class={Pages} aria-label={p.same_earnings_pages()}>
                        if offset > 0 {
                            <a
                                class={outline()}
                                href={url::SameEarnings { place: screen.place.at(offset.saturating_sub(PAGE)) }}
                            >
                                {p.inventory_previous()}
                            </a>
                        }
                        <span>
                            {p.unlisted_stock_shown(pilot::UnlistedStockShown {
                                first: p.number((offset + 1).min(total)),
                                last: p.number((offset + PAGE).min(total)),
                                total: p.number(total),
                            })}
                        </span>
                        if let Some(next) = preview.next_offset {
                            <a class={outline()} href={url::SameEarnings { place: screen.place.at(next) }}>
                                {p.inventory_next()}
                            </a>
                        }
                    </nav>
                }
            </section>
        }
    }
}

#[component(css = SameEarningsPage)]
fn Row<'a>(p: Pilot, screen: &'a EarningsScreen, row: &'a EarningsRow) -> impl Render {
    let name = row.title.as_deref().unwrap_or(p.unlisted_stock_untitled());
    let about = options(row.summary.as_deref()).into_iter().collect::<Vec<_>>().join(" \u{b7} ");
    html! {
        <li class={Listing}>
            <div class={Intro}>
                <h3 class={SubTitle {}}>
                    <a href={url::SellerListing { id: &row.listing_id, place: Default::default() }}>{name}</a>
                </h3>
                if !about.is_empty() { <p class={Muted}>{about}</p> }
                if row.units > 1 { <p class={Muted}>{p.unlisted_stock_quantity(row.units)}</p> }
            </div>
            if let Some(channels) = &row.channels {
                <div class={Channels}>
                    for (channel, earnings) in channels.each() {
                        <div class={Channel}>
                            <h4 class={Name}>
                                {channel_name(p, channel)}
                                if channel == row.reference && earnings.limit.is_none() {
                                    {" "}<span class={Muted}>{p.same_earnings_stays()}</span>
                                }
                            </h4>
                            <Amounts
                                p={p}
                                price={earnings.price_minor}
                                fees={earnings.fees_minor}
                                keeps={earnings.keeps_minor}
                                alone={earnings.alone_minor}
                            />
                            <Limit p={p} screen={screen} earnings={earnings} reference={&row.reference} />
                        </div>
                    }
                </div>
            } else {
                <p>{reason(p, row.reason.as_deref().unwrap_or_default())}</p>
            }
        </li>
    }
}

/// Why a price leaves more or less than the channel whose price stays.
#[component(css = SameEarningsPage)]
fn Limit<'a>(p: Pilot, screen: &'a EarningsScreen, earnings: &'a ChannelEarnings, reference: &'a str) -> impl Render {
    html! {
        match earnings.limit.as_deref() {
            Some("never-above-reference") => {
                <p class={Muted}>{p.same_earnings_kept(channel_name(p, reference))}</p>
            }
            Some("most-below") => {
                <p class={Muted}>{p.same_earnings_stopped(&percent(screen.request.rules.most_below_bps))}</p>
            }
            Some("lowest-price") => { <p class={Muted}>{p.same_earnings_at_lowest()}</p> }
            _ => {}
        }
    }
}
