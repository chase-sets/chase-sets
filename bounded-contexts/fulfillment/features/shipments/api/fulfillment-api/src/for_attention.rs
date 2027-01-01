//! What the seller's attention queue shows of Fulfillment: the shipments that are to leave, and what the
//! orders of other channels still need.

use crate::{
    NAME,
    channel_labels::Labels,
    command_center,
    pick_queue::{self, Asks, Queue},
    pick_sources::Sources,
    postage, routes,
    setup::acting_for,
};
use chase_sets_api_mounts::{Caller, Commits, Failed, Hosted, Setting, rows::unread};
use chase_sets_event_store::{Pool, Trace};
use serde_json::Value;

/// The databases [`Work`] reads besides Fulfillment's own.
pub const READS: &[&str] = &routes::QUEUE_READS;
/// What says which account labels are bought with. A test label holds no order back from a real one.
pub const SETTINGS: [Setting; 3] = routes::EASYPOST;

pub struct Work {
    db: Pool,
    settlement: Pool,
    sources: Sources,
    /// The mode of the carrier's account, where this host has one.
    mode: Option<&'static str>,
}

/// `ChannelShippingWork`: orders to buy a label for, orders to put right first, and packages with a label
/// that are not marked shipped.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ChannelOrders {
    pub ready: i64,
    pub blocked: i64,
    pub to_ship: i64,
}

impl Work {
    /// # Panics
    /// When the host has no database of Fulfillment or of one of [`READS`], as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        let account = routes::account(|setting| hosted.setting(setting.name));
        Self {
            db: hosted.database(NAME),
            settlement: hosted.database(routes::SETTLEMENT),
            sources: routes::sources(hosted),
            mode: account.map(|account| account.mode().as_str()),
        }
    }

    /// The finished items of the source `fulfillment-ship-by`, the most urgent first.
    pub async fn shipments(&self, seller: &str) -> Result<Vec<Value>, Failed> {
        command_center::attention(&self.db, seller).await
    }

    /// `work` of `postage.ts`. None when only the TypeScript can tell: without the carrier's account, or
    /// when an order has to be prepared first.
    pub async fn channel_orders(
        &self,
        caller: &Caller,
        trace: Option<Trace>,
    ) -> Result<Option<ChannelOrders>, Failed> {
        let Some(mode) = self.mode else {
            return Ok(None);
        };
        let seller = caller.account_id.as_str();
        // No tenant and no session: they choose the lists under way and sign the next page, and neither is told.
        let asks = Asks {
            seller,
            tenant: "",
            session: "",
        };
        let context = acting_for(caller, trace);
        let labels = Labels {
            db: &self.db,
            settlement: &self.settlement,
            waits: None,
            context: &context,
            commits: &Commits::default(),
            mode,
        };
        let queue = pick_queue::read(&self.db, &self.sources, &asks, None, Some(&labels)).await?;
        let told = match queue {
            Queue::Ready(told) => told,
            Queue::Unprepared => return Ok(None),
            Queue::Stale => return Err(unread()),
        };
        let count = |name: &str| told[name].as_i64().ok_or_else(unread);
        Ok(Some(ChannelOrders {
            ready: count("readyCount")?,
            blocked: count("blockedCount")?,
            to_ship: postage::unshipped(&self.db, seller).await?,
        }))
    }
}
