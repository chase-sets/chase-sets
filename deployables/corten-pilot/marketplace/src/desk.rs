//! The Seller Desk home (marketplace's `account-desk` route, `/account/desk`): what needs the
//! seller, most important first, and the numbers that describe the business.
//!
//! Reads, at once and each best-effort, as marketplace's loader makes them: the attention queue
//! (Marketplace's `/account/seller-attention-queue`, which composes every context's source and
//! sorts them), the listings' counts by status, and Ordering's open order count. A queue the API
//! cannot answer is every source unavailable; a count that fails is its figure's "Unavailable".
//! A seller who may see payouts also gets the wallet's balance and the next payout, from the reads
//! the money page makes; for anyone else neither is read nor shown. A member who may see what sales
//! earned also gets the last 30 days of it, from that page's own read. It adds up every order in the
//! period, so the Desk waits only a moment for it.
//! Marketplace's loader also reads the first 100 offer matches and the first 100 listings; it uses
//! neither the offers nor the rows, so the pilot reads no offers and one listing (the counts are
//! the account's, whatever the page).
//!
//! The page has no writes and no script: every row is a link.
use corten::{
    extract::State,
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::Serialize;
use std::time::Duration;

use crate::{
    api::{
        AttentionQueue, AttentionRollup, AttentionSource, DeskCalls as _, MoneyCalls as _, NextPayout, PayoutSummary,
        SellerListingList as _, Wallet,
    },
    app::{CHANNELS_VIEW, PAYOUTS_VIEW, Shared, sign_in},
    auth::DeskSeller,
    clock::Clock,
    sale_earnings::{self, Recent},
    text::DeskMsg,
    views::{self, Layout},
};

/// The queue's sources, in the order the contract lists them (`SELLER_ATTENTION_SOURCES`).
pub const SOURCES: [&str; 9] = [
    "fulfillment-ship-by",
    "fulfillment-channel-orders",
    "settlement-blocked-payout",
    "inventory-resolution",
    "channel-action",
    "offer-response",
    "pricing-repricing",
    "listing-action",
    "dispute-response",
];

/// How long the Desk waits for what sales earned.
const EARNINGS_WAIT: Duration = Duration::from_secs(2);

/// The figures: one the page could not read is `None`, its figure "Unavailable".
#[derive(Clone, Debug, Default, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Kpis {
    pub active_listings: Option<u64>,
    pub open_orders_to_ship: Option<u64>,
    /// `None` when the seller may not see payouts: the page leaves the money out.
    pub money: Option<DeskMoney>,
    /// `None` when the seller may not see it, or sold nothing in the period.
    pub earnings: Option<EarningsFigure>,
}

/// What the last 30 days of sales earned, when Channels could say in time.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum EarningsFigure {
    Unavailable,
    Known(Recent),
}

/// The seller's money at a glance.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeskMoney {
    pub wallet: Option<Wallet>,
    pub next_payout: PayoutFigure,
}

/// The next payout, when Settlement could say.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum PayoutFigure {
    /// The read failed, or did not cover every payout.
    Unavailable,
    NoneScheduled,
    Next(NextPayout),
}

impl PayoutFigure {
    fn of(summary: Option<PayoutSummary>) -> PayoutFigure {
        match summary {
            Some(summary) if summary.complete() => summary.next_payout.map_or(PayoutFigure::NoneScheduled, PayoutFigure::Next),
            _ => PayoutFigure::Unavailable,
        }
    }
}

/// The screen's view model: what the page shows and what a data client gets.
#[derive(Serialize, ToJson)]
pub struct DeskScreen {
    pub queue: AttentionQueue,
    pub kpis: Kpis,
    pub may_view_earnings: bool,
    pub may_view_channels: bool,
}

/// The queue when the API could not answer it (marketplace's `unavailableQueue`).
pub fn unavailable() -> AttentionQueue {
    AttentionQueue {
        items: Vec::new(),
        rollup: AttentionRollup::default(),
        sources: SOURCES
            .iter()
            .map(|id| AttentionSource {
                id: (*id).to_owned(),
                status: "unavailable".to_owned(),
                item_count: 0,
                reason: Some("seller attention queue unavailable".to_owned()),
            })
            .collect(),
        degraded: true,
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(DeskSeller(viewer)): Caller<DeskSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> HtmlResult {
    let clock = Clock::of(&req);
    let caller = config.platform.caller(&headers, config.proto, None);
    let money = async {
        if !viewer.actor.can(PAYOUTS_VIEW) {
            return None;
        }
        Some(tokio::join!(caller.balances(), caller.payouts()))
    };
    let may_view_earnings = sale_earnings::may_view(&viewer);
    let earnings = async {
        if !may_view_earnings {
            return None;
        }
        Some(tokio::time::timeout(EARNINGS_WAIT, sale_earnings::recent(&caller)).await)
    };
    let (queue, listings, open, money, earnings) = tokio::join!(
        caller.seller_attention_queue(),
        caller.seller_listing_page("limit=1&offset=0"),
        caller.open_order_count(),
        money,
        earnings,
    );
    let (wallet, payouts) =
        money.as_ref().map_or((None, None), |(wallet, payouts)| (wallet.as_ref().err(), payouts.as_ref().err()));
    let unearned = earnings.as_ref().and_then(|read| read.as_ref().ok()?.as_ref().err());
    let failed = [queue.as_ref().err(), listings.as_ref().err(), open.as_ref().err(), wallet, payouts, unearned];
    if failed.into_iter().flatten().any(|error| error.status() == Some(StatusCode::UNAUTHORIZED)) {
        return sign_in(&req);
    }
    let queue = queue.unwrap_or_else(|error| {
        tracing::warn!("the seller attention queue's read failed: {error}");
        unavailable()
    });
    let kpis = Kpis {
        active_listings: listings.ok().map(|page| page.status_counts.active),
        open_orders_to_ship: open.ok(),
        money: money.map(|(wallet, payouts)| DeskMoney { wallet: wallet.ok(), next_payout: PayoutFigure::of(payouts.ok()) }),
        earnings: earnings.and_then(|read| match read {
            Ok(Ok(recent)) if recent.order_count == 0 => None,
            Ok(Ok(recent)) => Some(EarningsFigure::Known(recent)),
            Ok(Err(error)) => {
                tracing::warn!("the Desk's sale earnings read failed: {error}");
                Some(EarningsFigure::Unavailable)
            }
            Err(_) => {
                tracing::warn!("the Desk's sale earnings read took too long");
                Some(EarningsFigure::Unavailable)
            }
        }),
    };
    let screen = DeskScreen { queue, kpis, may_view_earnings, may_view_channels: viewer.actor.can(CHANNELS_VIEW) };
    let (req, shown) = (&req, &screen);
    let t: DeskMsg = req.t();
    let head = html! { <meta name="description" content={t.meta_description()}> };
    req.screen(
        &screen,
        html! {
            <Layout req={req} viewer={Some(&viewer)} title={t.title()} head={head}>
                <views::DeskPage t={t} m={req.t()} p={req.t()} clock={clock} screen={shown} />
            </Layout>
        },
    )
}
