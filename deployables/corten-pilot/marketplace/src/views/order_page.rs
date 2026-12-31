//! The account's orders, on the buyer's side (purchases) and the seller's (sales).
//!
//! The list: the heading, the counts (orders, items, pending), each order as a card (its items, kind,
//! date and reference, status, quantity, total and, on a sale, the seller's payout) with Open order,
//! and the pages as links. One column, two from 80rem. A page past the last one says so and links
//! back to the first, so an account that has orders is never told it has none.
//!
//! An order opens with where it stands: a headline, one sentence on what is happening or what the
//! reader does next, anything in the way of it, and its actions, at most one of them primary. Then
//! its items, what it costs the buyer or pays the seller, where it is sent, what happened to its
//! money, its support cases and its review. From 64rem the money and the address stand beside the
//! rest. Every action is a link or a form; Cancel asks first in a dialog its button opens
//! (`command`), without a script.
use corten::{i18n::Currency, prelude::*};
use platform::{
    buttons::{destructive, ghost, outline, primary},
    callout::Callout,
    fold::FoldLine,
    glyphs,
    heading::{BackLink, HeadStack, LeadTitle, PageTitle, PartTitle},
    numeric_value::{MoneyDisplay, NumericValue},
    surface::{Elevation, Surface},
    theme::gap_1,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        dialog::{Dialog, DialogFooter, DialogHeader, DialogSize},
        empty_state::EmptyState,
        icon::Icon,
        stack::{Gap, StackStart},
        stats::{Stat, StatTone, Stats, StatsSurface},
    },
};

use super::{
    on_public,
    pager::Pager,
    place_lines::{country_name, written},
    printing_line::PrintingLine,
    product_options::options,
    shipment_page::speed,
};
use crate::{
    api::{InventorySyncHold, MoneyTimeline, OrderCard, OrderDetail, OrderLine, ReviewOpportunity, Side, SupportCase},
    clock::Clock,
    orders::{ListScreen, OrderScreen, Paid, cancel_href, list_href},
    printing::named,
    text::{OrdersMsg, Pilot, pilot},
};

/// An amount the API sent, in the request's locale (`formatMoney`), or as sent when it is not money.
fn money(t: OrdersMsg, amount: &str, currency: &str) -> String {
    match (platform::money::decimal(amount), Currency::parse(currency.trim())) {
        (Some(amount), Some(currency)) => t.money(amount, currency).to_string(),
        _ => format!("{amount} {}", currency.trim().to_ascii_uppercase()).trim().to_owned(),
    }
}

fn usd(t: OrdersMsg, amount: &str) -> String {
    money(t, amount, "USD")
}

/// A status's badge tone (`statusTone`).
fn tone(status: &str) -> BadgeTone {
    match status {
        "cancelled" => BadgeTone::Destructive,
        "ready-for-fulfillment" => BadgeTone::Success,
        _ => BadgeTone::Primary,
    }
}

/// An order's status in words, as its card shows it; a status without words is its code.
pub fn status_words(p: Pilot, side: Side, status: &str) -> String {
    match (status, side) {
        ("pending-reservation", _) => p.order_status_reserving(),
        ("pending-payment", Side::Buyer) => p.order_status_payment_due(),
        ("pending-payment", Side::Seller) => p.order_status_awaiting_payment(),
        ("ready-for-fulfillment", _) => p.order_status_paid(),
        ("cancelled", _) => p.order_status_cancelled(),
        (other, _) => other,
    }
    .to_owned()
}

/// A support request's reference (`deriveDisplayReferenceOrRaw`): `sup_<ULID>` is `SUP-` and the
/// ULID's last 8, anything else as it is.
pub fn display_reference(id: &str) -> String {
    const PREFIXES: [(&str, &str); 5] = [("ord", "ORD"), ("shp", "SHP"), ("pyo", "PYO"), ("sup", "SUP"), ("wad", "WAD")];
    let mut parts = id.split('_');
    let (Some(prefix), Some(ulid), None) = (parts.next(), parts.next(), parts.next()) else { return id.to_owned() };
    let crockford =
        |c: char| c.is_ascii_digit() || (c.is_ascii_alphabetic() && !matches!(c.to_ascii_uppercase(), 'I' | 'L' | 'O' | 'U'));
    match PREFIXES.iter().find(|(p, _)| *p == prefix) {
        Some((_, shown)) if ulid.len() == 26 && ulid.chars().all(crockford) => {
            format!("{shown}-{}", ulid[ulid.len() - 8..].to_ascii_uppercase())
        }
        _ => id.to_owned(),
    }
}

/// The card's headline (`orderCardHeadline`): the first item, and how many more.
fn headline(t: OrdersMsg, titles: &[String]) -> String {
    match titles {
        [] => t.list_untitled_order().to_owned(),
        [only] => only.clone(),
        [first, rest @ ..] => format!("{first} {}", t.list_more_items(rest.len())),
    }
}

#[component(css = OrderPage)]
fn InventoryHold<'a>(hold: &'a InventorySyncHold) -> impl Render {
    html! {
        <div>
            <p class={Strong}>{&hold.summary}</p>
            if let Some(id) = &hold.reconnect_id {
                <a href={super::on_marketplace(&crate::app::url::ChannelConnection { id, place: Default::default() }.href())}>
                    {&hold.next_action}
                </a>
            } else if hold.review_listings {
                <a href={crate::app::url::SellerListings::default()}>{&hold.next_action}</a>
            } else {
                <p class={Muted}>{&hold.next_action}</p>
            }
        </div>
    }
}

/// The list.
#[component(css = OrderPage)]
pub fn OrderList<'a>(t: OrdersMsg, p: Pilot, clock: Clock, screen: &'a ListScreen) -> impl Render {
    let side = screen.side;
    let (title, eyebrow, description, all) = match side {
        Side::Buyer => (
            t.purchases_purchases(),
            t.purchases_buyer(),
            t.purchases_track_purchases_and_drill_into_each(),
            t.list_all_purchases(),
        ),
        Side::Seller => (t.sales_sales(), t.sales_seller(), t.sales_review_sales_created_by_checkout_and(), t.list_all_sales()),
    };
    let orders = &screen.orders;
    // The count is of orders not paid for yet (reserving, or waiting for payment), and a seller's tile
    // says so: "pending" is also what money in their balance is called.
    let unpaid = match side {
        Side::Buyer => t.list_pending(),
        Side::Seller => p.orders_not_paid(),
    };
    let metrics =
        [(orders.total, title), (orders.summary.total_quantity, t.list_items()), (orders.summary.pending_count, unpaid)];
    html! {
        <div class={Page}>
            <platform::section::PageHeader eyebrow={eyebrow} title={title} description={description} />
            if orders.total > 0 {
                <dl class={(Stats { surface: StatsSurface::Cards }, Counts)}>
                    for (value, label) in &metrics {
                        <Stat label={label} value={*value} note="" tone={StatTone::Neutral} />
                    }
                </dl>
            }
            if let Some((first, others)) = screen.sync_holds.split_first() {
                <section class={Card} aria-labelledby="inventory-sync">
                    <h2 id="inventory-sync" class={PartTitle {}}>{p.orders_inventory_sync()}</h2>
                    <InventoryHold hold={first} />
                    if !others.is_empty() {
                        let more = match others.len() {
                            1 => p.orders_more_hold().to_owned(),
                            count => p.orders_more_holds(count).to_string(),
                        };
                        <FoldLine title={&more} open={false}>
                            <ul class={List}>
                                for hold in others {
                                    <li><InventoryHold hold={hold} /></li>
                                }
                            </ul>
                        </FoldLine>
                    }
                </section>
            } else if screen.sync_unavailable {
                <aside class={Card} aria-label={p.orders_inventory_sync()}>
                    <p class={Strong}>{p.orders_inventory_sync()}</p>
                    <p class={Muted}>{p.orders_sync_unavailable()}</p>
                </aside>
            }
            <section class={Part} aria-labelledby="order-list">
                <div class={ListHead}>
                    <h2 id="order-list" class={PartTitle {}}>{all}</h2>
                    if screen.may_view_earnings && orders.total > 0 {
                        <a class={outline()} href={crate::app::url::SaleEarnings::default()}>{p.earnings_title()}</a>
                    }
                    if screen.may_view_history && orders.total > 0 {
                        <a class={outline()} href={crate::app::url::OrderHistory::default()}>{p.history_title()}</a>
                    }
                </div>
                if orders.items.is_empty() {
                    <NoOrders t={t} p={p} screen={screen} />
                } else {
                    <ul class={Cards}>
                        for order in &orders.items {
                            <li><OrderCardView t={t} p={p} clock={clock} side={side} order={order} /></li>
                        }
                    </ul>
                }
                if screen.paged() {
                    <Pager p={p} page={screen.page().0} pages={screen.page().1} href={|page| screen.page_href(page)} />
                }
            </section>
        </div>
    }
}

