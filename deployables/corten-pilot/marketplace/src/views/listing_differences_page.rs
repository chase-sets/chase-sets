//! The listings that differ on a sales channel (see `listing_differences`): the changed ones, with
//! one action for all of them and a choice on each; then the ones that may have sold, each on its
//! own; then the ones that ended there. Every choice is a form that posts to the page, so it works
//! without JavaScript.
use corten::{i18n::Currency, prelude::*};
use platform::{
    callout::Callout,
    heading::{BackLink, PageTitle, PartTitle, SubTitle},
    ui::button::{Button, ButtonSize, ButtonVariant},
};

use super::provider_word;
use crate::{
    api::{EndedListing, ListingDifference, ListingSide},
    app::url,
    clock::Clock,
    listing_differences::{DifferencesForm, DifferencesScreen},
    text::{ChannelsMsg, Pilot, pilot},
};

#[derive(Id)]
pub struct ListingDifferencesId;

#[component(css)]
pub fn ListingDifferencesPage<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, screen: &'a DifferencesScreen) -> impl Patch {
    let found = &screen.differences;
    let channel = provider_word(t, &found.provider_key);
    // eBay takes a change by itself. Other channels take theirs when the seller next syncs.
    let ebay = found.provider_key == "ebay";
    let ended = &found.ended;
    let (sold, changed): (Vec<_>, Vec<_>) = found.rows.iter().partition(|row| row.maybe_sold);
    let shown = found.rows.len() as u64;
    let compared = found.compared_at.as_deref().map(|at| clock.moment(at));
    html! {
        <section id={ListingDifferencesId} class={(Page, screen.noticed.then_some(Noticed))}>
            <header class={Intro}>
                <BackLink
                    href={&url::ChannelConnection { id: &screen.id, place: Default::default() }.href()}
                    label={&p.listing_differences_back(channel).to_string()}
                />
                <h1 class={PageTitle {}}>{p.listing_differences_title(channel)}</h1>
                if let Some(at) = &compared {
                    <p class={Muted}>
                        if found.incomplete && ebay {
                            {p.listing_differences_incomplete_ebay(at)}
                        } else if found.incomplete {
                            {p.listing_differences_incomplete(pilot::ListingDifferencesIncomplete { at, channel })}
                        } else {
                            {p.listing_differences_compared(at)}
                        }
                    </p>
                }
            </header>
            <div role="status">
                if let Some((saved, words)) = &screen.said {
                    <p class={if *saved { Callout::SUCCESS } else { Callout::WARNING }}>{words}</p>
                }
            </div>
            if ended.total == 0 {
                if compared.is_some() {
                    if found.total == 0 { <p>{p.listing_differences_none(channel)}</p> }
                } else if ebay {
                    <p>{p.listing_differences_not_yet_ebay()}</p>
                } else {
                    <p>{p.listing_differences_not_yet(channel)}</p>
                }
            }
            if (shown > 0 || ended.total > 0) && !screen.manage { <p class={Muted}>{p.listing_differences_read_only()}</p> }
            if !changed.is_empty() {
                <section class={Group} aria-labelledby="differences-changed">
                    <h2 id="differences-changed" class={PartTitle {}}>{p.listing_differences_changed(channel)}</h2>
                    <p class={Muted}>
                        if ebay { {p.listing_differences_changed_hint_ebay()} } else { {p.listing_differences_changed_hint()} }
                    </p>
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
                    <h2 id="differences-sold" class={PartTitle {}}>{p.listing_differences_sold(channel)}</h2>
                    <p class={Muted}>{p.listing_differences_sold_hint()}</p>
                    <Rows p={p} channel={channel} screen={screen} rows={&sold} />
                </section>
            }
            if found.total > shown {
                <p class={Muted}>
                    {p.listing_differences_more(pilot::ListingDifferencesMore { shown: p.number(shown), total: p.number(found.total) })}
                </p>
            }
            if !ended.rows.is_empty() {
                <section class={Group} aria-labelledby="differences-ended">
                    <h2 id="differences-ended" class={PartTitle {}}>{p.listing_differences_ended(channel)}</h2>
                    <p class={Muted}>{p.listing_differences_ended_hint(channel)}</p>
                    <p class={Actions}>
                        <a href={url::EbayNewListings { id: &screen.id }}>{p.listing_differences_ended_list_again()}</a>
                        <a href={url::EbayMatches { id: &screen.id, place: Default::default() }}>
                            {p.listing_differences_ended_check()}
                        </a>
                    </p>
                    <ul class={List}>
                        for row in &ended.rows { <Ended p={p} clock={clock} screen={screen} row={row} /> }
                    </ul>
                    if ended.total > ended.rows.len() as u64 {
                        <p class={Muted}>
                            {p.listing_differences_more(pilot::ListingDifferencesMore {
                                shown: p.number(ended.rows.len() as u64),
                                total: p.number(ended.total),
                            })}
                        </p>
                    }
                </section>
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
                        <h3 class={SubTitle {}}>{name}</h3>
                        if let Some(detail) = &row.detail { <p class={Muted}>{detail}</p> }
                        if let Some(id) = row.listing_id.as_deref() {
                            <p class={Muted}>
                                <a href={url::SellerListing { id, place: Default::default() }}>{p.listing_differences_edit()}</a>
                            </p>
                            // Sales there are already taken off, so these are more than there is to sell.
                            if row.on_channel.quantity > row.in_chase_sets.quantity {
                                <p class={Differs}>{p.listing_differences_more_there(channel)}</p>
                            }
                        }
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

/// A listing that ended on the channel. It stays for sale here, whatever the seller answers.
#[component(css = ListingDifferencesPage)]
fn Ended<'a>(p: Pilot, clock: Clock, screen: &'a DifferencesScreen, row: &'a EndedListing) -> impl Render {
    let name = row.title.as_deref().unwrap_or(p.listing_differences_untitled());
    let f = DifferencesForm::FIELDS;
    html! {
        <li class={Listing}>
            <div>
                <h3 class={SubTitle {}}>{name}</h3>
                if let Some(detail) = &row.detail { <p class={Muted}>{detail}</p> }
            </div>
            <p class={Muted}>{p.listing_differences_ended_noticed(&clock.moment(&row.ended_at))}</p>
            if screen.manage {
                <form method="post" action={url::ChannelDifferences { id: &screen.id }} data-patch>
                    <input type="hidden" name={f.decision} value="keep">
                    <input type="hidden" name={f.keys} value={&row.key}>
                    <button
                        type="submit"
                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                        aria-label={p.listing_differences_ended_seen_name(name).to_string()}
                    >
                        {p.listing_differences_ended_seen()}
                    </button>
                </form>
            }
        </li>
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
