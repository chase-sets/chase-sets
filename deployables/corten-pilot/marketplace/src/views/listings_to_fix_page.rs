//! Listings to fix (see `listings_to_fix`): what stops a whole channel, the cards never put on
//! sale, then the stuck listings under what is wrong with them, each with one link to where it is
//! fixed. Every control is a link, so it works without JavaScript.
use corten::prelude::*;
use platform::{
    callout::Callout,
    heading::{BackLink, PageTitle, PartTitle, SubTitle},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        chip::{Chip, Chips},
    },
};

use super::provider_word;
use crate::{
    api::{ConnectionToFix, ListingToFix},
    app::url,
    listings_to_fix::{Place, Screen},
    text::{ChannelsMsg, Pilot, pilot},
};

/// What is wrong and what the seller does about it. A reason this page doesn't know yet still says
/// that the listing needs a look.
fn words(p: Pilot, reason: &str) -> (&'static str, &'static str) {
    match reason {
        "result-unknown" => (p.listings_to_fix_unknown(), p.listings_to_fix_unknown_hint()),
        "not-removed" => (p.listings_to_fix_not_removed(), p.listings_to_fix_not_removed_hint()),
        "change-failed" => (p.listings_to_fix_failed(), p.listings_to_fix_failed_hint()),
        "price" => (p.listings_to_fix_price(), p.listings_to_fix_price_hint()),
        "price-or-quantity" => (p.listings_to_fix_quantity(), p.listings_to_fix_quantity_hint()),
        "no-market-price" => (p.listings_to_fix_market(), p.listings_to_fix_market_hint()),
        "text" => (p.listings_to_fix_text(), p.listings_to_fix_text_hint()),
        "details" => (p.listings_to_fix_details(), p.listings_to_fix_details_hint()),
        "product-several" => (p.listings_to_fix_several(), p.listings_to_fix_several_hint()),
        "product-unknown" => (p.listings_to_fix_product(), p.listings_to_fix_product_hint()),
        "other-change-waiting" => (p.listings_to_fix_waiting(), p.listings_to_fix_waiting_hint()),
        "not-on-channel" => (p.listings_to_fix_absent(), p.listings_to_fix_absent_hint()),
        "listed-twice" => (p.listings_to_fix_twice(), p.listings_to_fix_twice_hint()),
        _ => (p.listings_to_fix_other(), p.listings_to_fix_other_hint()),
    }
}

/// Where a listing is fixed, and what the link there says.
fn fix(t: ChannelsMsg, p: Pilot, row: &ListingToFix) -> (String, String) {
    let listing = url::SellerListing { id: &row.listing_id, place: Default::default() }.href().to_string();
    let sync = |id: &str| url::ChannelPublication { id, place: Default::default() }.href().to_string();
    let channel = row.provider_key.as_deref().map(|provider| provider_word(t, provider)).unwrap_or_default();
    match (row.reason.as_str(), row.connection_id.as_deref()) {
        ("price", _) => (listing, p.listings_to_fix_price_action().to_owned()),
        ("price-or-quantity", _) => (listing, p.listings_to_fix_quantity_action().to_owned()),
        ("text", Some(id)) => (sync(id), p.listings_to_fix_text_action().to_owned()),
        ("details", Some(id)) => (sync(id), p.listings_to_fix_details_action().to_owned()),
        ("product-several" | "product-unknown", _) => {
            (url::SupportList::default().href().to_string(), p.listings_to_fix_support().to_owned())
        }
        ("other-change-waiting" | "not-on-channel" | "not-removed", Some(id)) => (
            url::ChannelConnection { id, place: Default::default() }.href().to_string(),
            p.listings_to_fix_open_channel(channel).to_string(),
        ),
        _ => (listing, p.listings_to_fix_open().to_owned()),
    }
}

