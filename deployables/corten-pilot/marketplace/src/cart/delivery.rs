//! A comparison is a single private read. Only the summary can be replaced on an existing
//! document; a normal navigation always draws the lines and summary from the same answer.
use super::{CartScreen, anonymous_cart, document};
use crate::{
    api::{Allocation, Checkout as _, DeliveredQuote, QuoteFigure, QuotedCart, Readiness},
    app::{Shared, url},
    auth::Buyer,
    printing, views,
};
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};

#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Comparison {
    pub snapshot: Option<String>,
    pub revision: Option<String>,
}

pub enum Delivery {
    Plain,
    Deferred,
    CompareAgain,
    Failed,
    Quoted(Box<DeliveredQuote>),
}

pub(super) fn eligible(buyer: &Buyer) -> bool {
    matches!(buyer, Buyer::Account(viewer) if !viewer.guest())
}

impl QuoteFigure {
    pub fn amount(&self) -> Option<&str> {
        match self {
            Self::Exact(s) | Self::Estimated(s) => platform::money::decimal(s).map(|_| s.as_str()),
            Self::Unavailable => None,
        }
    }
}

impl Allocation {
    pub fn complete(&self) -> bool {
        [&self.items, &self.shipping, &self.tax, &self.fees, &self.delivered_total].iter().all(|row| row.amount().is_some())
    }
}

impl DeliveredQuote {
    fn matches(&self, r: &Readiness) -> bool {
        if self.currency != "USD"
            || self.shipping_option != "standard"
            || self.payment_method_category != "card"
            || self.requested_balance_credit_amount != "0.00"
            || r.loaded.snapshot_id.is_empty()
            || self.source_revision.is_empty()
            || self.source_revision != r.loaded.source_revision
            || self.source_revision != r.declined.source_revision
            || self.current.snapshot_id != r.declined.snapshot_id
            || self.current.snapshot_id.is_empty()
        {
            return false;
        }
        let offer = &r.declined.optimization;
        match (&self.alternative, &r.accepted) {
            (None, None) => self.comparison != "lower" && !offer.available && offer.decision == "none",
            (Some(alt), Some(accepted)) => {
                let switch = &accepted.optimization;
                self.comparison == "lower"
                    && self.destination == "first-saved"
                    && self.current.complete()
                    && alt.complete()
                    && self.savings.amount().is_some()
                    && !alt.snapshot_id.is_empty()
                    && alt.snapshot_id == accepted.snapshot_id
                    && self.source_revision == accepted.source_revision
                    && accepted.status == "ready"
                    && offer.available
                    && offer.decision == "declined"
                    && switch.decision == "accepted"
                    && offer.proposed_line_id.as_ref().is_some_and(|id| !id.trim().is_empty())
                    && offer.proposed_listing_id.as_ref().is_some_and(|id| !id.trim().is_empty())
                    && switch.proposed_line_id == offer.proposed_line_id
                    && switch.proposed_listing_id == offer.proposed_listing_id
            }
            _ => false,
        }
    }
}

fn quoted(answer: QuotedCart) -> CartScreen {
    let mut screen = CartScreen::of(answer.cart);
    if screen.ready()
        && screen.readiness.as_ref().is_some_and(|r| answer.delivered_quote.matches(r))
        && (!screen.offer() || screen.offered_line().is_some())
    {
        screen.delivery = Delivery::Quoted(Box::new(answer.delivered_quote));
    } else {
        // Never treat quote savings as item savings, or submit a decision from a malformed pair.
        screen.delivery = Delivery::Failed;
    }
    screen
}

pub(crate) async fn delivered(
    req: Req,
    Caller(buyer): Caller<Buyer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::DeliveredCart>,
) -> HtmlResult<Patches> {
    if !eligible(&buyer) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let caller = config.platform.caller(&headers, config.proto, None);
    let presented = anonymous_cart(&headers);
    let mut answer = caller.delivered_cart(presented).await;
    if let Ok(answer) = &mut answer {
        printing::fill(&config, &mut answer.cart.items).await;
    }
    let result = answer.map(quoted);
    req.patch_or_with(
        |action| {
            let (req, result) = (&req, &result);
            async move {
                let Ok(screen) = result else {
                    // The runtime keeps the working subtotal and Checkout form on a failed read.
                    return Err(corten::Error::status(StatusCode::BAD_GATEWAY));
                };
                let same = screen.readiness.as_ref().is_some_and(|r| {
                    route.comparison.snapshot.as_ref() == Some(&r.loaded.snapshot_id)
                        && route.comparison.revision.as_ref() == Some(&r.loaded.source_revision)
                });
                if !same {
                    return action.patch(html! { <views::ChangedSummary t={req.t()} /> });
                }
                action.patch(html! { <views::OrderSummary t={req.t()} screen={screen} paused={false} document={false} /> })
            }
        },
        || async {
            match &result {
                Ok(screen) => document(&req, &buyer, screen, None),
                Err(_) => {
                    let mut cart = caller.account_cart(presented).await.map_err(crate::app::api_refused)?;
                    printing::fill(&config, &mut cart.items).await;
                    let mut screen = CartScreen::of(cart);
                    screen.delivery = Delivery::Failed;
                    document(&req, &buyer, &screen, None)
                }
            }
        },
    )
    .await
}
