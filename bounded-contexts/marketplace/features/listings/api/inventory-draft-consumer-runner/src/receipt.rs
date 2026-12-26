//! `inventoryDraftListingReceiptSchema`: what Marketplace keeps of a message it
//! accepted, and answers the same message with.
use crate::message::{Authority, Message, VERSION, instant, text};
use chase_sets_projection_runner::{js, time};
use serde_json::{Value, json};

/// How the draft came to be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    /// The message made it.
    Message,
    /// It was there before messages were.
    LegacyDraft,
}

impl Source {
    fn name(self) -> &'static str {
        match self {
            Self::Message => "message",
            Self::LegacyDraft => "legacy-draft",
        }
    }
}

/// The receipt of `message`. `None` for a fingerprint the contract refuses.
pub fn build(message: &Message, fingerprint: &str, at: &str, source: Source) -> Option<Value> {
    let Authority {
        tenant_id,
        account_id,
        performed_by_user_id,
    } = &message.authority;
    Some(json!({
        "schemaVersion": "inventory-draft-listing-receipt/v1",
        "messageVersion": VERSION,
        "messageId": message.id(),
        "tenantId": tenant_id,
        "accountId": account_id,
        "performedByUserId": performed_by_user_id,
        "importBatchId": message.snapshot.import_batch_id,
        "importRowId": message.id(),
        "intentHash": message.intent,
        "listingId": message.listing,
        "listingVersion": 1,
        "feeQuoteFingerprint": text(&fingerprint.into())?,
        "acceptedAt": at,
        "source": source.name(),
    }))
}

/// A `marketplace_inventory_draft_receipts` row.
#[derive(Clone, Debug)]
pub struct Stored {
    pub authority: Authority,
    pub listing: String,
    pub intent: String,
    pub receipt: Value,
    /// `accepted_at` in milliseconds. `None` for an infinite one.
    pub accepted: Option<i64>,
}

/// The receipt already stored for `message`, which must be the one it would
/// have been given.
pub fn replay(message: &Message, stored: &Stored) -> Option<Value> {
    let mut receipt = stored.receipt.clone();
    let source = match receipt.get("source")?.as_str()? {
        "message" => Source::Message,
        "legacy-draft" => Source::LegacyDraft,
        _ => return None,
    };
    let fingerprint = text(receipt.get("feeQuoteFingerprint")?)?;
    let at = instant(receipt.get("acceptedAt")?)?;
    let given = build(message, fingerprint.as_str()?, at.as_str()?, source)?;
    let row = stored.authority == message.authority
        && stored.listing == message.listing
        && stored.intent == message.intent
        && stored.accepted.and_then(time::iso).as_deref() == at.as_str();
    receipt["feeQuoteFingerprint"] = fingerprint;
    receipt["acceptedAt"] = at;
    (row && js::identity(&receipt) == js::identity(&given)).then_some(given)
}