/// A page with no orders on it: past the last one, or an account that has none, with where one
/// would come from.
#[component(css = OrderPage)]
fn NoOrders<'a>(t: OrdersMsg, p: Pilot, screen: &'a ListScreen) -> impl Render {
    html! {
        if screen.orders.total > 0 {
            <EmptyState title={t.list_empty_page()}>
                <p><a class={outline()} href={&screen.page_href(1)}>{t.list_first_page()}</a></p>
            </EmptyState>
        } else {
            match screen.side {
                Side::Buyer => {
                    <EmptyState title={t.purchases_no_purchases_yet()}>
                        <p>{t.purchases_your_checkout_activity_and_accepted_offers()}</p>
                        <p>
                            <a class={outline()} href={crate::app::url::Home::default()}>{t.list_browse_marketplace()}</a>
                        </p>
                    </EmptyState>
                }
                Side::Seller => {
                    <EmptyState title={t.sales_no_sales_yet()}>
                        <p>{t.sales_accepted_offers_and_checkout_activity_create()}</p>
                        if screen.may_view_history {
                            <p>{p.orders_elsewhere()}</p>
                            <p class={Row}>
                                <a class={outline()} href={crate::app::url::OrderHistory::default()}>{p.history_title()}</a>
                                if screen.may_view_earnings {
                                    <a class={outline()} href={crate::app::url::SaleEarnings::default()}>{p.earnings_title()}</a>
                                }
                            </p>
                        } else {
                            <p>
                                <a class={outline()} href={crate::app::url::SellerListings::default()}>
                                    {t.list_your_listings()}
                                </a>
                            </p>
                        }
                    </EmptyState>
                }
            }
        }
    }
}

/// An order in the list: its items, kind, date and reference, status, numbers and Open order.
#[component(css = OrderPage)]
fn OrderCardView<'a>(t: OrdersMsg, p: Pilot, clock: Clock, side: Side, order: &'a OrderCard) -> impl Render {
    let (kind, glyph) = match side {
        Side::Buyer => (t.list_kind_purchase(), glyphs::BAG),
        Side::Seller => (t.list_kind_sale(), glyphs::TAG),
    };
    let caption = [kind.to_owned(), clock.day(&order.created_at), order.display_reference.clone()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" \u{b7} ");
    let href = crate::orders::order_href(side, &order.order_id, None);
    // A payment exists from the moment it is started, so this is a card not yet entered as well as
    // a bank payment that takes days. The order's page says which payment and links to it.
    let confirming =
        order.status == "pending-payment" && order.cancellation_unavailable_reason.as_deref() == Some("payment-unresolved");
    let status = if confirming { p.order_status_confirming().to_owned() } else { status_words(p, side, &order.status) };
    let dispute = match (order.payment_dispute_state.as_deref(), side) {
        (Some("open"), _) => Some(p.order_dispute_badge()),
        (Some("lost"), Side::Seller) => Some(p.order_dispute_badge_lost()),
        _ => None,
    };
    // A purchase that still needs paying leads with that: its page has Pay now, or says why not.
    let to_pay = side == Side::Buyer && order.status == "pending-payment" && !confirming;
    let deadline = order.payment_deadline_at.as_deref().filter(|_| to_pay).map(|at| clock.moment(at));
    html! {
        <article class={Card}>
            <div class={CardHead}>
                <span class={Tile} aria-hidden="true"><Icon glyph={glyph} /></span>
                <div class={(StackStart { gap: Gap::App }, gap_1())}>
                    <h3 class={Strong}>{&headline(t, &order.item_titles)}</h3>
                    <p class={Muted}>{&caption}</p>
                    <span class={Badge { tone: tone(&order.status), emphasis: BadgeEmphasis::Soft }}>
                        {&status}
                    </span>
                    if let Some(dispute) = dispute {
                        <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>{dispute}</span>
                    }
                </div>
            </div>
            <dl class={(Facts, CardFacts)}>
                <div>
                    <dt class={Muted}>{t.list_quantity()}</dt>
                    <dd class={Strong}><NumericValue value={&order.total_quantity.to_string()} /></dd>
                </div>
                <div>
                    // On a sale the total is the buyer's, with their shipping and tax: not the seller's money.
                    <dt class={Muted}>{if side == Side::Seller { p.orders_buyer_total() } else { t.list_total() }}</dt>
                    <dd class={Strong}><NumericValue value={&usd(t, &order.total_amount)} /></dd>
                </div>
                if side == Side::Seller {
                    <div>
                        <dt class={Muted}>{p.order_you_get()}</dt>
                        <dd class={Strong}><NumericValue value={&usd(t, &order.seller_payout_amount)} /></dd>
                    </div>
                }
            </dl>
            if let Some(deadline) = &deadline {
                <p class={Strong} data-order-deadline>{p.order_list_pay_by(deadline)}</p>
            }
            if to_pay {
                <a class={(primary(), Wide)} href={&href}>{p.order_list_pay()}</a>
            } else {
                <a class={(outline(), Wide)} href={&href}>{t.list_open_order()}</a>
            }
        </article>
    }
}

/// Where an order stands, which decides what its page opens with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Reserving,
    AwaitingPayment,
    /// A payment was started and has neither succeeded nor failed yet.
    Confirming,
    Paid,
    /// Paid, its shipment not set up yet. It cannot be packed or cancelled for that moment.
    Preparing,
    /// Paid and past cancelling. Ordering says no more than that until a package arrives.
    Started,
    /// Paid, and its shipment was cancelled but the order was not, which only support can still do.
    Unshipped,
    PartDelivered,
    Delivered,
    Cancelled,
    /// A status this page has no words for.
    Other,
}

/// What the order's page knows of it.
struct Known<'a> {
    side: Side,
    order: &'a OrderDetail,
    /// The payment that paid for a purchase, when Payments answered.
    paid: Option<&'a Paid>,
    state: State,
    /// Whether the order can still be cancelled here and the caller may do it.
    can_cancel: bool,
    /// Where a buyer whose cancel awaits email verification verifies it, when the order could be
    /// cancelled.
    verify_email: Option<&'a str>,
    /// Where a buyer whose Pay now awaits email verification verifies it, when the purchase awaits
    /// payment.
    verify_email_to_pay: Option<&'a str>,
    /// Whether the caller may pay for or cancel the order (`orders.manage`).
    may_manage: bool,
}

