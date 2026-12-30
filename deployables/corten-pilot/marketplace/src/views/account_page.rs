//! An account's public page: who it is, how it is rated, what it is selling now, and the reviews left
//! after its orders, by role. What it is selling comes before the reviews, as that is what most people
//! open the page for. An account with neither yet says so once.
use corten::prelude::*;
use platform::{
    buttons::{outline, primary},
    heading::{PageTitle, PartTitle, SubTitle},
    numeric_value::MoneyDisplay,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        card::{CardPanel, CardSize, CardSurface},
        empty_state::EmptyState,
        segmented::{SegmentedLinks, SegmentedWidth},
    },
};

use super::{
    on_public,
    pager::Pager,
    printing_line::PrintingLine,
    product_options::options_text,
    review_card::{
        Rated, RatingPanels, ReportReview, ReviewActions, ReviewCard, ReviewHead, ReviewList, ReviewWords, Scored, someone,
    },
};
use crate::{
    accounts::{AccountScreen, REVIEWS_PER_PAGE, Role},
    api::{AccountListing, AccountReview, PublicAccount},
    app::url,
    clock::Clock,
    items::Address,
    text::{AccountMsg, Pilot, ReviewsMsg, pilot},
};

/// The reviews, which the role and page links go to.
#[derive(Id)]
pub struct FeedbackId;

#[derive(Id)]
struct FeedbackRoleId<'a>(&'a str);
/// The page, which `<corten-live>` replaces with Account unavailable once the account is not active.
#[derive(Id)]
pub struct AccountPageId;
/// The account's standing, drawn again on each change to the account.
#[derive(Id)]
pub struct AccountHeadId;
/// The active listings (or that there are none), drawn again on each change to the account.
#[derive(Id)]
pub struct AccountListingsId;

/// A review, so a redirect after its report can bring the browser back to it.
#[derive(Id)]
pub struct ReviewId<'a>(pub &'a str);

/// Whether anyone has reviewed the account, in either role.
fn reviewed(account: &PublicAccount) -> bool {
    account.review_count_as_seller + account.review_count_as_buyer + account.reviews.total > 0
}

/// Whether the account has no active listing, rather than none on this page of them.
fn nothing_listed(screen: &AccountScreen) -> bool {
    screen.account.listings.is_empty() && screen.listings.is_none()
}

/// Where a listing ships from (`buyerFulfillmentLabel`), by its location's code, when the code says.
fn ships_from(t: AccountMsg, code: Option<&str>) -> Option<String> {
    let code = code?.trim().to_ascii_uppercase();
    if code.starts_with("STL") {
        Some(t.page_ships_from("St. Louis, MO").to_string())
    } else if code.starts_with("CHI") {
        Some(t.page_ships_from("Chicago, IL").to_string())
    } else {
        None
    }
}

/// A listing's purchase limit (`purchaseLimitLabel`), the strictest kind first.
fn limit(p: Pilot, listing: &AccountListing) -> Option<String> {
    let some = |n: Option<u64>| n.filter(|n| *n > 0);
    if let Some(n) = some(listing.max_units_per_customer_account) {
        return Some(p.account_limit_customer(n).to_string());
    }
    if let Some(n) = some(listing.max_units_per_day) {
        return Some(p.account_limit_day(n).to_string());
    }
    some(listing.max_units_per_order).map(|n| p.account_limit_order(n).to_string())
}

/// A listing's price (`formatMoney`), or "Price unavailable" without a currency.
fn price(t: AccountMsg, listing: &AccountListing) -> MoneyDisplay {
    let amount = match (listing.price_currency_code.as_deref(), platform::money::decimal(&listing.price_amount)) {
        (Some(code), Some(amount)) => match corten::i18n::Currency::parse(code.trim()) {
            Some(currency) => t.money(amount, currency).to_string(),
            None => format!("{} {}", listing.price_amount, code.trim().to_ascii_uppercase()),
        },
        (Some(code), None) => format!("{} {}", listing.price_amount, code.trim().to_ascii_uppercase()),
        (None, _) => return MoneyDisplay::Fallback(t.price_unavailable().to_owned()),
    };
    MoneyDisplay::Formatted(amount)
}

