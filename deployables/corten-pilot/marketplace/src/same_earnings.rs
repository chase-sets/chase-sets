//! What each channel's price would be if the seller kept the same from a sale everywhere
//! (Marketplace's `same-earnings`): one channel's price stays, and the others follow from what the
//! seller keeps there. It only shows prices. Nothing here saves a rule or changes a price.
//!
//! The address holds every choice, so the form is a GET and the page works without a script. A fee
//! left empty is the channel's published one for the seller's plan.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/same-earnings` | totals, the choices, and a page of listings with each channel's price |
use corten::{
    FieldName,
    http::{HeaderMap, StatusCode},
    i18n::Currency,
    prelude::*,
};

use crate::{
    api::{ApiError, ChannelFees, EarningsPreview, EarningsRequest, EarningsSetup, SameEarningsCalls as _},
    app::{Shared, read_failed, url},
    auth::ListingManager,
    channels::noindex,
    text::Pilot,
    views::{Layout, SameEarningsPage},
};

/// The listings on one page.
pub const PAGE: u64 = 50;

/// The seller's choices, as the form sends them. Empty is the default, or a published fee.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    /// The channel whose price stays: `tcgplayer` or `ebay`.
    pub raw: Option<String>,
    pub graded: Option<String>,
    /// The seller's plan on each channel (`publishedFees`).
    pub tcgplayer_plan: Option<String>,
    pub ebay_plan: Option<String>,
    pub below: Option<String>,
    pub lowest: Option<String>,
    pub rest: Option<String>,
    pub tax: Option<String>,
    pub tcgplayer_item: Option<String>,
    pub tcgplayer_item_cap: Option<String>,
    pub tcgplayer_pro: Option<String>,
    pub tcgplayer_total: Option<String>,
    pub tcgplayer_order: Option<String>,
    pub tcgplayer_letter: Option<String>,
    pub tcgplayer_parcel: Option<String>,
    pub tcgplayer_free: Option<String>,
    pub ebay_total: Option<String>,
    pub ebay_above: Option<String>,
    pub ebay_order: Option<String>,
    pub ebay_order_above: Option<String>,
    pub ebay_letter: Option<String>,
    pub ebay_parcel: Option<String>,
    pub ebay_free: Option<String>,
    pub offset: Option<String>,
}

impl Place {
    /// The same choices, at another page of listings.
    pub fn at(&self, offset: u64) -> Place {
        Place { offset: (offset > 0).then(|| offset.to_string()), ..self.clone() }
    }
}

fn typed(text: &Option<String>) -> Option<&str> {
    text.as_deref().map(str::trim).filter(|text| !text.is_empty())
}

/// A percent with at most two decimals, in basis points.
fn bps(text: &str) -> Option<i64> {
    platform::money::cents(text.strip_suffix('%').unwrap_or(text).trim()).filter(|bps| (0..=10_000).contains(bps))
}

/// A number the seller may correct: its field, the figure used while it is empty and what was typed.
pub struct Figure {
    pub name: FieldName<String>,
    pub label: &'static str,
    pub published: Option<i64>,
    pub percent: bool,
    pub typed: String,
    pub wrong: bool,
}

pub struct EarningsScreen {
    pub place: Place,
    pub request: EarningsRequest,
    pub general: Vec<Figure>,
    pub tcgplayer: Vec<Figure>,
    pub ebay: Vec<Figure>,
    /// The seller's eBay plan has no published fees here, so the seller types them.
    pub ebay_unread: bool,
    /// None while a choice is missing or can't be read.
    pub preview: Option<EarningsPreview>,
    pub offset: u64,
    /// Marketplace refused fees that together take too much.
    pub refused: bool,
}

/// Reads what was typed over the published figures, and keeps each field for the page.
struct Reader {
    p: Pilot,
    figures: Vec<Figure>,
}

impl Reader {
    fn percent(
        &mut self,
        name: FieldName<String>,
        label: &'static str,
        published: Option<i64>,
        text: &Option<String>,
    ) -> Option<i64> {
        let value = typed(text).map(bps);
        self.keep(name, label, published, text, true, value)
    }