impl<'a> Known<'a> {
    fn of(screen: &'a OrderScreen, order: &'a OrderDetail) -> Self {
        let side = screen.side;
        let reason = order.cancellation_unavailable_reason.as_deref();
        let (sent, arrived) = match (side, &order.delivery_summary) {
            (Side::Buyer, Some(d)) => (d.shipment_count, d.delivered_count),
            _ => (0, 0),
        };
        let state = match (order.status.as_str(), reason) {
            ("cancelled", _) => State::Cancelled,
            (_, Some("payment-unresolved")) => State::Confirming,
            ("pending-reservation", _) => State::Reserving,
            ("pending-payment", _) => State::AwaitingPayment,
            ("ready-for-fulfillment", _) if sent > 0 && arrived == sent => State::Delivered,
            ("ready-for-fulfillment", _) if arrived > 0 => State::PartDelivered,
            ("ready-for-fulfillment", Some("fulfillment-started")) => State::Started,
            ("ready-for-fulfillment", Some("fulfillment-pending")) => State::Preparing,
            ("ready-for-fulfillment", Some("shipment-cancelled")) => State::Unshipped,
            ("ready-for-fulfillment", _) => State::Paid,
            _ => State::Other,
        };
        let cancellable = match state {
            State::Reserving | State::AwaitingPayment => true,
            State::Confirming | State::Delivered | State::Cancelled => false,
            _ => order.self_service_cancellation_available,
        };
        let may_manage = screen.may_cancel;
        Known {
            side,
            order,
            paid: screen.paid.as_ref(),
            state,
            can_cancel: cancellable && may_manage,
            verify_email: screen.verify_email.as_deref().filter(|_| cancellable && !may_manage),
            verify_email_to_pay: screen
                .verify_email_to_pay
                .as_deref()
                .filter(|_| side == Side::Buyer && order.status == "pending-payment" && !may_manage),
            may_manage,
        }
    }

    /// "purchase" or "sale".
    fn kind(&self, t: OrdersMsg) -> &'static str {
        match self.side {
            Side::Buyer => t.purchase_purchase(),
            Side::Seller => t.sale_sale(),
        }
    }

    fn counterparty(&self) -> &'a str {
        let o = self.order;
        match self.side {
            Side::Buyer => o.seller_display_name.as_deref().unwrap_or(&o.seller_account_id),
            Side::Seller => o.buyer_display_name.as_deref().unwrap_or(&o.buyer_account_id),
        }
    }

    /// A buyer's purchase that waits for payment, one already started included: it may still fail.
    fn awaiting_payment(&self) -> bool {
        self.side == Side::Buyer && self.order.status == "pending-payment"
    }

    /// Where the packages of a paid order are followed.
    fn shipments(&self) -> Option<String> {
        let sent = self.order.delivery_summary.as_ref().is_some_and(|d| d.shipment_count > 0);
        match (self.side, self.state) {
            (_, State::Reserving | State::AwaitingPayment | State::Confirming | State::Preparing) => None,
            (Side::Buyer, State::Cancelled) if !sent => None,
            (Side::Buyer, _) => Some(crate::app::url::Shipments.href()),
            (Side::Seller, _) => Some(crate::app::url::SaleShipments::default().href()),
        }
    }

    fn cases(&self) -> &'a [SupportCase] {
        self.order.money_timeline.as_ref().map_or(&[], |m| m.support_cases.as_slice())
    }

    fn refunded(&self) -> Option<&'a MoneyTimeline> {
        self.order.money_timeline.as_ref().filter(|m| cents(&m.refunded_amount) > 0)
    }

    /// Whether completed refunds cover the whole order, and not only an earlier part of it.
    fn refunded_in_full(&self) -> bool {
        self.refunded().is_some_and(|m| cents(&m.refunded_amount) >= cents(&self.order.total_amount))
    }
}

/// The pilot's support page with Report a problem for `order`.
fn support_for(order: &str, flow: Option<&str>) -> String {
    let ask = crate::support_list::Ask { order_id: Some(order.to_owned()), flow: flow.map(str::to_owned), ..Default::default() };
    crate::app::url::SupportList { ask }.href()
}

/// A payment's page.
fn payment_href(id: &str) -> String {
    crate::app::url::BuyerPayment { id, place: Default::default() }.href()
}

fn cents(amount: &str) -> i64 {
    platform::money::cents(amount).unwrap_or(0)
}

/// Whole cents as an amount, for one this page works out itself.
fn from_cents(t: OrdersMsg, cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    usd(t, &format!("{sign}{}.{:02}", cents.unsigned_abs() / 100, cents.unsigned_abs() % 100))
}

/// Whether a case is over.
fn closed(case: &SupportCase) -> bool {
    matches!(case.status.as_str(), "resolved" | "closed")
}

fn case_href(case: &SupportCase) -> String {
    crate::app::url::SupportCase { id: &case.support_request_id, place: Default::default() }.href()
}

/// The dialog that asks before an order is cancelled, which Cancel opens.
#[derive(Id)]
pub struct CancelDialogId;

/// An order's page, or, while a read after a write has not caught up, that it is on its way.
#[component(css)]
pub fn OrderPage<'a>(t: OrdersMsg, p: Pilot, clock: Clock, screen: &'a OrderScreen) -> impl Render {
    let href = list_href(screen.side, crate::orders::Paging::default());
    let (back, kind, pending) = match screen.side {
        Side::Buyer => (t.list_all_purchases(), t.detail_purchase(), p.orders_purchase_pending()),
        Side::Seller => (t.list_all_sales(), t.detail_sale(), p.orders_sale_pending()),
    };
    html! {
        <div class={Page}>
            if let Some(order) = &screen.order {
                <OrderView
                    t={t}
                    p={p}
                    clock={clock}
                    facts={Known::of(screen, order)}
                    back={(&href, back)}
                    notice={screen.notice.as_deref()}
                />
            } else {
                <header class={HeadStack {}}>
                    <BackLink href={&href} label={back} />
                    <h1 class={PageTitle {}}>{kind}</h1>
                </header>
                <div role="status">
                    <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}><p>{pending}</p></Alert>
                </div>
            }
        </div>
    }
}

