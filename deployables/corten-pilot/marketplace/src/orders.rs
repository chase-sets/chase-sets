//! The account's orders (Ordering's `account-purchases`, `account-purchase`, `account-sales` and
//! `account-sale`): a page of the account's purchases or sales, each one's page, and Cancel on it
//! while it is still open. A cancellation redirects to the order's page with its receipt, which
//! reads after it; a page that has not caught up yet says so and reads again.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/purchases?limit=..&offset=..` | a page of the buyer's purchases |
//! | `GET /account/purchases/{id}?after_write=..` | a purchase |
//! | `POST /account/purchases/{id}/cancel` | cancel it, then its page |
//! | `GET /account/sales?limit=..&offset=..` | a page of the seller's sales |
//! | `GET /account/sales/{id}?after_write=..` | a sale |
//! | `POST /account/sales/{id}/cancel` | cancel it, then its page |
//!
//! Ordering knows which payment a purchase was paid with, and Payments what it came to, so a
//! purchase's page asks Payments for that one payment. Without an answer the page leaves it out.
use std::time::Duration;

use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::receipt::Receipt;
use serde::Serialize;

use crate::{
    api::{
        AccountPayment, ApiError, ChannelCalls as _, InventorySyncHold, OrderDetail, OrderList, Orders as _, PaymentCalls as _,
        Side,
    },
    app::{CHANNELS_VIEW, Config, ORDERS_MANAGE, PAYOUTS_VIEW, Shared, VIEW as INVENTORY_VIEW, read_failed, sign_in, url},
    auth::{OrderBuyer, OrderSeller, Viewer},
    cart::AfterWrite,
    clock::Clock,
    email_verification::{self, Purpose},
    text::{OrdersMsg, Pilot},
    views::{self, Layout},
};

/// A page's length when the address names none (`orderListPage`'s `DEFAULT_LIMIT`), and the most.
const DEFAULT_LIMIT: u32 = 100;
const MAX_LIMIT: u32 = 250;

/// Which page of the list the address asks for (`orderListPageQuery`): `limit` from 1 to 250, 100
/// when it is missing, zero or not a number; `offset` from 0.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Paging {
    pub limit: Option<String>,
    pub offset: Option<String>,
}

impl Paging {
    pub fn at(limit: u32, offset: u32) -> Self {
        Paging { limit: Some(limit.to_string()), offset: Some(offset.to_string()) }
    }

    pub fn limit(&self) -> u32 {
        match self.limit.as_deref().and_then(|l| l.trim().parse::<f64>().ok()) {
            Some(l) if l.is_finite() && l != 0.0 => l.clamp(1.0, MAX_LIMIT as f64) as u32,
            _ => DEFAULT_LIMIT,
        }
    }

    pub fn offset(&self) -> u32 {
        match self.offset.as_deref().and_then(|o| o.trim().parse::<f64>().ok()) {
            Some(o) if o.is_finite() => o.clamp(0.0, u32::MAX as f64) as u32,
            _ => 0,
        }
    }
}

/// The list's view model: what the page shows and what a data client gets.
#[derive(Serialize, ToJson)]
pub struct ListScreen {
    pub side: Side,
    pub orders: OrderList,
    pub may_view_history: bool,
    pub may_view_earnings: bool,
    #[serde(rename = "syncHolds", skip_serializing_if = "Vec::is_empty")]
    pub sync_holds: Vec<InventorySyncHold>,
    #[serde(rename = "syncUnavailable", skip_serializing_if = "std::ops::Not::not")]
    pub sync_unavailable: bool,
}

impl ListScreen {
    /// The page shown (from 1) and how many there are (at least 1).
    pub fn page(&self) -> (u64, u64) {
        let size = self.orders.limit.max(1);
        (self.orders.offset / size + 1, self.orders.total.div_ceil(size).max(1))
    }

    /// Whether the list has more than one page (`showPagination`) and this is one of them.
    pub fn paged(&self) -> bool {
        self.orders.total > self.orders.limit && !self.orders.items.is_empty()
    }

