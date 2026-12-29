//! A listing's public page: the status, the item, its product's options and price; the purchase
//! panel (`ListingPurchasePanel`) with Buy this listing and Compare market; the seller
//! (`AccountTrustCard`); and Report Listing, folded until it is wanted. One column, two from 64rem.
//! A seller away or at capacity shows a warning, and the page offers no Buy.
use corten::prelude::*;
use platform::{
    callout::Callout,
    glyphs,
    heading::{PageTitle, PartTitle},
    ink_foil::{Density, FoilAction, FoilPanel},
    numeric_value::MoneyDisplay,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::ButtonVariant,
        icon::Icon,
        motion::{Effect, Motion},
    },
};
use serde_json::{Map, Value, json};

use super::{
    item_detail::production, printing_line::PrintingLine, product_options::options, purchase_limit, set_page::long_date,
};
use crate::{
    api::PublicListing,
    app::url,
    items::{Address, MarketParts, MarketRedraw, available},
    marketplace_attempt::Locked,
    public_listing::{ListingFields, MOST_DETAILS, REASONS, can_purchase},
    text::{ListingMsg, Pilot},
};

/// What happened to a form the page was sent from.
#[derive(Clone, Debug)]
pub enum ListingNotice {
    /// The report was received (`?reported=1`).
    Received,
    /// The reporter had reported the listing already.
    Repeat,
    /// Too many reports in a short time.
    Limited,
    /// The report was refused, with what was sent.
    ReportRefused { message: String, reason: String, details: String },
    /// Whether the report was received cannot be confirmed, or its attempt was another report's:
    /// what was sent, and no send until the page is opened again.
    ReportLocked { locked: crate::marketplace_attempt::Locked, reason: String, details: String },
    /// Buy this listing was refused.
    BuyRefused(String),
}

/// The listing as a schema.org Product with its Offer (`buildPublicListingProductJsonLd`), from
/// its Google Shopping payload: only an active listing whose seller is available, on the
/// production marketplace, whose payload links to this canonical address, is complete, and
/// carries the listing's own price and currency.
pub fn listing_json_ld(listing: &PublicListing, canonical: &str) -> Option<Value> {
    let l = &listing.listing;
    let payload = listing.google_shopping_structured_data_payload.as_ref()?.as_object()?;
    let text = |key: &str| payload.get(key).and_then(Value::as_str).filter(|v| !v.is_empty());
    let currency = l.price_currency_code.as_deref().filter(|c| !c.is_empty())?;
    let link = text("link")?;
    let available = listing.seller_listing_availability_status.as_deref().unwrap_or("available") == "available";
    if l.status != "active"
        || !available
        || !production(canonical)
        || link != canonical
        || text("priceAmount")? != l.price_amount
        || text("currencyCode")? != currency
    {
        return None;
    }
    let availability = match text("availability")? {
        "in stock" => "https://schema.org/InStock",
        "out of stock" => "https://schema.org/OutOfStock",
        _ => return None,
    };
    let condition = match text("condition")? {
        "new" => "https://schema.org/NewCondition",
        "used" => "https://schema.org/UsedCondition",
        _ => return None,
    };
    let mut offer = json!({
        "@type": "Offer",
        "url": link,
        "priceCurrency": currency,
        "price": l.price_amount,
        "availability": availability,
        "itemCondition": condition,
    });
    if let Some(seller) = l.seller_display_name.as_deref().filter(|s| !s.is_empty()) {
        offer["seller"] = json!({ "@type": "Organization", "name": seller });
    }
    let mut product = Map::new();
    product.insert("@context".into(), json!("https://schema.org"));
    product.insert("@type".into(), json!("Product"));
    product.insert("name".into(), json!(text("title")?));
    product.insert("description".into(), json!(text("description")?));
    product.insert("image".into(), json!(text("imageLink")?));
    product.insert("sku".into(), json!(text("offerId")?));
    if let Some(brand) = text("brand") {
        product.insert("brand".into(), json!({ "@type": "Brand", "name": brand }));
    }
    for (from, to) in [("gtin", "gtin"), ("mpn", "mpn"), ("productType", "category")] {
        if let Some(value) = text(from) {
            product.insert(to.into(), json!(value));
        }
    }
    product.insert("offers".into(), offer);
    Some(Value::Object(product))
}

/// The listing's price (`formatMoney`), or "Market price unavailable" without a currency.
pub fn listing_price(t: ListingMsg, listing: &PublicListing) -> String {
    price_display(t, listing).into_text()
}