/// The order: who it is with, where it stands, then what it holds, costs and is sent to.
#[component(css = OrderPage)]
fn OrderView<'a>(
    t: OrdersMsg,
    p: Pilot,
    clock: Clock,
    facts: Known<'a>,
    back: (&'a str, &'a str),
    notice: Option<&'a str>,
) -> impl Render {
    let (href, label) = back;
    let order = facts.order;
    let kind = match facts.side {
        Side::Buyer => t.detail_purchase(),
        Side::Seller => t.detail_sale(),
    };
    let title = t
        .detail_order_title(crate::text::orders_msg::DetailOrderTitle {
            projection_label: kind,
            order_reference: &order.display_reference,
        })
        .to_string();
    let name = facts.counterparty();
    let placed = (!order.created_at.is_empty()).then(|| clock.day(&order.created_at));
    let who = match (facts.side, &placed) {
        (Side::Buyer, Some(date)) => p.order_from_on(pilot::OrderFromOn { date, seller: name }).to_string(),
        (Side::Buyer, None) => p.order_from(name).to_string(),
        (Side::Seller, Some(date)) => p.order_by_on(pilot::OrderByOn { date, buyer: name }).to_string(),
        (Side::Seller, None) => p.order_by(name).to_string(),
    };
    // Ordering has no answer for a moment after every change to an order. Until something may have
    // arrived there is nothing to review, so that is not worth a word.
    let arriving = matches!(facts.state, State::Started | State::PartDelivered | State::Delivered);
    let review = review_state(order).filter(|r| arriving || !matches!(r, ReviewState::Unavailable));
    let events = if facts.side == Side::Buyer { events(clock, t, order) } else { Vec::new() };
    let more = review.is_some() || !events.is_empty() || !facts.cases().is_empty();
    html! {
        <header class={HeadStack {}}>
            <BackLink href={href} label={label} />
            <h1 class={PageTitle {}}>{&title}</h1>
            <p class={Muted}>
                {&who}
                if order.source_type == "offer-acceptance" {
                    " \u{b7} " {p.orders_source_offer_acceptance()}
                }
            </p>
        </header>
        // A cancel refused because the order is already cancelled has nothing left to say.
        if let Some(message) = notice.filter(|_| facts.state != State::Cancelled) {
            <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                <strong>{p.order_not_cancelled(facts.kind(t))}</strong>
                <p>{message}</p>
            </Alert>
        }
        <Now t={t} p={p} clock={clock} facts={facts} />
        <div class={Columns}>
            <Items t={t} p={p} facts={facts} />
            <div class={Aside}>
                match facts.side {
                    Side::Buyer => { <Total t={t} p={p} order={order} paid={facts.paid} /> }
                    Side::Seller => { <Payout t={t} p={p} facts={facts} /> }
                }
                <ShipTo p={p} order={order} />
                if facts.side == Side::Buyer {
                    <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="order-protection">
                        <h2 id="order-protection" class={PartTitle {}}>{t.detail_buyer_protection()}</h2>
                        <p class={Muted}>{p.order_protection()}</p>
                        <p><a href={&on_public("/help/buying/order-protection")}>{t.detail_protection_terms_link()}</a></p>
                    </section>
                }
            </div>
            if more {
                <div class={More}>
                    if !events.is_empty() {
                        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="order-payments">
                            <h2 id="order-payments" class={PartTitle {}}>{p.order_payments()}</h2>
                            <ol class={Events}>
                                for (title, description, at) in &events {
                                    <li>
                                        <p class={Strong}>{*title}</p>
                                        if let Some(description) = description {
                                            <p class={Muted}>{description}</p>
                                        }
                                        <p class={Muted}>{at}</p>
                                    </li>
                                }
                            </ol>
                        </section>
                    }
                    if !facts.cases().is_empty() {
                        <Cases p={p} cases={facts.cases()} />
                    }
                    if let Some(review) = review {
                        <Review t={t} p={p} facts={facts} review={review} />
                    }
                </div>
            }
        </div>
    }
}

/// How far an order is on its way, which decides what a dispute of its payment does to it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Sending {
    /// Paid and not packed yet, so a dispute holds it.
    Waiting,
    /// Past packing. Ordering does not say whether it left, and only one that did not is held.
    Unknown,
    /// It arrived, or it won't be sent at all.
    Over,
}

/// The bank's dispute of the order's payment, in the reader's words: what it means for them now.
struct Dispute {
    title: &'static str,
    text: String,
    /// When it opened or ended.
    when: Option<String>,
    /// The seller can't ship a paid order: the money may not come back, or did not.
    stop: bool,
    /// The order can't be packed, so the dispute is what the page opens with.
    leads: bool,
    over: bool,
}

impl Dispute {
    fn of(clock: Clock, p: Pilot, facts: &Known<'_>) -> Option<Self> {
        let o = facts.order;
        let state = o.payment_dispute_state.as_deref()?;
        // Nothing is left to send for these, so shipping is not mentioned.
        let done = matches!(facts.state, State::Cancelled | State::Unshipped);
        let sending = match facts.state {
            State::Paid | State::Preparing => Sending::Waiting,
            State::Started | State::PartDelivered => Sending::Unknown,
            _ => Sending::Over,
        };
        let then = |waiting: &'static str, unknown: &'static str| match sending {
            Sending::Waiting => Some(waiting),
            Sending::Unknown => Some(unknown),
            Sending::Over => None,
        };
        let then = match (facts.side, state) {
            (Side::Buyer, "open") => then(p.order_dispute_open_held(), p.order_dispute_open_maybe()),
            (Side::Buyer, "lost") => then(p.order_dispute_lost_held(), p.order_dispute_lost_maybe()),
            (Side::Seller, "open") => then(p.order_dispute_sale_open_held(), p.order_dispute_sale_open_maybe()),
            (Side::Seller, "won") => then(p.order_dispute_sale_won_held(), p.order_dispute_sale_won_maybe()),
            (Side::Seller, "lost") => then(p.order_dispute_sale_lost_held(), p.order_dispute_sale_lost_maybe()),
            _ => None,
        };
        let (title, text) = match (facts.side, state) {
            (Side::Buyer, "inquiry") => {
                (p.order_dispute_inquiry_title(), if done { p.order_dispute_inquiry_done() } else { p.order_dispute_inquiry() })
            }
            (Side::Buyer, "open") => (p.order_dispute_open_title(), p.order_dispute_open()),
            (Side::Buyer, "won") => (p.order_dispute_ended_title(), p.order_dispute_won()),
            (Side::Buyer, "lost") => (p.order_dispute_lost_title(), p.order_dispute_lost()),
            (Side::Seller, "inquiry") => (
                p.order_dispute_sale_inquiry_title(),
                if done { p.order_dispute_sale_inquiry_done() } else { p.order_dispute_sale_inquiry() },
            ),
            (Side::Seller, "open") => {
                (p.order_dispute_open_title(), if done { p.order_dispute_sale_open_done() } else { p.order_dispute_sale_open() })
            }
            (Side::Seller, "won") => {
                (p.order_dispute_ended_title(), if done { p.order_dispute_sale_won_done() } else { p.order_dispute_sale_won() })
            }
            (Side::Seller, "lost") => (
                p.order_dispute_sale_lost_title(),
                if done { p.order_dispute_sale_lost_done() } else { p.order_dispute_sale_lost() },
            ),
            _ => return None,
        };
        let over = matches!(state, "won" | "lost");
        let when = if over {
            o.payment_dispute_ended_at.as_deref().map(|at| p.order_dispute_ended_on(clock.day(at)).to_string())
        } else {
            o.payment_dispute_opened_at.as_deref().map(|at| p.order_dispute_opened_on(clock.day(at)).to_string())
        };
        let text = then.map_or_else(|| text.to_owned(), |then| format!("{text} {then}"));
        let held = matches!(state, "open" | "lost");
        let stop = facts.side == Side::Seller && !done && held;
        Some(Self { title, text, when, stop, leads: held && sending == Sending::Waiting, over })
    }
}

/// What a buyer reads about the money of a cancelled purchase: a refund on its way, one that was made, or,
/// when no refund is known, what happens if there was a payment.
fn buyer_got_back(t: OrdersMsg, p: Pilot, facts: &Known<'_>) -> String {
    let refunds = facts.order.money_timeline.as_ref().map_or(&[][..], |m| m.refunds.as_slice());
    let waiting = refunds.iter().find(|refund| refund.status == "requested");
    if let Some((refund, amount)) = waiting.and_then(|refund| Some((refund, refund.amount.as_deref()?))) {
        return p.order_now_cancelled_refunding(money(t, amount, &refund.currency_code)).to_string();
    }
    facts.refunded().map_or_else(
        || p.order_now_cancelled_text().to_owned(),
        |back| p.order_now_cancelled_refunded(money(t, &back.refunded_amount, &back.currency_code)).to_string(),
    )
}