    fn amount(
        &mut self,
        name: FieldName<String>,
        label: &'static str,
        published: Option<i64>,
        text: &Option<String>,
    ) -> Option<i64> {
        let value = typed(text).map(|text| {
            let cents = self.p.parse_money(text, Currency::new("USD"))?;
            i64::try_from(cents.0).ok().filter(|cents| (0..=100_000_000).contains(cents))
        });
        self.keep(name, label, published, text, false, value)
    }

    fn keep(
        &mut self,
        name: FieldName<String>,
        label: &'static str,
        published: Option<i64>,
        text: &Option<String>,
        percent: bool,
        value: Option<Option<i64>>,
    ) -> Option<i64> {
        let typed = typed(text).unwrap_or_default().to_owned();
        self.figures.push(Figure { name, label, published, percent, typed, wrong: value == Some(None) });
        value.flatten().or(published)
    }
}

/// The request the choices make, with every field as the page shows it.
fn screen(p: Pilot, place: Place, setup: EarningsSetup) -> EarningsScreen {
    let f = Place::FIELDS;
    let EarningsSetup { defaults: mut request, published_fees: published } = setup;
    for (choice, channel) in [(&place.raw, &mut request.reference.raw), (&place.graded, &mut request.reference.graded)] {
        if let Some(chosen @ ("tcgplayer" | "ebay")) = typed(choice) {
            *channel = chosen.to_owned();
        }
    }
    if let Some(Some(fees)) = typed(&place.tcgplayer_plan).and_then(|name| published.tcgplayer.get(name)) {
        request.rules.fees.tcgplayer = fees.clone();
    }
    let chosen = typed(&place.ebay_plan).and_then(|name| published.ebay.get(name));
    let ebay_unread = matches!(chosen, Some(None));
    if let Some(Some(fees)) = chosen {
        request.rules.fees.ebay = fees.clone();
    }

    let rules = &mut request.rules;
    let mut reader = Reader { p, figures: Vec::new() };
    let below = reader.percent(f.below, p.same_earnings_below(), Some(rules.most_below_bps), &place.below);
    rules.most_below_bps = below.unwrap_or_default();
    rules.lowest_price_minor = reader.amount(f.lowest, p.same_earnings_lowest(), None, &place.lowest).filter(|cents| *cents > 0);
    let rest = reader.amount(f.rest, p.same_earnings_rest(), Some(rules.rest_of_order_minor), &place.rest);
    rules.rest_of_order_minor = rest.unwrap_or_default();
    let tax =
        reader.percent(f.tax, p.same_earnings_tax(), Some(rules.fees.tcgplayer.buyer_tax_bps), &place.tax).unwrap_or_default();
    let general = std::mem::take(&mut reader.figures);

    let fees = &mut rules.fees.tcgplayer;
    fees.buyer_tax_bps = tax;
    let items = [
        (f.tcgplayer_item, p.same_earnings_commission(), &place.tcgplayer_item),
        (f.tcgplayer_pro, p.same_earnings_pro_fee(), &place.tcgplayer_pro),
    ];
    for (fee, (name, label, text)) in fees.item_fees.iter_mut().zip(items) {
        fee.bps = reader.percent(name, label, Some(fee.bps), text).unwrap_or_default();
    }
    if let Some(cap) = fees.item_fees.first().and_then(|fee| fee.cap_minor) {
        let cap = reader.amount(f.tcgplayer_item_cap, p.same_earnings_cap(), Some(cap), &place.tcgplayer_item_cap);
        fees.item_fees.iter_mut().for_each(|fee| fee.cap_minor = cap);
    }
    let total = reader.percent(f.tcgplayer_total, p.same_earnings_payment(), Some(fees.total_fee_bps), &place.tcgplayer_total);
    fees.total_fee_bps = total.unwrap_or_default();
    let order = reader.amount(f.tcgplayer_order, p.same_earnings_order_fee(), Some(fees.order_fee_minor), &place.tcgplayer_order);
    fees.order_fee_minor = order.unwrap_or_default();
    let names = [f.tcgplayer_letter, f.tcgplayer_parcel, f.tcgplayer_free];
    postage(&mut reader, fees, names, [&place.tcgplayer_letter, &place.tcgplayer_parcel, &place.tcgplayer_free]);
    let tcgplayer = std::mem::take(&mut reader.figures);

    let fees = &mut rules.fees.ebay;
    // The defaults are for a seller without a Store, so they are no hint for one with it.
    let known = |value: i64| (!ebay_unread).then_some(value);
    fees.buyer_tax_bps = tax;
    let total = reader.percent(f.ebay_total, p.same_earnings_final_value(), known(fees.total_fee_bps), &place.ebay_total);
    fees.total_fee_bps = total.unwrap_or_default();
    if let Some(above) = &mut fees.total_fee_above {
        let rate = reader.percent(f.ebay_above, p.same_earnings_final_value_above(), known(above.bps), &place.ebay_above);
        above.bps = rate.unwrap_or_default();
    }
    let order = reader.amount(f.ebay_order, p.same_earnings_order_fee_low(), known(fees.order_fee_minor), &place.ebay_order);
    fees.order_fee_minor = order.unwrap_or_default();
    if let Some(above) = &mut fees.order_fee_above {
        let label = p.same_earnings_order_fee_high();
        let order = reader.amount(f.ebay_order_above, label, known(above.amount_minor), &place.ebay_order_above);
        above.amount_minor = order.unwrap_or_default();
    }
    let names = [f.ebay_letter, f.ebay_parcel, f.ebay_free];
    postage(&mut reader, fees, names, [&place.ebay_letter, &place.ebay_parcel, &place.ebay_free]);

    let offset = place.offset.as_deref().and_then(|at| at.parse::<u64>().ok()).unwrap_or(0) / PAGE * PAGE;
    EarningsScreen {
        place,
        request,
        general,
        tcgplayer,
        ebay: reader.figures,
        ebay_unread,
        preview: None,
        offset,
        refused: false,
    }
}