fn price_display(t: ListingMsg, listing: &PublicListing) -> MoneyDisplay {
    let l = &listing.listing;
    match (l.price_currency_code.as_deref(), platform::money::decimal(&l.price_amount)) {
        (Some(code), Some(amount)) => match corten::i18n::Currency::parse(code.trim()) {
            Some(currency) => MoneyDisplay::Formatted(t.money(amount, currency).to_string()),
            None => MoneyDisplay::Fallback(format!("{} {}", l.price_amount, code.trim().to_ascii_uppercase())),
        },
        (Some(code), None) => MoneyDisplay::Fallback(format!("{} {}", l.price_amount, code.trim().to_ascii_uppercase())),
        (None, _) => MoneyDisplay::Fallback(t.price_unavailable().to_owned()),
    }
}

/// Why a listing shows but cannot be bought (`sellerUnbuyableMessage`): its seller is away (with
/// the day they return, when known) or at capacity. Away comes first.
pub fn unbuyable(t: ListingMsg, listing: &PublicListing) -> Option<(String, String)> {
    if listing.seller_listing_availability_status.as_deref() == Some("unavailable") {
        let until = listing.seller_available_again_at.as_deref().and_then(long_date);
        let description = match until {
            Some(date) => t.page_seller_away_until(&date).to_string(),
            None => t.page_seller_listings_unavailable().to_owned(),
        };
        return Some((t.page_seller_away().to_owned(), description));
    }
    listing.listing.seller_at_capacity.then(|| (t.page_at_capacity().to_owned(), t.page_at_capacity_description().to_owned()))
}

/// Where the listing ships from (`buyerFulfillmentLabel`), by its location's code.
pub fn fulfillment(t: ListingMsg, code: Option<&str>) -> String {
    let code = code.map(str::trim).filter(|c| !c.is_empty()).map(str::to_ascii_uppercase);
    match code.as_deref() {
        None => t.page_fulfillment_confirmed_at_checkout().to_owned(),
        Some(c) if c.starts_with("STL") => t.page_ships_from_location("St. Louis, MO").to_string(),
        Some(c) if c.starts_with("CHI") => t.page_ships_from_location("Chicago, IL").to_string(),
        Some(_) => t.page_seller_fulfillment_center().to_owned(),
    }
}

/// A count with its thousands grouped, as `toLocaleString` writes it in English.
pub fn grouped(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, d) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(d);
    }
    out
}

/// Basis points as a percent with at most two decimals (`formatBpsPercent`): 500 is 5%.
pub fn bps_percent(bps: u64) -> String {
    let (whole, part) = (bps / 100, bps % 100);
    match part {
        0 => format!("{}%", grouped(whole)),
        p if p.is_multiple_of(10) => format!("{}.{}%", grouped(whole), p / 10),
        p => format!("{}.{p:02}%", grouped(whole)),
    }
}

/// The page's header, which `<corten-live>` draws again with the listing.
#[derive(Id)]
pub struct ListingHeadId;
/// The purchase column (the panel and the purchase limit), drawn again with the listing.
#[derive(Id)]
pub struct ListingBuyId;
#[derive(Id)]
pub struct ListingBuyHeadingId;
/// The seller's card, drawn again with the listing.
#[derive(Id)]
pub struct ListingSellerId;

/// What the page's parts show of a listing, worked out once for each.
struct Shown<'a> {
    can: bool,
    seller: &'a str,
    price: MoneyDisplay,
    unbuyable: Option<(String, String)>,
    availability_copy: String,
    limit: Option<String>,
    fulfillment: String,
    chips: Vec<&'a str>,
    account: Option<String>,
}

impl<'a> Shown<'a> {
    fn of(t: ListingMsg, listing: &'a PublicListing) -> Self {
        let l = &listing.listing;
        let can = can_purchase(listing);
        let unbuyable = unbuyable(t, listing);
        let availability = t.page_available_quantity(grouped(available(l))).to_string();
        let availability_copy = match &unbuyable {
            Some((_, description)) if !can => description.clone(),
            _ => availability,
        };
        Shown {
            can,
            seller: l.seller_display_name.as_deref().unwrap_or(t.page_seller()),
            price: price_display(t, listing),
            unbuyable,
            availability_copy,
            limit: purchase_limit(l),
            fulfillment: fulfillment(t, listing.ship_from_code.as_deref()),
            chips: options(l.product_summary.as_deref()),
            account: l.seller_slug.as_deref().filter(|s| !s.is_empty()).map(crate::accounts::feedback),
        }
    }
}