/// The headline and the sentence under it: what is happening, or what the reader does next.
fn said(clock: Clock, t: OrdersMsg, p: Pilot, facts: &Known<'_>) -> (String, Option<String>) {
    let o = facts.order;
    let deadline = o.payment_deadline_at.as_deref().map(|at| clock.moment(at));
    let (headline, sentence): (&str, Option<String>) = match (facts.side, facts.state) {
        (Side::Buyer, State::Reserving) => (p.order_now_reserving(), Some(p.order_now_reserving_text().to_owned())),
        (Side::Buyer, State::AwaitingPayment) => (
            p.order_status_payment_due(),
            Some(deadline.map_or_else(|| p.order_now_pay_text().to_owned(), |at| p.order_now_pay_by(at).to_string())),
        ),
        (Side::Buyer, State::Confirming) => {
            (t.detail_payment_unresolved_title(), Some(t.detail_payment_unresolved_description(facts.kind(t)).to_string()))
        }
        (Side::Buyer, State::Paid) => (
            p.order_now_paid(),
            Some(if facts.can_cancel { p.order_now_paid_cancellable() } else { p.order_now_paid_text() }.to_owned()),
        ),
        (Side::Buyer, State::Preparing) => (p.order_now_paid(), Some(p.order_now_preparing_text().to_owned())),
        (Side::Buyer, State::Started) => (p.order_now_started(), Some(p.order_now_started_text().to_owned())),
        (_, State::Unshipped) => (p.order_now_unshipped(), Some(p.order_now_unshipped_text().to_owned())),
        (Side::Buyer, State::PartDelivered) => {
            let d = o.delivery_summary.clone().unwrap_or_default();
            let words = pilot::OrderNowPartDelivered { delivered: d.delivered_count, total: d.shipment_count };
            return (p.order_now_part_delivered(words).to_string(), Some(p.order_now_part_delivered_text().to_owned()));
        }
        (Side::Buyer, State::Delivered) => {
            let at = o.delivery_summary.as_ref().and_then(|d| d.latest_delivered_at.as_deref());
            (t.detail_delivered(), at.map(|at| p.order_now_delivered_on(clock.day(at)).to_string()))
        }
        (Side::Seller, State::Reserving) => (p.order_now_sale_reserving(), Some(p.order_now_sale_wait().to_owned())),
        (Side::Seller, State::AwaitingPayment) => (
            p.order_now_sale_awaiting(),
            Some(deadline.map_or_else(|| p.order_now_sale_wait().to_owned(), |at| p.order_now_sale_awaiting_by(at).to_string())),
        ),
        (Side::Seller, State::Confirming) => (p.order_now_sale_confirming(), Some(p.order_now_sale_wait().to_owned())),
        (Side::Seller, State::Paid) => (
            p.order_now_sale_ready(),
            Some(
                if o.self_service_cancellation_available {
                    p.order_now_sale_ready_cancellable()
                } else {
                    p.order_now_sale_ready_text()
                }
                .to_owned(),
            ),
        ),
        (Side::Seller, State::Preparing) => (p.order_now_sale_started(), Some(p.order_now_sale_preparing_text().to_owned())),
        (Side::Seller, State::Started | State::PartDelivered | State::Delivered) => {
            (p.order_now_sale_started(), Some(p.order_now_sale_started_text().to_owned()))
        }
        (side, State::Cancelled) => {
            let when = o.cancelled_at.as_deref().map(|at| p.order_now_cancelled_on(clock.day(at)).to_string());
            let then = match side {
                Side::Buyer => buyer_got_back(t, p, facts),
                Side::Seller if o.cancellation_reason.as_deref() == Some("support-cancel-order") && facts.refunded_in_full() => {
                    p.order_now_sale_cancelled_refunded().to_owned()
                }
                Side::Seller => p.order_now_sale_cancelled_text().to_owned(),
            };
            (p.order_now_cancelled(), Some(when.map_or_else(|| then.clone(), |when| format!("{when} {then}"))))
        }
        (_, State::Other) => return (status_words(p, facts.side, &o.status), None),
    };
    (headline.to_owned(), sentence)
}

/// Where the order stands: one headline, one sentence, what stands in the way and what can be done.
#[component(css = OrderPage)]
fn Now<'a>(t: OrdersMsg, p: Pilot, clock: Clock, facts: &'a Known<'a>) -> impl Render {
    let order = facts.order;
    let kind = facts.kind(t);
    let dispute = Dispute::of(clock, p, facts);
    // A paid order says it is packed next. While its payment is disputed, or once that is lost, it
    // can't be, so the dispute takes that place.
    let stopped = dispute.as_ref().is_some_and(|d| d.stop);
    let leads = dispute.as_ref().is_some_and(|d| d.leads);
    let (headline, sentence) = match &dispute {
        Some(dispute) if leads => (dispute.title.to_owned(), Some(dispute.text.clone())),
        _ => said(clock, t, p, facts),
    };
    // Pay now needs orders.manage, as Payments' start does; a buyer without it is told why
    // instead of being sent to a refusal.
    let awaiting_payment = facts.awaiting_payment();
    let started = order.payment_id.as_deref().filter(|_| facts.state == State::Confirming);
    let pay = (awaiting_payment && facts.may_manage).then(|| {
        if let Some(id) = started {
            return payment_href(id);
        }
        let place = crate::payment_start::StartPlace::of(std::slice::from_ref(&order.order_id));
        crate::app::url::BuyerPaymentNew { place }.href()
    });
    let cannot_pay = awaiting_payment && !facts.may_manage && facts.verify_email_to_pay.is_none();
    // One verified email unlocks both, so a purchase that can be paid for or cancelled shows one
    // notice, whose link comes back to pay.
    let verify = match (facts.verify_email_to_pay, facts.verify_email) {
        (Some(href), Some(_)) => Some((
            href,
            t.detail_verify_email_to_pay_or_cancel_title(kind).to_string(),
            t.detail_verify_email_to_pay_description(),
        )),
        (Some(href), None) => {
            Some((href, t.detail_verify_email_to_pay_title(kind).to_string(), t.detail_verify_email_to_pay_description()))
        }
        (None, Some(href)) => {
            Some((href, t.detail_verify_email_to_cancel_title(kind).to_string(), t.detail_verify_email_to_cancel_description()))
        }
        (None, None) => None,
    };
    let held = facts.side == Side::Seller && facts.cases().iter().any(|c| c.active_hold);
    let shipments = facts.shipments();
    // Following the packages is the next step from when they are being sent; before and after, it is
    // one thing among others.
    let follow = matches!(
        (facts.side, facts.state),
        (_, State::Started) | (Side::Seller, State::Paid) | (Side::Buyer, State::PartDelivered)
    ) && !stopped;
    let open = facts.cases().iter().find(|c| !closed(c));
    let problem = (facts.side == Side::Seller && facts.state != State::Cancelled).then_some("seller-cannot-fulfill");
    // Past cancelling here, a buyer asks for it; once the shipment is cancelled, either side does, and
    // it is the next step.
    let unshipped = facts.state == State::Unshipped;
    let ask_to_cancel = match facts.side {
        Side::Buyer => (unshipped || facts.state == State::Started).then_some("buyer-cancel-request"),
        Side::Seller => problem.filter(|_| unshipped),
    };
    html! {
        <section
            class={(Panel, Surface { elevation: Elevation::Process })}
            data-surface-role="order-status"
            data-status={&order.status}
            aria-labelledby="order-now"
        >
            <div class={Heading}>
                <h2 id="order-now" class={LeadTitle {}}>{&headline}</h2>
                if let Some(sentence) = &sentence {
                    <p>{sentence}</p>
                }
            </div>
            if let Some(dispute) = &dispute {
                if !leads {
                    <Alert
                        variant={if dispute.over && !dispute.stop { AlertVariant::Info } else { AlertVariant::Warning }}
                        emphasis={AlertEmphasis::Soft}
                    >
                        <strong>{dispute.title}</strong>
                        <p>{&dispute.text}</p>
                        if let Some(when) = &dispute.when {
                            <p>{when}</p>
                        }
                    </Alert>
                } else if let Some(when) = &dispute.when {
                    <p class={Muted}>{when}</p>
                }
            }
            if let Some((href, title, description)) = &verify {
                <div class={Callout::INFO}>
                    <strong>{title}</strong>
                    <p>{*description}</p>
                    <p><a class={outline()} href={*href}>{t.detail_verify_email()}</a></p>
                </div>
            }
            if cannot_pay {
                <p class={Muted}>{t.detail_payment_authority_unavailable()}</p>
            }
            if held {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.order_hold_title()}</strong>
                    <p>{p.order_hold_text(usd(t, &order.seller_payout_amount))}</p>
                </Alert>
            }
            <div class={Row}>
                if let Some(pay) = &pay {
                    // The payment may already be on its way, so this does not lead.
                    // Without that payment's id it is the start page, which cannot resume it.
                    if facts.state == State::Confirming {
                        <a class={outline()} href={pay}>{p.order_go_to_payment()}</a>
                    } else {
                        <a class={primary()} href={pay}>{t.detail_pay_now()}</a>
                    }
                }
                if let Some(shipments) = &shipments {
                    <a class={if follow { primary() } else { outline() }} href={shipments}>{p.order_shipments()}</a>
                }
                if let Some(case) = open {
                    <a class={outline()} href={&case_href(case)}>{p.order_case_open()}</a>
                } else {
                    if ask_to_cancel.is_some() {
                        <a
                            class={if unshipped { primary() } else { outline() }}
                            href={&support_for(&order.order_id, ask_to_cancel)}
                        >
                            {t.detail_ask_to_cancel()}
                        </a>
                    }
                    if ask_to_cancel != problem || problem.is_none() {
                        <a class={outline()} href={&support_for(&order.order_id, problem)}>{t.detail_open_support()}</a>
                    }
                }
                if facts.can_cancel {
                    <Cancel t={t} p={p} facts={facts} />
                }
            </div>
        </section>
    }
}