    /// The list's page `page` (from 1).
    pub fn page_href(&self, page: u64) -> String {
        let size = self.orders.limit.max(1);
        let paging = Paging::at(size as u32, (page.saturating_sub(1) * size) as u32);
        list_href(self.side, paging)
    }
}

/// An order's view model.
#[derive(Serialize, ToJson)]
pub struct OrderScreen {
    pub side: Side,
    /// `None` while a read after a write has not caught up.
    pub order: Option<OrderDetail>,
    /// The payment that paid for a purchase, when Payments has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paid: Option<Paid>,
    /// What a cancellation the API refused said (marketplace's `actionData.error`).
    pub notice: Option<String>,
    /// Whether the caller may cancel (`orders.manage`), as account-purchase's cancel authority.
    pub may_cancel: bool,
    /// For a buyer whose cancel Auth withheld until their email is verified, the sign-in that
    /// verifies it and comes back (account-purchase's `verify-email` cancel authority).
    pub verify_email: Option<String>,
    /// The same for paying (account-purchase's `verifyEmailToPayHref`).
    pub verify_email_to_pay: Option<String>,
}

/// What a purchase was paid with. A payment may cover several purchases, and its fee is for all of them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Paid {
    pub payment_id: String,
    /// All of the payment, with its fee and the part a wallet paid.
    pub amount: String,
    pub fee_amount: String,
    pub currency_code: String,
    /// How many purchases it paid for.
    pub orders: usize,
}

impl Paid {
    /// `payment` once its money was taken for `order`, whatever happened to it since.
    fn of(payment: AccountPayment, order: &str) -> Option<Self> {
        let taken = payment.captured_at.is_some()
            || matches!(payment.status.as_str(), "captured" | "refunded" | "partially-refunded" | "disputed");
        (taken && payment.order_ids.iter().any(|id| id == order)).then_some(Paid {
            payment_id: payment.payment_id,
            amount: payment.amount,
            fee_amount: payment.marketplace_checkout_fee_amount,
            currency_code: payment.currency_code,
            orders: payment.order_ids.len(),
        })
    }
}

pub fn list_href(side: Side, page: Paging) -> String {
    match side {
        Side::Buyer => url::Purchases { page }.href(),
        Side::Seller => url::Sales { page }.href(),
    }
}

/// The order's page, read after the write whose receipt it carries.
pub fn order_href(side: Side, id: &str, receipt: Option<&Receipt>) -> String {
    let after = AfterWrite { after_write: receipt.map(Receipt::param), ..Default::default() };
    match side {
        Side::Buyer => url::Purchase { id, after }.href(),
        Side::Seller => url::Sale { id, after }.href(),
    }
}

pub fn cancel_href(side: Side, id: &str) -> String {
    match side {
        Side::Buyer => url::PurchaseCancel { id }.href(),
        Side::Seller => url::SaleCancel { id }.href(),
    }
}

pub(crate) async fn purchases(
    req: Req,
    Caller(OrderBuyer(viewer)): Caller<OrderBuyer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::purchases::Purchases>,
) -> HtmlResult {
    let paging = route.page;
    list(&req, &viewer, &config, &headers, Side::Buyer, &paging).await
}

pub(crate) async fn sales(
    req: Req,
    Caller(OrderSeller(viewer)): Caller<OrderSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::sales::Sales>,
) -> HtmlResult {
    let paging = route.page;
    list(&req, &viewer, &config, &headers, Side::Seller, &paging).await
}

pub(crate) async fn purchase(
    req: Req,
    Caller(OrderBuyer(viewer)): Caller<OrderBuyer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::purchases::Purchase<'_>>,
) -> HtmlResult {
    let (id, after) = (route.id, route.after);
    order(&req, &viewer, &config, &headers, Side::Buyer, &id, &after).await
}

pub(crate) async fn sale(
    req: Req,
    Caller(OrderSeller(viewer)): Caller<OrderSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::sales::Sale<'_>>,
) -> HtmlResult {
    let (id, after) = (route.id, route.after);
    order(&req, &viewer, &config, &headers, Side::Seller, &id, &after).await
}