/// The page. The header, the purchase column and the seller's card are drawn again on each change
/// to the listing (`public_listing::live`); Report Listing is not, as it holds what the user typed.
#[component(css)]
pub fn ListingPage<'a>(t: ListingMsg, p: Pilot, listing: &'a PublicListing, notice: Option<&'a ListingNotice>) -> impl Render {
    let report = url::PublicListingReport { slug: &listing.listing_slug }.href();
    let live = url::PublicListingLive { slug: &listing.listing_slug, id: &listing.listing.listing_id }.href();
    let live = MarketRedraw::keep(&live, &listing_kept_parts(t, p, listing));
    html! {
        <div class={Page}>
            if let Some(ListingNotice::BuyRefused(message)) = notice {
                <div class={Callout::DANGER} role="alert"><p>{message}</p></div>
            }
            <div class={Columns}>
                <Head t={t} p={p} listing={listing} />
                <div class={Column}>
                    <Buy t={t} p={p} listing={listing} />
                    <Seller t={t} listing={listing} />
                    <ReportForm t={t} p={p} action={&report} notice={notice} />
                </div>
            </div>
        </div>
        <corten-live src={&live}></corten-live>
    }
}

/// The parts left alone while they stay the same: the header, with the photos, and the seller's card.
fn listing_kept_parts(t: ListingMsg, p: Pilot, listing: &PublicListing) -> Vec<String> {
    vec![
        html! { <Head t={t} p={p} listing={listing} /> }.to_html(),
        html! { <Seller t={t} listing={listing} /> }.to_html(),
    ]
}

/// Keep the inspected header independent of the purchase form's fresh submit key.
pub(crate) fn listing_live_parts(t: ListingMsg, p: Pilot, listing: &PublicListing) -> MarketParts {
    let fresh = html! { <Buy t={t} p={p} listing={listing} /> }.to_html();
    MarketParts { kept: listing_kept_parts(t, p, listing), fresh }
}

/// What `<corten-live>` draws when the listing is gone (marketplace's patch removes it and its page
/// says it is not found): the header replaces the gallery and the purchase panel is hidden.
#[component(css = ListingPage)]
pub fn ListingGone(t: ListingMsg) -> impl Render {
    html! {
        <header id={ListingHeadId} class={Head}>
            <h1 class={PageTitle {}}>{t.page_listing_not_found()}</h1>
            <p class={Muted}>{t.page_this_listing_is_not_available_right()}</p>
        </header>
        <div id={ListingBuyId} class={Column} hidden></div>
    }
}

/// The header: the item and its options, the price and seller, and why it cannot be bought. A
/// listing that can be bought needs no status beside its name, so only one that cannot has one.
#[component(css = ListingPage)]
fn Head<'a>(t: ListingMsg, p: Pilot, listing: &'a PublicListing) -> impl Render {
    let l = &listing.listing;
    let s = Shown::of(t, listing);
    let title = listing.item_title.as_deref().unwrap_or(t.page_marketplace_listing());
    let subtitle = listing.item_subtitle.as_deref().unwrap_or(t.page_marketplace_listing());
    html! {
        <header id={ListingHeadId} class={Head}>
            <div class={Identity}>
                <h1 class={PageTitle {}}>{title}</h1>
                if !s.can {
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                        {t.page_unavailable()}
                    </span>
                }
            </div>
            <p class={Subtitle}>{subtitle}</p>
            <PrintingLine printing={listing.card_variant.as_deref()} said={Some(subtitle)} lead={true} />
            <Options t={t} chips={&s.chips} />
            <div class={(Offer, Motion { effect: Effect::Controls })}>
                <p class={Attribution}>{&s.price}" from "{s.seller}</p>
                if s.can {
                    <a class={Jump} href={ListingBuyHeadingId.fragment()}>
                        {p.listing_buying_options()}
                        <Icon glyph={glyphs::CHEVRON_DOWN} />
                    </a>
                }
            </div>
            if let Some((heading, description)) = &s.unbuyable {
                <div class={Callout::WARNING}>
                    <p class={BannerTitle}>{heading}</p>
                    <p>{description}</p>
                </div>
            }
            <super::listing_evidence::ListingEvidence
                p={p}
                listing={l}
                refresh={&url::PublicListing { slug: &listing.listing_slug, reported: Default::default() }.href()}
            />
        </header>
    }
}