/// Cancel, which asks in a dialog before it posts.
#[component(css = OrderPage)]
fn Cancel<'a>(t: OrdersMsg, p: Pilot, facts: &'a Known<'a>) -> impl Render {
    let label = t.detail_cancel_projection(facts.kind(t)).to_string();
    // A disputed payment is not refunded before the bank has decided, nor what it returned itself; and
    // a seller who can't ship is not blamed for cancelling.
    let description = match (facts.side, facts.order.payment_dispute_state.as_deref()) {
        (Side::Buyer, Some("open")) => p.order_cancel_open_text(),
        (Side::Buyer, Some("lost")) => p.order_cancel_lost_text(),
        (Side::Buyer, _) => p.order_cancel_text(),
        (Side::Seller, Some("open")) => p.order_cancel_sale_open_text(),
        (Side::Seller, Some("lost")) => p.order_cancel_sale_lost_text(),
        (Side::Seller, _) => p.order_cancel_sale_text(),
    };
    let (title, keep) = match facts.side {
        Side::Buyer => (p.order_cancel_title(), p.order_cancel_keep()),
        Side::Seller => (t.detail_cancel_sale_confirm_title(), t.detail_cancel_sale_confirm_cancel()),
    };
    html! {
        <button type="button" class={ghost()} command="show-modal" commandfor={CancelDialogId}>{&label}</button>
        <dialog
            id={CancelDialogId}
            class={Dialog { size: DialogSize::Sm }}
            closedby="any"
            aria-labelledby="cancel-title"
            aria-describedby="cancel-text"
        >
            <div class={DialogHeader {}}><h2 id="cancel-title">{title}</h2></div>
            <p id="cancel-text">{description}</p>
            <form method="post" action={&cancel_href(facts.side, &facts.order.order_id)}>
                <div class={DialogFooter {}}>
                    <button type="button" class={outline()} command="close" commandfor={CancelDialogId}>{keep}</button>
                    <button type="submit" class={destructive()}>{&label}</button>
                </div>
            </form>
        </dialog>
    }
}

/// What was ordered, each line with its options and what it cost.
#[component(css = OrderPage)]
fn Items<'a>(t: OrdersMsg, p: Pilot, facts: &'a Known<'a>) -> impl Render {
    let order = facts.order;
    let held: u64 = match facts.side {
        Side::Seller => order.inventory_holds.iter().filter(|h| h.status == "active").map(|h| h.quantity).sum(),
        Side::Buyer => 0,
    };
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="order-items">
            <h2 id="order-items" class={PartTitle {}}>{t.list_items()}</h2>
            <ul class={Lines}>
                for line in &order.lines {
                    <li><Line t={t} p={p} side={facts.side} line={line} /></li>
                }
            </ul>
            if held > 0 {
                <p class={Muted}>{p.order_set_aside(held)}</p>
            }
        </section>
    }
}

/// A line: the item, its options, how many and its total; on a purchase, the pictures the seller
/// showed when the offer was accepted.
#[component(css = OrderPage)]
fn Line<'a>(t: OrdersMsg, p: Pilot, side: Side, line: &'a OrderLine) -> impl Render {
    let images: Vec<(String, String)> = if side == Side::Buyer {
        line.listing_evidence_gallery
            .iter()
            .filter_map(|image| {
                let asset = ["catalog-detail", "search-card"]
                    .iter()
                    .find_map(|role| image.assets.iter().find(|a| a.role == *role))
                    .or(image.assets.first())?;
                let name = || named(&line.item_title, line.card_variant.as_deref());
                let alt = image.alt_text.clone().unwrap_or_else(|| p.orders_evidence_alt(name()).to_string());
                Some((super::on_marketplace(&asset.public_url), alt))
            })
            .collect()
    } else {
        Vec::new()
    };
    let count = if line.quantity > 1 {
        p.order_each(pilot::OrderEach { quantity: line.quantity, price: usd(t, &line.unit_price_amount) }).to_string()
    } else {
        p.order_quantity(line.quantity).to_string()
    };
    html! {
        <article class={LineItem}>
            <div class={LineHead}>
                <h3 class={Strong}>{&line.item_title}</h3>
                <p class={Amount}><NumericValue value={&usd(t, &line.line_total_amount)} /></p>
            </div>
            if let Some(subtitle) = &line.item_subtitle {
                <p class={Muted}>{subtitle}</p>
            }
            <PrintingLine printing={line.card_variant.as_deref()} said={line.item_subtitle.as_deref()} lead={false} />
            if let Some(summary) = &line.product_summary {
                <ul class={Chips}>
                    for option in &options(Some(summary)) {
                        <li class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{option}</li>
                    }
                </ul>
            }
            <p class={Muted}>{&count}</p>
            if !images.is_empty() {
                <div class={Heading}>
                    <p class={Strong}>{t.detail_seller_evidence_at_acceptance()}</p>
                    <ul class={Evidence}>
                        for (src, alt) in &images {
                            <li><img class={EvidenceImage} src={src} alt={alt} loading="lazy"></li>
                        }
                    </ul>
                    <p class={Muted}>{t.detail_seller_evidence_at_acceptance_description()}</p>
                </div>
            }
        </article>
    }
}