pub(crate) async fn cancel_purchase(
    req: Req,
    Caller(OrderBuyer(viewer)): Caller<OrderBuyer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::purchases::PurchaseCancel<'_>>,
) -> HtmlResult {
    let id = route.id;
    cancel(&req, &viewer, &config, &headers, Side::Buyer, &id).await
}

pub(crate) async fn cancel_sale(
    req: Req,
    Caller(OrderSeller(viewer)): Caller<OrderSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::sales::SaleCancel<'_>>,
) -> HtmlResult {
    let id = route.id;
    cancel(&req, &viewer, &config, &headers, Side::Seller, &id).await
}

async fn list(req: &Req, viewer: &Viewer, config: &Config, headers: &HeaderMap, side: Side, paging: &Paging) -> HtmlResult {
    let clock = Clock::of(req);
    let caller = config.platform.caller(headers, config.proto, None);
    // A slow or unavailable Channels read must not hide the seller's orders.
    let (orders, holds) = tokio::join!(caller.orders(side, paging.limit(), paging.offset()), async {
        if side != Side::Seller || !viewer.actor.can(CHANNELS_VIEW) {
            return Some(Vec::new());
        }
        if let Ok(Ok(holds)) = tokio::time::timeout(Duration::from_secs(2), caller.inventory_sync_holds()).await {
            return Some(holds);
        }
        // A failed read alone does not mean the seller uses TCGplayer.
        let active = tokio::time::timeout(Duration::from_millis(500), caller.channel_connections(Some("active"), None)).await;
        match active {
            Ok(Ok(page)) if page.items.iter().any(|c| c.provider_key == "tcgplayer" && c.status == "active") => None,
            _ => Some(Vec::new()),
        }
    });
    let orders = match orders {
        Ok(orders) => orders,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let screen = ListScreen {
        side,
        orders,
        may_view_history: side == Side::Seller && viewer.actor.can(CHANNELS_VIEW),
        may_view_earnings: side == Side::Seller
            && [CHANNELS_VIEW, INVENTORY_VIEW, PAYOUTS_VIEW].iter().all(|need| viewer.actor.can(need)),
        sync_unavailable: holds.is_none(),
        sync_holds: holds.unwrap_or_default(),
    };
    let t: OrdersMsg = req.t();
    let (title, description) = match side {
        Side::Buyer => (t.purchases_purchases_marketplace(), t.purchases_track_purchases_and_drill_into_each()),
        Side::Seller => (t.sales_sales_marketplace(), t.sales_review_sales_created_by_checkout_and()),
    };
    let head = html! { <meta name="description" content={description}> };
    let view = html! { <views::OrderList t={t} p={req.t()} clock={clock} screen={&screen} /> };
    req.screen(&screen, html! { <Layout req={req} viewer={Some(viewer)} title={title} head={head}>{view}</Layout> })
}

#[allow(clippy::too_many_arguments)]
async fn order(
    req: &Req,
    viewer: &Viewer,
    config: &Config,
    headers: &HeaderMap,
    side: Side,
    id: &str,
    after: &AfterWrite,
) -> HtmlResult {
    let receipt = Receipt::from_param(after.after_write.as_deref());
    let caller = config.platform.caller(headers, config.proto, receipt.as_ref());
    let order = match caller.order(side, id).await {
        Ok(order) => Some(order),
        // The order's projection has not caught up with the write yet (`loadAfterWrite`'s pending
        // read, which marketplace answers 503 with "We are preparing your purchase").
        Err(error) if receipt.is_some() && error.catching_up() => None,
        Err(error) => return order_failed(req, viewer, side, error, receipt.is_some()),
    };
    let may_cancel = viewer.actor.can(ORDERS_MANAGE);
    // Cancel and Pay now both need orders.manage; one verified email unlocks both.
    let verify = side == Side::Buyer && email_verification::awaits(&viewer.actor, ORDERS_MANAGE);
    let purchase = url::Purchase { id, after: Default::default() }.href();
    let verify_email = verify.then(|| email_verification::sign_in_href(&purchase, Purpose::CancelPurchase));
    let verify_email_to_pay = verify.then(|| email_verification::sign_in_href(&purchase, Purpose::PayPurchase));
    let paid = match &order {
        Some(order) => paid(config, headers, side, order).await,
        None => None,
    };
    let screen = OrderScreen { side, order, paid, notice: None, may_cancel, verify_email, verify_email_to_pay };
    render(req, viewer, screen, StatusCode::OK)
}

/// The payment that paid for a purchase. A slow or failed read never holds the order's page back.
async fn paid(config: &Config, headers: &HeaderMap, side: Side, order: &OrderDetail) -> Option<Paid> {
    let unpaid = matches!(order.status.as_str(), "pending-reservation" | "pending-payment");
    let id = order.payment_id.as_deref().filter(|_| side == Side::Buyer && !unpaid)?;
    let caller = config.platform.caller(headers, config.proto, None);
    match tokio::time::timeout(Duration::from_secs(2), caller.account_payment(id)).await {
        Ok(Ok(payment)) => Paid::of(payment?, &order.order_id),
        Ok(Err(error)) => {
            tracing::warn!("a purchase's payment could not be read: {error}");
            None
        }
        Err(_) => {
            tracing::warn!("a purchase's payment took too long to read");
            None
        }
    }
}

/// A read that failed: a 404 is the error page's Not found, after a write the screen's "could not
/// be verified", else as every list's read.
fn order_failed(req: &Req, viewer: &Viewer, side: Side, error: ApiError, after_write: bool) -> HtmlResult {
    if error.status() == Some(StatusCode::NOT_FOUND) {
        return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND));
    }
    let p: Pilot = req.t();
    let unverified = match side {
        Side::Buyer => p.orders_purchase_unverified(),
        Side::Seller => p.orders_sale_unverified(),
    };
    read_failed(req, Some(viewer), error, after_write.then_some(unverified))
}