/// The page. The account's standing and its listings are drawn again on each change to the account
/// (`accounts::live`); the reviews are not, as their Report review dialogs hold what the user typed.
#[component(css)]
pub fn AccountPage<'a>(t: AccountMsg, reviews: ReviewsMsg, p: Pilot, clock: Clock, screen: &'a AccountScreen) -> impl Render {
    let account = &screen.account;
    let name = account.account_display_name.as_deref().unwrap_or(t.page_account());
    let live = clock.keep(screen.live_href());
    html! {
        <div id={AccountPageId} class={Page}>
            if account.status != "active" {
                <Unavailable t={t} account={Some(account)} />
            } else {
                <section
                    class={(CardPanel { size: CardSize::Md, surface: CardSurface::Raised }, HeadPanel)}
                    aria-labelledby="account-name"
                >
                    <Head t={t} p={p} clock={clock} account={account} name={name} />
                    <Chips t={t} screen={screen} />
                    <div class={Notes}>
                        <a href={&on_public("/help/buying/order-protection")}>{p.account_protected()}</a>
                        <a class={Aside} href={&on_public("/contact")}>{p.account_report()}</a>
                    </div>
                </section>
                <Listings t={t} p={p} screen={screen} />
                if reviewed(account) || !nothing_listed(screen) {
                    <Reviews reviews={reviews} p={p} clock={clock} screen={screen} name={name} />
                }
            }
        </div>
        if account.status == "active" {
            <corten-live src={&live}></corten-live>
        }
    }
}

/// The parts of the page `<corten-live>` draws again on a change to the account: while it is
/// active, its standing and its listings, by their ids; else the page itself, saying the account is
/// unavailable (or, when the read no longer finds it, not found), until it is loaded again.
pub fn account_live_parts<'a>(clock: Clock, t: AccountMsg, p: Pilot, screen: Option<&'a AccountScreen>) -> impl Render + 'a {
    let account = screen.map(|s| &s.account);
    let name = account.and_then(|a| a.account_display_name.as_deref()).unwrap_or(t.page_account());
    html! {
        match screen.filter(|s| s.account.status == "active") {
            Some(active) => {
                <Head t={t} p={p} clock={clock} account={&active.account} name={name} />
                <Listings t={t} p={p} screen={active} />
            }
            None => { <UnavailablePage t={t} account={account} /> }
        }
    }
}

/// The page once the account is not active or not found: only that.
#[component(css = AccountPage)]
fn UnavailablePage<'a>(t: AccountMsg, account: Option<&'a PublicAccount>) -> impl Render {
    html! {
        <div id={AccountPageId} class={Page}>
            <Unavailable t={t} account={account} />
        </div>
    }
}

/// Account unavailable (a suspended or closed account), or Account not found (`None`), and the way on.
#[component(css = AccountPage)]
fn Unavailable<'a>(t: AccountMsg, account: Option<&'a PublicAccount>) -> impl Render {
    let (title, text) = match account {
        Some(account) => (
            t.page_account_unavailable(),
            t.page_account_profile_unavailable_description(account.account_display_name.as_deref().unwrap_or(t.page_account()))
                .to_string(),
        ),
        None => (t.page_account_not_found(), t.page_this_account_is_not_available_right().to_owned()),
    };
    html! {
        <section class={(CardPanel { size: CardSize::Md, surface: CardSurface::Raised }, HeadPanel)}>
            <h1 class={PageTitle {}}>{title}</h1>
            <p class={Quiet}>{&text}</p>
            <p class={Quiet}><BrowseLink t={t} /></p>
        </section>
    }
}

#[component(css = AccountPage)]
fn BrowseLink(t: AccountMsg) -> impl Render {
    html! {
        <a class={primary()} href={url::Search { terms: crate::search::Terms::default() }}>{t.page_browse_marketplace()}</a>
    }
}

/// Who the account is: its name and badges, what it is selling, how it is rated as a seller and since
/// when.
#[component(css = AccountPage)]
fn Head<'a>(t: AccountMsg, p: Pilot, clock: Clock, account: &'a PublicAccount, name: &'a str) -> impl Render {
    let seller = account.as_seller();
    let rating = match seller.average() {
        Some(average) => {
            let stars = format!("\u{2605} {average:.1}");
            p.account_rating_from(pilot::AccountRatingFrom { rating: stars.as_str(), count: seller.ratings }).to_string()
        }
        None => p.reviews_no_ratings().to_owned(),
    };
    let since = account.created_at.as_deref().and_then(|at| clock.known_month(at));
    let founder = account.badges.iter().any(|b| b == "founding-account").then(|| match account.founder_number {
        Some(n) if n > 0 => format!("{} #{n:03}", t.badges_founder()),
        _ => t.badges_founder().to_owned(),
    });
    html! {
        <div id={AccountHeadId} class={HeadPanel}>
            <div class={Names}>
                <h1 id="account-name" class={PageTitle {}}>{name}</h1>
                if account.badges.iter().any(|b| b == "trusted-seller") {
                    <span class={Badge { tone: BadgeTone::Info, emphasis: BadgeEmphasis::Soft }}>
                        {t.badges_trusted_seller()}
                    </span>
                }
                if let Some(founder) = &founder {
                    <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>{founder}</span>
                }
            </div>
            <dl class={Facts}>
                <div>
                    <dt>{t.page_active_listings()}</dt>
                    <dd>{account.active_listing_count.unwrap_or_default()}</dd>
                </div>
                <div>
                    <dt>{p.account_rating()}</dt>
                    <dd>{&rating}</dd>
                </div>
                if let Some(since) = &since {
                    <div>
                        <dt>{t.page_member_since_label()}</dt>
                        <dd>{since}</dd>
                    </div>
                }
            </dl>
        </div>
    }
}

