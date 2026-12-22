//! The listings that differ on a sales channel (see `listing_differences`): the changed ones, with
//! one action for all of them and a choice on each; then the ones that may have sold, each on its
//! own. Every choice is a form that posts to the page, so it works without JavaScript.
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

use super::provider_word;
use crate::{
    api::{ListingDifference, ListingSide},
    app::url,
    listing_differences::{DifferencesForm, DifferencesScreen},
    text::{ChannelsMsg, Pilot, pilot},
};

#[derive(Id)]
pub struct ListingDifferencesId;

#[component(css)]
pub fn ListingDifferencesPage<'a>(t: ChannelsMsg, p: Pilot, screen: &'a DifferencesScreen) -> impl Patch {
    let found = &screen.differences;
    let channel = provider_word(t, &found.provider_key);
    let (sold, changed): (Vec<_>, Vec<_>) = found.rows.iter().partition(|row| row.maybe_sold);
    let shown = found.rows.len() as u64;
    let compared = found.compared_at.as_deref().map(|at| {
        parse_timestamp(at).map_or_else(|| at.to_owned(), |at| p.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string())
    });
    html! {
        <section id={ListingDifferencesId} class={(Page, screen.noticed.then_some(Noticed))}>
            <header class={Intro}>
                <a class={Back} href={url::ChannelConnection { id: &screen.id, place: Default::default() }}>
                    <Icon glyph={glyphs::CHEVRON_LEFT} />
                    {p.listing_differences_back(channel)}
                </a>
                <h1 class={Title}>{p.listing_differences_title(channel)}</h1>
                if let Some(at) = &compared {
                    <p class={Muted}>
                        if found.incomplete {
                            {p.listing_differences_incomplete(pilot::ListingDifferencesIncomplete { at, channel })}
                        } else {
                            {p.listing_differences_compared(at)}
                        }
                    </p>
                }
            </header>
            <div role="status">
                if let Some((saved, words)) = &screen.said {
                    <p class={if *saved { Saved } else { Warning }}>{words}</p>
                }
            </div>
            if compared.is_none() {
                <p>{p.listing_differences_not_yet(channel)}</p>
            } else if found.total == 0 {
                <p>{p.listing_differences_none(channel)}</p>
            }
            if shown > 0 && !screen.manage { <p class={Muted}>{p.listing_differences_read_only()}</p> }
            if !changed.is_empty() {
                <section class={Group} aria-labelledby="differences-changed">
                    <h2 id="differences-changed" class={PartTitle}>{p.listing_differences_changed(channel)}</h2>
                    <p class={Muted}>{p.listing_differences_changed_hint()}</p>
                    if screen.manage && changed.len() > 1 {
                        <Answer
                            screen={screen}
                            rows={&changed}
                            decision="restore"
                            variant={ButtonVariant::Primary}
                            size={ButtonSize::Md}
                            label={&p.listing_differences_restore_all(&p.number(changed.len() as u64).to_string()).to_string()}
                        />
                    }
                    <Rows p={p} channel={channel} screen={screen} rows={&changed} />
                </section>
            }
            if !sold.is_empty() {
                <section class={Group} aria-labelledby="differences-sold">
                    <h2 id="differences-sold" class={PartTitle}>{p.listing_differences_sold(channel)}</h2>
                    <p class={Muted}>{p.listing_differences_sold_hint()}</p>
                    <Rows p={p} channel={channel} screen={screen} rows={&sold} />
                </section>
            }
            if found.total > shown {
                <p class={Muted}>
                    {p.listing_differences_more(pilot::ListingDifferencesMore { shown: p.number(shown), total: p.number(found.total) })}
                </p>
            }
            if found.other_count > 0 {
                <p>{p.listing_differences_unmatched(pilot::ListingDifferencesUnmatched { count: found.other_count, channel })}</p>
            }
        </section>
    }
}

#[component(css = ListingDifferencesPage)]
fn Rows<'a>(p: Pilot, channel: &'a str, screen: &'a DifferencesScreen, rows: &'a [&'a ListingDifference]) -> impl Render {
    html! {
        <ul class={List}>
            for row in rows {
                let name = row.title.as_deref().unwrap_or(p.listing_differences_untitled());
                <li class={Listing}>
                    <div>
                        <h3 class={Name}>{name}</h3>
                        if let Some(detail) = &row.detail { <p class={Muted}>{detail}</p> }
                    </div>
                    <dl class={Sides}>
                        <Side p={p} name={channel} row={row} side={&row.on_channel} />
                        <Side p={p} name={p.listing_differences_chase_sets()} row={row} side={&row.in_chase_sets} />
                    </dl>
                    if screen.manage {
                        <div class={Actions} role="group" aria-label={name}>
                            <Answer
                                screen={screen}
                                rows={&[*row]}
                                decision="restore"
                                variant={ButtonVariant::Outline}
                                size={ButtonSize::Sm}
                                label={p.listing_differences_restore()}
                            />
                            <Answer
                                screen={screen}
                                rows={&[*row]}
                                decision="keep"
                                variant={ButtonVariant::Ghost}
                                size={ButtonSize::Sm}
                                label={p.listing_differences_keep()}
                            />
                        </div>
                    }
                </li>
            }
        </ul>
    }
}

/// One side's price and quantity, with what differs from the other side standing out.
#[component(css = ListingDifferencesPage)]
fn Side<'a>(p: Pilot, name: &'a str, row: &'a ListingDifference, side: &'a ListingSide) -> impl Render {
    let (here, there) = (&row.on_channel, &row.in_chase_sets);
    let price = match (platform::money::decimal(&side.price), Currency::parse(row.currency.trim())) {
        (Some(amount), Some(currency)) => p.money(amount, currency).to_string(),
        _ => side.price.clone(),
    };
    html! {
        <div>
            <dt>{name}</dt>
            <dd>
                <span class={(here.price != there.price).then_some(Differs)}>{price}</span>
                <span class={(here.quantity != there.quantity).then_some(Differs)}>
                    {p.listing_differences_for_sale(side.quantity)}
                </span>
            </dd>
        </div>
    }
}

#[component(css = ListingDifferencesPage)]
fn Answer<'a>(
    screen: &'a DifferencesScreen,
    rows: &'a [&'a ListingDifference],
    decision: &'static str,
    variant: ButtonVariant,
    size: ButtonSize,
    label: &'a str,
) -> impl Render {
    let f = DifferencesForm::FIELDS;
    html! {
        <form method="post" action={url::ChannelDifferences { id: &screen.id }} data-patch>
            <input type="hidden" name={f.decision} value={decision}>
            for row in rows { <input type="hidden" name={f.keys} value={&row.key}> }
            <button type="submit" class={Button { variant, size }}>{label}</button>
        </form>
    }
}