/// The purchase panel (`ListingPurchasePanel`) with Buy this listing and Compare market, and the
/// purchase limit below it.
#[component(css = ListingPage)]
fn Buy<'a>(t: ListingMsg, p: Pilot, listing: &'a PublicListing) -> impl Render {
    let l = &listing.listing;
    let s = Shown::of(t, listing);
    let item_slug = listing.catalog_item_slug.as_deref().filter(|s| !s.is_empty()).unwrap_or(&l.catalog_catalog_item_id);
    let market = url::Item { slug: item_slug, state: Address::default(), after: Default::default() }.href();
    let buy = url::PublicListingBuy { slug: &listing.listing_slug }.href();
    html! {
        <div id={ListingBuyId} class={Column}>
            <section class={FoilPanel { density: Density::Browse }} aria-labelledby={ListingBuyHeadingId}>
                <h2 id={ListingBuyHeadingId} tabindex="-1" class={(PartTitle {}, CardTitle)}>
                    {t.page_ready_to_buy_this_listing()}
                </h2>
                <p class={Muted}>{t.page_secure_checkout_reassurance()}</p>
                <div>
                    <p class={PriceLabel}>{p.listing_price()}</p>
                    <p class={Price}>{&s.price}</p>
                </div>
                <dl class={Facts} data-boxed="">
                    <div>
                        <dt>{p.listing_seller()}</dt>
                        <dd class={Seller}>
                            <Rating
                                name={s.seller}
                                href={s.account.as_deref()}
                                rating={l.seller_average_rating.as_deref()}
                                reviews={l.seller_review_count}
                            />
                        </dd>
                    </div>
                    <div>
                        <dt>{t.page_availability()}</dt>
                        <dd>{&s.availability_copy}</dd>
                    </div>
                    <div>
                        <dt>{t.page_fulfillment()}</dt>
                        <dd>{&s.fulfillment}</dd>
                    </div>
                    <div>
                        <dt>{p.listing_returns()}</dt>
                        <dd>{t.page_returns_reviewed_before_payment()}</dd>
                    </div>
                    <div>
                        <dt>{p.listing_protection()}</dt>
                        <dd>{t.page_buyer_protected()}</dd>
                    </div>
                </dl>
                <div class={(Actions, Motion { effect: Effect::Controls })}>
                    if s.can {
                        <form method="post" action={&buy}>
                            {SubmitKey::field(ListingFields::FIELDS.attempt)}
                            <button type="submit" class={FoilAction { variant: ButtonVariant::Primary }}>
                                {t.page_buy_this_listing()}
                            </button>
                        </form>
                    }
                    <a class={FoilAction { variant: ButtonVariant::Outline }} href={&market}>{t.page_compare_market()}</a>
                </div>
            </section>
            if let Some(limit) = &s.limit {
                <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{limit}</span>
            }
        </div>
    }
}

/// The seller (`AccountTrustCard`): their name and rating, View seller, and the listing's shipping
/// credit and product. Where it ships from and how many there are is in the purchase panel above.
#[component(css = ListingPage)]
fn Seller<'a>(t: ListingMsg, listing: &'a PublicListing) -> impl Render {
    let l = &listing.listing;
    let s = Shown::of(t, listing);
    let credit = if listing.shipping_allowance_percentage_bps > 0 {
        bps_percent(listing.shipping_allowance_percentage_bps)
    } else {
        t.page_none().to_owned()
    };
    html! {
        <section id={ListingSellerId} class={FoilPanel { density: Density::Browse }} aria-labelledby="listing-seller-heading">
            <div class={SellerHead}>
                <div class={SellerName}>
                    <h2 id="listing-seller-heading" class={(PartTitle {}, CardTitle)}>{s.seller}</h2>
                    <Rating
                        name=""
                        href={None}
                        rating={l.seller_average_rating.as_deref()}
                        reviews={l.seller_review_count}
                    />
                </div>
                if let Some(account) = &s.account {
                    <a class={FoilAction { variant: ButtonVariant::Outline }} href={account}>{t.page_view_seller()}</a>
                }
            </div>
            <dl class={Facts}>
                <div>
                    <dt>{t.page_shipping_credit()}</dt>
                    <dd>{&credit}</dd>
                </div>
                <div>
                    <dt>{t.page_product()}</dt>
                    <dd><Options t={t} chips={&s.chips} /></dd>
                </div>
            </dl>
        </section>
    }
}

/// The product's options as chips (`ProductOptions`), or Standard without any.
#[component(css = ListingPage)]
fn Options<'a>(t: ListingMsg, chips: &'a [&'a str]) -> impl Render {
    html! {
        if chips.is_empty() {
            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{t.page_standard()}</span>
        } else {
            <span class={Chips}>
                for chip in chips {
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{chip}</span>
                }
            </span>
        }
    }
}