/// What the buyer pays for postage on a channel. Free from $0 is never free.
fn postage(reader: &mut Reader, fees: &mut ChannelFees, names: [FieldName<String>; 3], texts: [&Option<String>; 3]) {
    let p = reader.p;
    let paid = &mut fees.buyer_postage;
    let letter = reader.amount(names[0], p.same_earnings_letter(), Some(paid.letter_minor), texts[0]);
    paid.letter_minor = letter.unwrap_or_default();
    let parcel = reader.amount(names[1], p.same_earnings_parcel(), Some(paid.parcel_minor), texts[1]);
    paid.parcel_minor = parcel.unwrap_or_default();
    let free = reader.amount(names[2], p.same_earnings_free_from(), paid.free_from_minor, texts[2]);
    paid.free_from_minor = free.filter(|cents| *cents > 0);
}

impl EarningsScreen {
    /// Something typed is no number.
    pub fn wrong(&self) -> bool {
        self.general.iter().chain(&self.tcgplayer).chain(&self.ebay).any(|figure| figure.wrong)
    }

    /// An eBay Store's fees that the seller has not typed yet.
    pub fn missing(&self) -> bool {
        let needed = |figure: &&Figure| Place::FIELDS.ebay_free != figure.name;
        self.ebay_unread && self.ebay.iter().filter(needed).any(|figure| figure.published.is_none() && figure.typed.is_empty())
    }

    /// The seller corrected a fee, so the fees are shown open.
    pub fn corrected(&self) -> bool {
        self.tcgplayer.iter().chain(&self.ebay).any(|figure| !figure.typed.is_empty())
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(ListingManager(viewer)): Caller<ListingManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::SameEarnings>,
) -> HtmlResult {
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let setup = match caller.earnings_setup().await {
        Ok(setup) => setup,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let mut screen = screen(p, route.place, setup);
    if !screen.wrong() && !screen.missing() {
        match caller.earnings_preview(&screen.request, PAGE, screen.offset).await {
            Ok(preview) => screen.preview = Some(preview),
            Err(error) if refused(&error) => screen.refused = true,
            Err(error) => return read_failed(&req, Some(&viewer), error, None),
        }
    }
    let unreadable = screen.wrong() || screen.refused;
    let page = html! {
        <Layout req={&req} viewer={Some(&viewer)} title={p.same_earnings_title()} head={noindex()}>
            <SameEarningsPage p={p} screen={&screen} />
        </Layout>
    };
    if unreadable { req.page_with_status(StatusCode::UNPROCESSABLE_ENTITY, page) } else { req.page(page) }
}

fn refused(error: &ApiError) -> bool {
    error.status() == Some(StatusCode::BAD_REQUEST)
}