#[component(css)]
pub fn ListingsToFixPage<'a>(t: ChannelsMsg, p: Pilot, screen: &'a Screen) -> impl Render {
    let found = &screen.found;
    let place = &screen.place;
    let unmatched = screen.unmatched.unwrap_or_default();
    let (channels, reasons) = (screen.channels(), screen.reasons());
    let filtered = place.connection().is_some() || place.reason().is_some();
    // Channels answers in the order of the reasons, so each one's rows are together.
    let groups: Vec<&[ListingToFix]> = found.items.chunk_by(|a, b| a.reason == b.reason).collect();
    html! {
        <div class={Page}>
            <header class={Intro}>
                <BackLink href={&url::Channels::default().href()} label={t.connections_back()} />
                <h1 class={PageTitle {}}>{p.listings_to_fix_title()}</h1>
                <p class={Muted}>{p.listings_to_fix_intro()}</p>
            </header>
            if screen.nothing() {
                <p>{p.listings_to_fix_none()}</p>
            }
            for stopped in screen.stopped() { <Stopped t={t} p={p} stopped={stopped} /> }
            if screen.unmatched.is_none() {
                <p>{p.listings_to_fix_unmatched_unread()}</p>
            }
            if found.drafts > 0 || unmatched > 0 {
                <ul class={Lines}>
                    if found.drafts > 0 {
                        <li>
                            <span>{p.listings_to_fix_drafts(found.drafts)}</span>
                            <a href={drafts()}>{p.listings_to_fix_drafts_open()}</a>
                        </li>
                    }
                    if unmatched > 0 {
                        <li>
                            <span>{p.listings_to_fix_unmatched(unmatched)}</span>
                            <a href={url::SkuReview::default()}>{p.listings_to_fix_unmatched_open()}</a>
                        </li>
                    }
                </ul>
            }
            if channels.len() > 1 || (filtered && !channels.is_empty()) {
                <nav class={Chips {}} aria-label={p.listings_to_fix_by_channel()}>
                    <a
                        class={Chip {}}
                        href={Place::of(None, place.reason())}
                        aria-current={place.connection().is_none().then_some("page")}
                    >
                        {p.listings_to_fix_all_channels()}
                    </a>
                    for (id, provider, count) in &channels {
                        <a
                            class={Chip {}}
                            href={Place::of(Some(*id), place.reason())}
                            aria-current={(place.connection() == Some(*id)).then_some("page")}
                        >
                            {counted(p, provider_word(t, provider), *count)}
                        </a>
                    }
                </nav>
            }
            if reasons.len() > 1 || (filtered && !reasons.is_empty()) {
                <nav class={Chips {}} aria-label={p.listings_to_fix_by_reason()}>
                    <a
                        class={Chip {}}
                        href={Place::of(place.connection(), None)}
                        aria-current={place.reason().is_none().then_some("page")}
                    >
                        {p.listings_to_fix_all_reasons()}
                    </a>
                    for (reason, count) in &reasons {
                        if *count > 0 || place.reason() == Some(*reason) {
                            <a
                                class={Chip {}}
                                href={Place::of(place.connection(), Some(*reason))}
                                aria-current={(place.reason() == Some(*reason)).then_some("page")}
                            >
                                {counted(p, words(p, reason).0, *count)}
                            </a>
                        }
                    }
                </nav>
            }
            if groups.is_empty() && filtered {
                <p>
                    {p.listings_to_fix_none_here()} " " <a href={url::ListingsToFix::default()}>{p.listings_to_fix_show_all()}</a>
                </p>
            }
            for rows in groups {
                let (title, hint) = words(p, &rows[0].reason);
                let id = format!("fix-{}", rows[0].reason);
                <section class={Group} aria-labelledby={&id}>
                    <h2 id={&id} class={PartTitle {}}>{title}</h2>
                    <p class={Muted}>{hint}</p>
                    <ul class={List}>
                        for row in rows { <Row t={t} p={p} row={row} /> }
                    </ul>
                </section>
            }
            if let Some(cursor) = found.next_cursor.as_deref() {
                <p>
                    <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={place.next(cursor)}>
                        {p.listings_to_fix_more()}
                    </a>
                </p>
            }
        </div>
    }
}

fn counted(p: Pilot, name: &str, count: u64) -> String {
    p.listings_to_fix_counted(pilot::ListingsToFixCounted { name, count: p.number(count) }).to_string()
}

/// The seller's listings that were never put on sale.
fn drafts() -> url::SellerListings {
    url::SellerListings { place: crate::seller_listings::Place { status: Some("draft".to_owned()), ..Default::default() } }
}

/// What stops a channel for all its listings, said once.
#[component(css = ListingsToFixPage)]
fn Stopped<'a>(t: ChannelsMsg, p: Pilot, stopped: &'a ConnectionToFix) -> impl Render {
    let channel = provider_word(t, &stopped.provider_key);
    let id = stopped.connection_id.as_str();
    let connection = || url::ChannelConnection { id, place: Default::default() }.href().to_string();
    let (title, hint, action, href) = match stopped.problem.as_str() {
        "sync-not-started" => (
            p.listings_to_fix_not_started(channel).to_string(),
            p.listings_to_fix_not_started_hint(channel).to_string(),
            p.listings_to_fix_not_started_open().to_owned(),
            url::ChannelPublication { id, place: Default::default() }.href().to_string(),
        ),
        "sign-in" => (
            p.listings_to_fix_sign_in(channel).to_string(),
            p.listings_to_fix_sign_in_hint(pilot::ListingsToFixSignInHint { count: stopped.listings, channel }).to_string(),
            p.listings_to_fix_open_channel(channel).to_string(),
            connection(),
        ),
        _ => (
            p.listings_to_fix_reconnect(channel).to_string(),
            p.listings_to_fix_reconnect_hint(stopped.listings).to_string(),
            p.listings_to_fix_open_channel(channel).to_string(),
            connection(),
        ),
    };
    html! {
        <section class={Callout::WARNING}>
            <h2 class={SubTitle {}}>{title}</h2>
            <p>{hint}</p>
            <p><a href={href}>{action}</a></p>
        </section>
    }
}

#[component(css = ListingsToFixPage)]
fn Row<'a>(t: ChannelsMsg, p: Pilot, row: &'a ListingToFix) -> impl Render {
    let name = row.title.as_deref().unwrap_or(p.listing_differences_untitled());
    let detail: Vec<&str> = [row.subtitle.as_deref(), row.detail.as_deref()].into_iter().flatten().collect();
    let channel = match row.provider_key.as_deref() {
        Some(provider) => provider_word(t, provider),
        None => p.listings_to_fix_every_channel(),
    };
    let (href, action) = fix(t, p, row);
    html! {
        <li class={Listing}>
            <div>
                <h3 class={SubTitle {}}>
                    <a href={url::SellerListing { id: &row.listing_id, place: Default::default() }}>{name}</a>
                </h3>
                if !detail.is_empty() { <p class={Muted}>{detail.join(" \u{b7} ")}</p> }
            </div>
            <p><span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{channel}</span></p>
            <a
                class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                href={href}
                aria-label={p.listings_to_fix_action_for(pilot::ListingsToFixActionFor { action: &action, title: name }).to_string()}
            >
                {&action}
            </a>
        </li>
    }
}
