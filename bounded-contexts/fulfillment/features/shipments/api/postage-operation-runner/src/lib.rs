//! Fulfillment's three postage reconciliations as leased scheduled jobs.
//!
//! `fulfillment.postage-label-void-reconciliation` follows the voids of channel order
//! labels that the carrier had not answered or decided, and gives a refunded label's
//! postage back to the wallet that paid for it. It buys no label and starts no void.
//!
//! `fulfillment.channel-label-purchase-reconciliation` finishes the purchases of channel
//! order labels and return labels: it charges what the carrier already sold, asks what
//! became of the others and closes those nobody pays for. It buys no label either.
//!
//! `fulfillment.postage-operation-reconciliation` finishes the purchases and voids of
//! shipments' own labels that their request left unfinished. It buys labels. See the
//! README for what differs from the incumbents.
use chase_sets_projection_runner::Fact;
use chase_sets_settlement_fulfillment_source_runner::{
    Stop,
    wallet::{Event, Wallet},
};
use serde_json::Value;

#[cfg(feature = "easypost")]
pub mod carrier;
pub mod operation;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod purchase;
pub mod shipment;
#[cfg(test)]
mod tests;

/// The provider's name on every operation (`providerName`).
pub const PROVIDER: &str = "easypost";

/// What a void asks the carrier to refund, and for whom (`ChannelLabelVoidRequest`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub batch: String,
    /// The operation that bought the label.
    pub purchase: String,
    /// The label's shipment at the provider.
    pub shipment: String,
    /// Every order in the package. The first names its purchase.
    pub records: Vec<String>,
    /// The same orders as their channel names them.
    pub orders: Vec<String>,
    /// Who asked for it, under whom the money is recorded.
    pub tenant: String,
    pub user: String,
    /// The seller gives the label up even if its postage is not refunded.
    pub without_refund: bool,
}

impl Request {
    /// None for a request the incumbent does not write.
    pub fn read(of: &Value) -> Option<Self> {
        let by = of.get("requestedBy")?;
        Some(Self {
            batch: text(of, "batch")?,
            purchase: text(of, "purchaseOperationId")?,
            shipment: text(of, "providerShipmentId")?,
            records: texts(of, "recordIds")?,
            orders: texts(of, "orderReferences")?,
            tenant: text(by, "tenantId")?,
            user: text(by, "userId")?,
            without_refund: of.get("withoutRefund") == Some(&Value::Bool(true)),
        })
    }

    /// `givesUpRefusedLabel`: whether a label the carrier refuses to take back is given up all the
    /// same. A test label cost nothing.
    pub fn gives_up(&self, is_real: bool) -> bool {
        !is_real || self.without_refund
    }

    /// What to record in the seller's wallet, whose whole stream `history` is, once
    /// the carrier refunded the label (`refund` of `createChannelLabelFunding`).
    /// Nothing for a label that was never charged, or whose charge was given back.
    pub fn give_back(&self, history: &[Fact], at: &str) -> Result<Vec<Event>, Stop> {
        self.credit(&Wallet::fold(history)?, at)
    }

    /// The same for a wallet that is read already.
    pub fn credit(&self, wallet: &Wallet, at: &str) -> Result<Vec<Event>, Stop> {
        let orders = self.orders.join(", ");
        wallet.give_back(
            &format!("led_channel_label_{}", self.purchase),
            &format!("led_channel_label_refund_{}", self.purchase),
            format!("Refunded shipping label for order {orders}"),
            Some(&at.into()),
        )
    }
}

fn text(of: &Value, field: &str) -> Option<String> {
    let text = of.get(field)?.as_str()?;
    (!text.is_empty()).then(|| text.to_owned())
}

fn texts(of: &Value, field: &str) -> Option<Vec<String>> {
    let texts: Option<Vec<_>> = of.get(field)?.as_array()?.iter().map(own).collect();
    texts.filter(|texts| !texts.is_empty())
}

fn own(text: &Value) -> Option<String> {
    text.as_str().map(str::to_owned)
}