/// The seller's chips (`BehavioralMetricsChipRow`), in the head's card but outside what a live change
/// draws again, as that read does not have them: each only when the API says its rate is
/// confidently good; nothing when none is.
#[component(css = AccountPage)]
fn Chips<'a>(t: AccountMsg, screen: &'a AccountScreen) -> impl Render {
    let labels: Vec<&str> = screen.chips.as_ref().map_or_else(Vec::new, |c| {
        [
            (c.ships_on_time == Some(true)).then(|| t.page_chips_ships_on_time()),
            (c.low_cancellation_rate == Some(true)).then(|| t.page_chips_rarely_cancels()),
            (c.low_dispute_rate == Some(true)).then(|| t.page_chips_rarely_disputed()),
        ]
        .into_iter()
        .flatten()
        .collect()
    });
    html! {
        if !labels.is_empty() {
            <ul class={Names}>
                for label in &labels {
                    <li class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>{*label}</li>
                }
            </ul>
        }
    }
}

/// What the account is selling now, a page at a time, or that it is selling nothing. For an account no one has reviewed
/// either, that is the whole page, with somewhere to go instead.
#[component(css = AccountPage)]
fn Listings<'a>(t: AccountMsg, p: Pilot, screen: &'a AccountScreen) -> impl Render {
    let account = &screen.account;
    let nothing = nothing_listed(screen) && !reviewed(account);
    let next = account.next_listing_cursor.as_deref().map(|cursor| screen.listings_href(Some(cursor)));
    let first = screen.listings.as_ref().map(|_| screen.listings_href(None));
    html! {
        <section
            id={AccountListingsId}
            class={Part}
            aria-labelledby={(!nothing).then_some("account-listings-heading")}
        >
            if nothing {
                <EmptyState title={p.account_nothing()}>
                    <p>{p.account_nothing_about()}</p>
                    <p><BrowseLink t={t} /></p>
                </EmptyState>
            } else {
                <h2 id="account-listings-heading" class={PartTitle {}}>{t.page_active_listings()}</h2>
                if nothing_listed(screen) {
                    <p class={Quiet}>{p.account_no_listings_about()}</p>
                } else if account.listings.is_empty() {
                    <p class={Quiet}>{p.account_no_more_listings()}</p>
                } else {
                    <ul class={Grid}>
                        for listing in &account.listings {
                            <ListingCard t={t} p={p} listing={listing} />
                        }
                    </ul>
                }
                if first.is_some() || next.is_some() {
                    <nav class={Names} aria-labelledby="account-listings-heading">
                        if let Some(first) = &first {
                            <a class={outline()} href={first}>{p.account_first_listings()}</a>
                        }
                        if let Some(next) = &next {
                            <a class={outline()} href={next}>{p.account_next_page()}</a>
                        }
                    </nav>
                }
            }
        </section>
    }
}

/// One of the account's listings: what it is, its options, its price, how many there are and the limit
/// on them, where it ships from when that is known, and the ways to the listing and to its item.
#[component(css = AccountPage)]
fn ListingCard<'a>(t: AccountMsg, p: Pilot, listing: &'a AccountListing) -> impl Render {
    let title = listing.item_title.as_deref().unwrap_or(t.page_marketplace_listing());
    let name = crate::printing::named(title, listing.card_variant.as_deref());
    let stock = t.page_quantity_available(listing.visible_quantity).to_string();
    let stock = match limit(p, listing) {
        Some(limit) => format!("{stock} \u{b7} {limit}"),
        None => stock,
    };
    let item = listing.catalog_item_slug.as_deref().filter(|s| !s.is_empty()).unwrap_or(&listing.catalog_catalog_item_id);
    html! {
        <li class={(CardPanel { size: CardSize::Md, surface: CardSurface::Raised }, Listing)}>
            <h3 class={SubTitle {}}>{title}</h3>
            <PrintingLine printing={listing.card_variant.as_deref()} said={Some(title)} lead={false} />
            if let Some(options) = options_text(listing.product_summary.as_deref()) {
                <p class={Quiet}>{&options}</p>
            }
            <p class={Price}>{price(t, listing)}</p>
            <p class={Quiet}>{&stock}</p>
            if let Some(from) = ships_from(t, listing.ship_from_code.as_deref()) {
                <p class={Quiet}>{&from}</p>
            }
            <div class={(Names, Ways)}>
                <a
                    class={outline()}
                    href={url::PublicListing { slug: &listing.listing_slug, reported: Default::default() }}
                    aria-label={&format!("{}: {name}", t.page_view_listing())}
                >
                    {t.page_view_listing()}
                </a>
                <a
                    class={outline()}
                    href={url::Item { slug: item, state: Address::default(), after: Default::default() }}
                    aria-label={&format!("{}: {name}", p.account_view_item())}
                >
                    {p.account_view_item()}
                </a>
            </div>
        </li>
    }
}