/// A seller's name (a link to their feedback, when there is one) and rating
/// (`AccountReputationSummary`); the rating alone when `name` is empty.
#[component(css = ListingPage)]
fn Rating<'a>(name: &'a str, href: Option<&'a str>, rating: Option<&'a str>, reviews: u64) -> impl Render {
    let rating = rating.and_then(|r| r.trim().parse::<f64>().ok()).filter(|r| r.is_finite());
    html! {
        <span class={Who}>
            if !name.is_empty() {
                match href {
                    Some(href) => { <a class={Strong} href={href}>{name}</a> }
                    None => { <span class={Strong}>{name}</span> }
                }
            }
            if let Some(r) = rating {
                <span class={Muted}>
                    <span aria-hidden="true">"\u{2605}"</span> " " {format!("{r:.1}")} " " {format!("({reviews})")}
                </span>
            }
        </span>
    }
}

/// Report Listing: the reason and details with the form's attempt, folded until someone wants it
/// and open when a report was not taken; or, once sent, that it was received. A report whose
/// result cannot be confirmed keeps what was sent without its send.
#[component(css = ListingPage)]
fn ReportForm<'a>(t: ListingMsg, p: Pilot, action: &'a str, notice: Option<&'a ListingNotice>) -> impl Render {
    let labels = [
        t.page_report_reason_counterfeit(),
        t.page_report_reason_stolen_photos(),
        t.page_report_reason_prohibited(),
        t.page_report_reason_pricing_scam(),
        t.page_report_reason_other(),
    ];
    let (reason, details) = match notice {
        Some(ListingNotice::ReportRefused { reason, details, .. } | ListingNotice::ReportLocked { reason, details, .. }) => {
            (reason.as_str(), details.as_str())
        }
        _ => ("", ""),
    };
    let locked = match notice {
        Some(ListingNotice::ReportLocked { locked: Locked::Conflict, .. }) => {
            Some((t.attempt_conflict(), t.attempt_changed_request()))
        }
        Some(ListingNotice::ReportLocked { locked: Locked::Unconfirmed, .. }) => {
            Some((t.attempt_ambiguous(), t.attempt_unconfirmed()))
        }
        _ => None,
    };
    let max = MOST_DETAILS.to_string();
    let open =
        matches!(notice, Some(ListingNotice::Limited | ListingNotice::ReportRefused { .. } | ListingNotice::ReportLocked { .. }));
    html! {
        <section class={Report} aria-label={t.page_report_title()}>
            match notice {
                Some(ListingNotice::Received) => {
                    <div class={Callout::SUCCESS} role="status"><p>{t.page_report_received()}</p></div>
                }
                Some(ListingNotice::Repeat) => {
                    <div class={Callout::INFO} role="status"><p>{t.page_report_repeat()}</p></div>
                }
                _ => {
                    <super::Fold title={p.listing_report_open()} note={None} open={open}>
                        if let Some(ListingNotice::Limited) = notice {
                            <div class={Callout::WARNING} role="alert"><p>{t.attempt_report_limited()}</p></div>
                        }
                        if let Some(ListingNotice::ReportRefused { message, .. }) = notice {
                            <div class={Callout::DANGER} role="alert"><p>{message}</p></div>
                        }
                        if let Some((title, description)) = locked {
                            <div class={Callout::DANGER} role="alert">
                                <p class={Strong}>{title}</p>
                                <p>{description}</p>
                            </div>
                        }
                        <form class={Form} method="post" action={action}>
                            {SubmitKey::field(ListingFields::FIELDS.attempt)}
                            <label class={Field}>
                                <span>{t.page_report_reason()}<span class={Required} aria-hidden="true">" *"</span></span>
                                <select name={ListingFields::FIELDS.reason} required>
                                    for (value, label) in REASONS.iter().zip(labels) {
                                        <option value={*value} selected={reason == *value}>{label}</option>
                                    }
                                </select>
                            </label>
                            <label class={Field}>
                                <span>{t.page_report_details()}</span>
                                <textarea name={ListingFields::FIELDS.details} rows="3" maxlength={&max}>{details}</textarea>
                            </label>
                            <p>
                                <button
                                    type="submit"
                                    class={FoilAction { variant: ButtonVariant::Outline }}
                                    disabled={locked.is_some()}
                                >
                                    {t.page_report_submit()}
                                </button>
                            </p>
                        </form>
                    </super::Fold>
                }
            }
        </section>
    }
}

#[cfg(test)]
mod tests {
    use super::{bps_percent, grouped};

    #[test]
    fn numbers_are_written_as_marketplace_writes_them() {
        assert_eq!((grouped(1), grouped(1234), grouped(1_000_000)), ("1".into(), "1,234".into(), "1,000,000".into()));
        assert_eq!(
            (bps_percent(500), bps_percent(250), bps_percent(1), bps_percent(10_000)),
            ("5%".into(), "2.5%".into(), "0.01%".into(), "100%".into())
        );
    }
}
