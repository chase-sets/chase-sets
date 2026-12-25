//! The Seller Desk home (marketplace's `account-desk` route, `/account/desk`): what needs the
//! seller, most important first, and the numbers that describe the business.
//!
//! Reads, at once and each best-effort, as marketplace's loader makes them: the attention queue
//! (Marketplace's `/account/seller-attention-queue`, which composes every context's source and
//! sorts them), the listings' counts by status, and Ordering's open order count. A queue the API
//! cannot answer is every source unavailable; a count that fails is its figure's "Unavailable".
//! A seller who may see payouts also gets the wallet's balance and the next payout, from the reads
//! the money page makes; for anyone else neither is read nor shown.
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

use crate::{
    api::{
        AttentionQueue, AttentionRollup, AttentionSource, DeskCalls as _, MoneyCalls as _, NextPayout, PayoutSummary,
        SellerListingList as _, Wallet,
    },
    app::{PAYOUTS_VIEW, Shared, sign_in},
    auth::DeskSeller,
    clock::Clock,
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

/// The figures: one the page could not read is `None`, its figure "Unavailable".
#[derive(Clone, Debug, Default, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Kpis {
    pub active_listings: Option<u64>,
    pub open_orders_to_ship: Option<u64>,
    /// `None` when the seller may not see payouts: the page leaves the money out.
    pub money: Option<DeskMoney>,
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
    let (queue, listings, open, money) = tokio::join!(
        caller.seller_attention_queue(),
        caller.seller_listing_page("limit=1&offset=0"),
        caller.open_order_count(),
        money,
    );
    let (wallet, payouts) =
        money.as_ref().map_or((None, None), |(wallet, payouts)| (wallet.as_ref().err(), payouts.as_ref().err()));
    let failed = [queue.as_ref().err(), listings.as_ref().err(), open.as_ref().err(), wallet, payouts];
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
    };
    let screen = DeskScreen { queue, kpis };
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