/// The account's ratings in both roles and a page of its reviews, by role.
#[component(css = AccountPage)]
fn Reviews<'a>(reviews: ReviewsMsg, p: Pilot, clock: Clock, screen: &'a AccountScreen, name: &'a str) -> impl Render {
    let account = &screen.account;
    let roles = [(None, p.reviews_all()), (Some(Role::Seller), p.reviews_as_seller()), (Some(Role::Buyer), p.reviews_as_buyer())];
    html! {
        <section id={FeedbackId} class={Part} aria-labelledby="account-feedback-heading">
            <h2 id="account-feedback-heading" class={PartTitle {}}>{p.account_feedback()}</h2>
            if reviewed(account) {
                <p class={Quiet}>{p.reviews_from_orders()}</p>
                <RatingPanels p={p} of={account} />
                <nav
                    class={(SegmentedLinks { width: SegmentedWidth::Fit }, Choice)}
                    aria-label={reviews.list_filter_by_role()}
                    data-keep-place
                >
                    for (role, word) in roles {
                        <a
                            id={FeedbackRoleId(role.map_or("all", Role::as_str))}
                            href={&screen.feedback_href(role, 1)}
                            aria-current={(screen.role == role).then_some("page")}
                        >
                            {word}
                        </a>
                    }
                </nav>
                if account.reviews.items.is_empty() {
                    <p class={Quiet}>
                        {match screen.role {
                            Some(Role::Seller) => p.reviews_none_seller(),
                            Some(Role::Buyer) => p.reviews_none_buyer(),
                            None => p.account_no_reviews(),
                        }}
                    </p>
                } else {
                    <ReviewList>
                        for review in &account.reviews.items {
                            <Left reviews={reviews} p={p} clock={clock} screen={screen} name={name} review={review} />
                        }
                    </ReviewList>
                }
                if account.reviews.total > REVIEWS_PER_PAGE {
                    <Pager
                        p={p}
                        page={screen.page}
                        pages={screen.pages()}
                        href={|page| screen.feedback_href(screen.role, page)}
                    />
                }
            } else {
                <EmptyState title={p.account_no_reviews()}><p>{p.account_no_reviews_about()}</p></EmptyState>
            }
        </section>
    }
}

/// A review someone left the account: who, what they did with it and when, what it says, and Report
/// review.
#[component(css = AccountPage)]
fn Left<'a>(
    reviews: ReviewsMsg,
    p: Pilot,
    clock: Clock,
    screen: &'a AccountScreen,
    name: &'a str,
    review: &'a AccountReview,
) -> impl Render {
    let id = review.review_id.as_str();
    let author = if review.author_role == "seller" { Role::Seller } else { Role::Buyer };
    let did = match author {
        Role::Buyer => p.account_bought_from(name).to_string(),
        Role::Seller => p.account_sold_to(name).to_string(),
    };
    let about = match review.submitted_at.as_deref().or(review.updated_at.as_deref()).and_then(|at| clock.known_day(at)) {
        Some(day) => format!("{did} \u{b7} {day}"),
        None => did,
    };
    let reply = review.reply_feedback.as_deref().filter(|_| review.reply_status.as_deref() == Some("active"));
    let notice = screen.notice.as_ref().filter(|(of, _)| of == id).map(|(_, notice)| notice);
    html! {
        <li>
            <ReviewCard id={ReviewId(id)}>
                <ReviewHead name={someone(p, review.author_display_name.as_deref(), author)} about={&about} badges={()} />
                <ReviewWords
                    p={p}
                    rating={review.rating}
                    feedback={review.feedback.as_deref()}
                    silent={None}
                    outcome={review.score().words(p)}
                    reply={reply.map(|reply| (p.reviews_response_from(name).to_string(), reply))}
                />
                <ReviewActions>
                    <ReportReview
                        t={reviews}
                        p={p}
                        action={&screen.report_href(id)}
                        review={id}
                        notice={notice}
                        intent={false}
                    />
                </ReviewActions>
            </ReviewCard>
        </li>
    }
}