/// Labels beside their amounts, then the one they add up to.
#[component(css = OrderPage)]
fn Sums<'a>(lines: Vec<(&'a str, String)>, total: (&'a str, String)) -> impl Render {
    html! {
        <dl class={Amounts}>
            for (label, value) in lines.iter() {
                <div>
                    <dt>{*label}</dt>
                    <dd><NumericValue value={value} /></dd>
                </div>
            }
            <div class={Sum}>
                <dt>{total.0}</dt>
                <dd><NumericValue value={&total.1} /></dd>
            </div>
        </dl>
    }
}

/// What the buyer pays, and once they have, what the payment came to and what they got back. Payments adds its fee to a
/// payment, which may cover several orders, so no order's total has it, and the fee of a shared
/// payment is never divided between them.
#[component(css = OrderPage)]
fn Total<'a>(t: OrdersMsg, p: Pilot, order: &'a OrderDetail, paid: Option<&'a Paid>) -> impl Render {
    let lines = vec![
        (t.list_items(), usd(t, &order.item_subtotal_amount)),
        (t.detail_shipping(), usd(t, &order.shipping_charge_amount)),
        (p.order_sales_tax(), usd(t, &order.sales_tax_amount)),
    ];
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="order-total">
            <h2 id="order-total" class={PartTitle {}}>{p.orders_summary()}</h2>
            <Sums lines={lines} total={(t.list_total(), usd(t, &order.total_amount))} />
            if let Some(paid) = paid {
                <PaidWith t={t} p={p} paid={paid} />
            } else if order.status != "cancelled" {
                <p class={Muted}>{p.order_total_without_fee()}</p>
            }
            if let Some(back) = order.money_timeline.as_ref().filter(|m| cents(&m.refunded_amount) > 0) {
                <p class={Strong}>{p.order_you_refunded(money(t, &back.refunded_amount, &back.currency_code))}</p>
            }
        </section>
    }
}

/// The payment that paid for the purchase: its fee and what it came to, or, when it paid for others
/// too, that it did.
#[component(css = OrderPage)]
fn PaidWith<'a>(t: OrdersMsg, p: Pilot, paid: &'a Paid) -> impl Render {
    let amount = money(t, &paid.amount, &paid.currency_code);
    let fee = (cents(&paid.fee_amount) > 0).then(|| money(t, &paid.fee_amount, &paid.currency_code));
    let together = (paid.orders > 1).then(|| match &fee {
        Some(fee) => p.order_paid_together(pilot::OrderPaidTogether { count: paid.orders, amount: &amount, fee }).to_string(),
        None => p.order_paid_together_no_fee(pilot::OrderPaidTogetherNoFee { count: paid.orders, amount: &amount }).to_string(),
    });
    html! {
        if let Some(together) = &together {
            <p>{together}</p>
        } else {
            <dl class={Amounts}>
                if let Some(fee) = &fee {
                    <div>
                        <dt>{p.order_checkout_fee()}</dt>
                        <dd><NumericValue value={fee} /></dd>
                    </div>
                }
                <div class={Sum}>
                    <dt>{p.order_you_paid()}</dt>
                    <dd><NumericValue value={&amount} /></dd>
                </div>
            </dl>
        }
        <p><a href={&payment_href(&paid.payment_id)}>{p.order_view_payment()}</a></p>
    }
}

/// What the seller is paid, in lines that add up to it. The seller agreement promises Order
/// Protection and the shipping allowance each on their own; the allowance is what the buyer was not
/// charged, so it is said beside the lines and not added to them.
///
/// The amount goes to the seller's balance, as pending, when the buyer's payment is captured, and is
/// theirs to pay out once delivery is recorded and Settlement's clearance window has passed; a refund
/// or a dispute can take it back even then. So the page says which of those this order has reached,
/// and never calls the amount a payout, which is the transfer to the seller's bank.
#[component(css = OrderPage)]
fn Payout<'a>(t: OrdersMsg, p: Pilot, facts: &'a Known<'a>) -> impl Render {
    let unpaid = matches!(facts.state, State::Reserving | State::AwaitingPayment | State::Confirming);
    let paid = matches!(facts.state, State::Paid | State::Preparing | State::Started | State::Unshipped);
    let o = facts.order;
    let lost = o.payment_dispute_state.as_deref() == Some("lost");
    let (items, fee) = (cents(&o.item_subtotal_amount), cents(&o.marketplace_sales_fee_amount));
    let protection = cents(&o.protection_allowance_amount);
    let shipping = cents(&o.seller_payout_amount) - (items - fee - protection);
    let lines = vec![
        (t.list_items(), from_cents(t, items)),
        (p.order_sales_fee(), from_cents(t, -fee)),
        (t.detail_buyer_protection(), from_cents(t, -protection)),
        (p.order_payout_shipping(), from_cents(t, shipping)),
    ];
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="order-total">
            <h2 id="order-total" class={PartTitle {}}>
                {if unpaid { p.order_payout_title_unpaid() } else { p.order_payout_title() }}
            </h2>
            if facts.state == State::Cancelled {
                <p class={Muted}>{p.order_payout_cancelled()}</p>
            } else {
                <Sums lines={lines} total={(p.order_you_get(), usd(t, &o.seller_payout_amount))} />
                <p class={Muted}>
                    if cents(&o.shipping_allowance_amount) > 0 {
                        {p.order_payout_allowance(usd(t, &o.shipping_allowance_amount))}" "
                    }
                    {p.order_payout_postage()}
                </p>
                if lost {
                    <p data-order-money="lost">
                        {p.order_payout_lost()}" "
                        <a href={crate::app::url::Money::default()}>{p.order_payout_money()}</a>
                    </p>
                } else if unpaid {
                    <p data-order-money="unpaid">{p.order_payout_unpaid()}</p>
                } else if paid {
                    <p data-order-money="pending">
                        {p.order_payout_pending()}" "
                        <a href={crate::app::url::Money::default()}>{p.order_payout_money()}</a>
                        " \u{b7} "
                        <a href={&on_public("/help/selling/getting-paid")}>{p.order_payout_how()}</a>
                    </p>
                }
            }
            if let Some(money) = facts.refunded() {
                <p>
                    {p.order_buyer_refunded(self::money(t, &money.refunded_amount, &money.currency_code))}
                    if facts.state != State::Cancelled {
                        " " {p.order_payout_before_refund()}
                    }
                </p>
            }
            <p class={Muted}>{p.order_buyer_total(usd(t, &o.total_amount))}</p>
        </section>
    }
}

/// Where the order is sent, and how fast.
#[component(css = OrderPage)]
fn ShipTo<'a>(p: Pilot, order: &'a OrderDetail) -> impl Render {
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="order-ship-to">
            <h2 id="order-ship-to" class={PartTitle {}}>{p.shipment_ship_to()}</h2>
            <address class={Address}>
                for line in &destination(p, order) {
                    <span>{line}</span>
                }
            </address>
            <dl class={Amounts}>
                <div>
                    <dt>{p.shipment_speed()}</dt>
                    <dd>{speed(p, &order.shipping_option)}</dd>
                </div>
            </dl>
        </section>
    }
}

