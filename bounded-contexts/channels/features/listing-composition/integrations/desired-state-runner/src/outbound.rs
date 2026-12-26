//! The outbound operation a changed desired state gives its listing's lane: the
//! refusals of `assertEnqueueOutboundOperation` and what the store derives.
use crate::Stop;
use crate::link::{DELIST, Desired};
use crate::shape::{Fields, bounded, canonical, check, count, record, sha256, string, text};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};
use std::collections::HashSet;

#[derive(Debug, PartialEq)]
pub struct Operation {
    /// `deriveOperationId`.
    pub id: String,
    pub desired: Desired,
    pub payload: Value,
    /// `payloadDigest`.
    pub digest: String,
}

/// The operation `row` asks for.
pub fn operation(row: &Fact) -> Result<Operation, Stop> {
    let desired = Desired::read(&row.payload)?;
    let identity = [
        &desired.connection,
        &desired.channel_listing,
        &desired.listing,
        &row.id,
        &row.stream,
    ];
    for id in identity {
        check((1..=512).contains(&js::length(id)))?;
    }
    check(desired.revision >= 1 && desired.sequence >= 1)?;
    check(desired.sequence == row.version)?;
    let content = &desired.content;
    let payload = if desired.intent == DELIST {
        json!({ "kind": DELIST, "delist": content })
    } else {
        draft(record(Some(content))?, &desired)?;
        json!({ "kind": "draft", "draft": content })
    };
    Ok(Operation {
        id: named(&[&desired.connection, &desired.channel_listing, &row.id]),
        digest: sha256(&canonical(&payload)),
        payload,
        desired,
    })
}

/// The id `enqueueReconciliationRepair` gives the operation that sends `desired`
/// once more, for the reason `repair` names.
pub fn repair_id(desired: &Desired, repair: &str) -> String {
    named(&[
        "reconciliation-repair",
        &desired.connection,
        &desired.channel_listing,
        repair,
    ])
}

/// `deriveOutboundRepushOperationId`: the id `enqueueRepush` gives the operation
/// that sends `desired` once more, as the seller chose with `choice`.
pub fn repush_id(desired: &Desired, choice: &str) -> String {
    named(&[
        "repush",
        &desired.connection,
        &desired.channel_listing,
        choice,
    ])
}

fn named(parts: &[&str]) -> String {
    format!("cop_{}", &sha256(&parts.join("\0"))[..40])
}

/// `assertChannelPublicationDraft` of a draft the codec admitted, and its
/// identity.
fn draft(data: &Fields, desired: &Desired) -> Result<(), Stop> {
    let within = |data: &Fields, key: &str, min: usize, max: usize| {
        check((min..=max).contains(&string(data, key)?.chars().count()))
    };
    let listing = text(data, "channelListingId", 128)?;
    check(listing == desired.channel_listing)?;
    check(count(data, "listingRevision")? == desired.revision)?;
    within(data, "title", 1, 4_096)?;
    within(data, "description", 0, 100_000)?;
    within(data, "categoryKey", 1, 256)?;
    within(data, "conditionKey", 1, 256)?;
    let currency = string(record(data.get("price"))?, "currency")?;
    check(currency.len() == 3 && currency.bytes().all(|b| b.is_ascii_uppercase()))?;
    check(count(data, "quantity")? <= 1_000_000)?;
    let attributes = data["attributes"].as_array().ok_or(Stop::Poison)?;
    check(attributes.len() <= 200)?;
    let mut keys = HashSet::new();
    for attribute in attributes {
        let attribute = record(Some(attribute))?;
        within(attribute, "value", 0, 4_096)?;
        check(keys.insert(bounded(string(attribute, "key")?, 256)?))?;
    }
    Ok(())
}