/// Cancels the order: its page with the cancellation's receipt, or with what the API said when it
/// refused (the order read again as it is now).
async fn cancel(req: &Req, viewer: &Viewer, config: &Config, headers: &HeaderMap, side: Side, id: &str) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let refused = match caller.cancel_order(side, id).await {
        Ok(receipt) => {
            let after = AfterWrite { after_write: receipt.as_ref().map(Receipt::param), ..Default::default() };
            return match side {
                Side::Buyer => req.redirect(&url::Purchase { id, after }),
                Side::Seller => req.redirect(&url::Sale { id, after }),
            };
        }
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) => match error.refusal() {
            Some(message) => (error.status().unwrap_or(StatusCode::CONFLICT), message.to_owned()),
            // The API failed: the error page, as a gateway's.
            None => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
        },
    };
    let (status, message) = refused;
    let order = match caller.order(side, id).await {
        Ok(order) => order,
        Err(error) => return order_failed(req, viewer, side, error, false),
    };
    let paid = paid(config, headers, side, &order).await;
    render(
        req,
        viewer,
        OrderScreen {
            side,
            order: Some(order),
            paid,
            notice: Some(message),
            may_cancel: true,
            verify_email: None,
            verify_email_to_pay: None,
        },
        status,
    )
}

fn render(req: &Req, viewer: &Viewer, screen: OrderScreen, status: StatusCode) -> HtmlResult {
    let clock = Clock::of(req);
    let t: OrdersMsg = req.t();
    let (title, description) = match screen.side {
        Side::Buyer => (t.purchase_purchase_marketplace(), t.purchase_inspect_a_purchase_cancel_it_while()),
        Side::Seller => (t.sale_sale_marketplace(), t.sale_inspect_a_sale_cancel_it_while()),
    };
    let again = screen.order.is_none();
    let head = html! {
        <meta name="description" content={description}>
        if again {
            <ReadAgain after={Duration::from_secs(2)} />
        }
    };
    let view = html! { <views::OrderPage t={t} p={req.t()} clock={clock} screen={&screen} /> };
    let page = html! { <Layout req={req} viewer={Some(viewer)} title={title} head={head}>{view}</Layout> };
    if status == StatusCode::OK { req.screen(&screen, page) } else { req.page_with_status(status, page) }
}