/// The shipping address's lines.
fn destination(p: Pilot, order: &OrderDetail) -> Vec<String> {
    let a = &order.shipping_destination_snapshot;
    let part = |part: &Option<String>| part.clone().unwrap_or_default();
    let (city, state, postal_code) = (part(&a.city), part(&a.state), part(&a.postal_code));
    written(
        &part(&a.name),
        a.company.as_deref(),
        &part(&a.line1),
        a.line2.as_deref(),
        (&city, &state, &postal_code),
        country_name(p, &part(&a.country)),
    )
}

/// What happened to the buyer's money: paid, then each refund as it went.
fn events(clock: Clock, t: OrdersMsg, order: &OrderDetail) -> Vec<(&'static str, Option<MoneyDisplay>, String)> {
    let mut events = Vec::new();
    if let Some(paid) = &order.ready_for_fulfillment_at {
        events.push((t.money_paid(), None, clock.moment(paid)));
    }
    for refund in order.money_timeline.iter().flat_map(|m| &m.refunds) {
        let amount = refund.amount.as_deref().map(|a| money(t, a, &refund.currency_code).into());
        events.push((t.money_refund_requested(), amount, clock.moment(&refund.requested_at)));
        match (refund.status.as_str(), &refund.issued_at, &refund.failed_at) {
            ("issued", Some(at), _) => events.push((
                t.money_refund_issued(),
                Some(MoneyDisplay::Fallback(t.money_refund_issued_eta().to_owned())),
                clock.moment(at),
            )),
            ("failed", _, Some(at)) => events.push((
                t.money_refund_failed(),
                Some(MoneyDisplay::Fallback(t.money_refund_failed_support().to_owned())),
                clock.moment(at),
            )),
            _ => {}
        }
    }
    events
}

/// The order's support cases, each with where it stands.
#[component(css = OrderPage)]
fn Cases<'a>(p: Pilot, cases: &'a [SupportCase]) -> impl Render {
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="order-cases">
            <h2 id="order-cases" class={PartTitle {}}>{p.order_cases_title()}</h2>
            <ul class={Lines}>
                for case in cases {
                    <li class={Row}>
                        <a href={&case_href(case)}>{&display_reference(&case.support_request_id)}</a>
                        if closed(case) {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {p.order_cases_closed()}
                            </span>
                        } else {
                            <span class={Badge { tone: BadgeTone::Info, emphasis: BadgeEmphasis::Soft }}>
                                {p.order_cases_open()}
                            </span>
                        }
                    </li>
                }
            </ul>
        </section>
    }
}

/// Where the order's review is.
#[derive(Clone, Copy)]
enum ReviewState<'a> {
    /// The reviews could not be read.
    Unavailable,
    Held,
    Expired,
    /// The account may write it, or has written it.
    Open(&'a ReviewOpportunity),
}

/// An order's review, or `None` while there is none to write.
fn review_state(order: &OrderDetail) -> Option<ReviewState<'_>> {
    let Some(review) = order.review_outcome.as_ref().filter(|r| r.status != "unavailable") else {
        return Some(ReviewState::Unavailable);
    };
    let opportunity = review.opportunity.as_ref()?;
    let written = opportunity.active_review_id.is_some();
    match opportunity.submission_state.as_str() {
        "held" => Some(ReviewState::Held),
        "expired" if !written => Some(ReviewState::Expired),
        _ if !written && opportunity.window_expired => Some(ReviewState::Expired),
        _ => Some(ReviewState::Open(opportunity)),
    }
}

#[component(css = OrderPage)]
fn Review<'a>(t: OrdersMsg, p: Pilot, facts: &'a Known<'a>, review: ReviewState<'a>) -> impl Render {
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="order-review">
            <h2 id="order-review" class={PartTitle {}}>{p.order_review()}</h2>
            match review {
                ReviewState::Unavailable => {
                    <p>{t.outcome_review_unavailable()}</p>
                    <p class={Muted}>{t.outcome_review_unavailable_description()}</p>
                }
                ReviewState::Held => {
                    <p>{t.outcome_review_held()}</p>
                    <p class={Muted}>{p.order_review_held()}</p>
                }
                ReviewState::Expired => { <p class={Muted}>{t.outcome_review_expired_description()}</p> }
                ReviewState::Open(opportunity) => { <ReviewPrompt t={t} facts={facts} opportunity={opportunity} /> }
            }
        </section>
    }
}

/// A review the account may write, or has written.
#[component(css = OrderPage)]
fn ReviewPrompt<'a>(t: OrdersMsg, facts: &'a Known<'a>, opportunity: &'a ReviewOpportunity) -> impl Render {
    let id = &facts.order.order_id;
    let (counterparty, new) = match facts.side {
        Side::Buyer => ("seller", crate::app::url::PurchaseReview { id, ask: Default::default() }.href()),
        Side::Seller => ("buyer", crate::app::url::SaleReview { id, ask: Default::default() }.href()),
    };
    let ask = t
        .callout_ready_for_counterparty_review(crate::text::orders_msg::CalloutReadyForCounterpartyReview {
            transaction_label: facts.kind(t),
            counterparty_role: counterparty,
        })
        .to_string();
    let published = opportunity.revealed && opportunity.active_review_revealed_at.is_some();
    // A review is what is left to do once everything arrived.
    let last = facts.side == Side::Buyer && facts.state == State::Delivered;
    html! {
        if let Some(written) = opportunity.active_review_id.as_deref() {
            <div class={Row}>
                <p>{t.callout_your_account_review_is_already_active()}</p>
                <span
                    class={Badge { tone: if published { BadgeTone::Success } else { BadgeTone::Neutral }, emphasis: BadgeEmphasis::Soft }}
                >
                    {if published { t.callout_revealed() } else { t.callout_awaiting_reveal() }}
                </span>
            </div>
            <p>
                <a class={outline()} href={&crate::app::url::Review { id: written, place: Default::default() }.href()}>
                    {t.callout_open_your_review()}
                </a>
            </p>
        } else {
            <p>{&ask}</p>
            if opportunity.submission_state == "allowed" {
                <p>
                    <a class={if last { primary() } else { outline() }} href={&new}>{t.callout_leave_account_review()}</a>
                </p>
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_support_request_is_shown_by_its_reference() {
        assert_eq!(display_reference("sup_01M5SPB8DCX26R20QVHASPF77D"), "SUP-HASPF77D");
        assert_eq!(display_reference("sup_seed_case"), "sup_seed_case");
        assert_eq!(display_reference("xyz_01M5SPB8DCX26R20QVHASPF77D"), "xyz_01M5SPB8DCX26R20QVHASPF77D");
        // I, L, O and U are not Crockford base 32.
        assert_eq!(display_reference("sup_01M5SPB8DCX26R20QVHASPF7IL"), "sup_01M5SPB8DCX26R20QVHASPF7IL");
    }

    #[test]
    fn a_status_is_said_to_the_side_that_reads_it() {
        use corten::i18n::Messages as _;
        let p = Pilot::for_locale("en");
        assert_eq!(status_words(p, Side::Buyer, "pending-payment"), "Payment due");
        assert_eq!(status_words(p, Side::Seller, "pending-payment"), "Waiting for payment");
        assert_eq!(status_words(p, Side::Seller, "ready-for-fulfillment"), "Paid");
        assert_eq!(status_words(p, Side::Buyer, "on-hold"), "on-hold", "a status without words is its code");
    }
}
