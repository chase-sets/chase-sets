//! The route itself: who may call it, and what is asked of each context.

use crate::{
    NAME,
    queue::{
        self, CHANNEL_ORDERS, CHANNELS, IMPORTS, LISTINGS, Loaded, MISSHAPEN, MISSING, OFFERS,
        PAYOUTS, REPRICING, SHIP_BY, Source, is_item, millis,
    },
    sources,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Refusals, Rule, Waits,
};
use chase_sets_channels_api::attention_of;
use chase_sets_event_store::{Pool, now};
use chase_sets_fulfillment_api::for_attention::{self, Work};
use chase_sets_inventory_api::for_attention::unresolved_imports;
use chase_sets_pricing_api::repricing_attention;
use chase_sets_settlement_api::blocked_payouts;
use http::Method;
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;

const QUEUE: &str = "/api/marketplace/account/seller-attention-queue";

/// `REQUIRED_PERMISSIONS`
pub const NEEDED: [&str; 6] = [
    "inventory.view",
    "listings.view",
    "offers.view",
    "fulfillment.view",
    "payouts.view",
    "channels.view",
];

/// `WORK_WAIT_MS`: the rest of the list is not held up longer by the orders of other channels.
pub const PATIENCE: Duration = Duration::from_millis(5_000);

const MARKETPLACE: &str = "marketplace";
const PRICING: &str = "pricing";

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[Rule {
            method: Method::GET,
            path: QUEUE,
            access: Access::AllOf(&NEEDED),
            refusals: Refusals {
                signed_out: Some("authentication_required"),
                forbidden: Some("authorization_forbidden"),
            },
            waits: Waits::All,
        }],
        relayed: &[],
        // The route is one of Marketplace's, so it waits for what they wait for.
        projections: chase_sets_marketplace_api::CONTEXT.mount.projections,
    },
    reads: &[
        MARKETPLACE,
        "catalog",
        "channels",
        "fulfillment",
        "inventory",
        "ordering",
        PRICING,
        "settlement",
    ],
    settings: &for_attention::SETTINGS,
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    fulfillment: Work,
    marketplace: Pool,
    channels: Pool,
    inventory: Pool,
    pricing: Pool,
    settlement: Pool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            fulfillment: Work::new(hosted),
            marketplace: hosted.database(MARKETPLACE),
            channels: hosted.database("channels"),
            inventory: hosted.database("inventory"),
            pricing: hosted.database(PRICING),
            settlement: hosted.database("settlement"),
        }
    }

    /// `createSellerAttentionQueueRoutes`, with the sources in the order the TypeScript API has them.
    async fn queue(&self, call: Call) -> Result<Answer, Failed> {
        let trace = call.trace.clone();
        let caller = call.signed_in()?;
        let account = caller.account_id.as_str();
        let now = now();
        let at = millis(&now)?;
        let orders = async {
            let work = self.fulfillment.channel_orders(caller, trace);
            let late = |_| Failed("the orders of other channels took too long".into());
            timeout(PATIENCE, work).await.map_err(late)?
        };
        let imports =
            async { sources::imports(&unresolved_imports(&self.inventory, account).await?) };
        let payouts = async {
            // With too many to tell, none is told.
            let held = blocked_payouts(&self.settlement, account, at).await?;
            sources::payouts(&held.unwrap_or_default())
        };
        let channels = async { sources::channels(&attention_of(&self.channels, account).await?) };
        let repricing = async {
            let summary = repricing_attention(&self.pricing, account, &now).await?;
            sources::repricing(&summary, &now)
        };
        // In one task, whose memory is what the request may use.
        let (shipments, orders, imports, payouts, channels, repricing, offers, listings) = tokio::join!(
            self.fulfillment.shipments(account),
            orders,
            imports,
            payouts,
            channels,
            repricing,
            sources::offers(&self.marketplace, account),
            sources::listings(&self.marketplace, account),
        );
        let orders = match orders {
            Ok(None) => return Ok(Answer::relayed()),
            Ok(Some(work)) => Ok(sources::channel_orders(work, &now)),
            Err(failed) => Err(failed),
        };
        let told = queue::told(vec![
            loaded(&SHIP_BY, shipments),
            loaded(&CHANNEL_ORDERS, orders),
            loaded(&IMPORTS, imports),
            loaded(&PAYOUTS, payouts),
            loaded(&CHANNELS, channels),
            loaded(&REPRICING, repricing),
            loaded(&OFFERS, offers),
            loaded(&LISTINGS, listings),
        ])?;
        Ok(Answer::ok(told))
    }
}

/// Why a source has nothing to give is for the log alone.
fn loaded(source: &'static Source, items: Result<Vec<Value>, Failed>) -> Loaded {
    let items = match items {
        Ok(items) if items.iter().all(is_item) => return (source, Ok(items)),
        Ok(_) => Err((MISSHAPEN, Failed(MISSHAPEN.into()))),
        Err(failed) => Err((MISSING, failed)),
    };
    let items = items.map_err(|(reason, failed)| {
        tracing::warn!(
            r#type = "seller-desk.source-unavailable",
            source = source.id,
            reason = %failed,
            "A source of the seller's attention queue could not be read."
        );
        reason
    });
    (source, items)
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, _rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move { self.queue(call).await })
    }
}
