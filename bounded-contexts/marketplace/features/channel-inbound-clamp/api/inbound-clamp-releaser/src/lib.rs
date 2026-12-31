//! Marketplace's channel inbound clamp. `recover` puts back on sale the listings
//! that an ended channel sync run still holds paused, and `engage` pauses those
//! of a run that begins. Channels' live export job calls `postgres::recover`, and
//! its API the parts of both, one transaction each. The library has no lease,
//! checkpoint or schedule of its own.
use chase_sets_marketplace_inventory_supply_runner::{
    Stop,
    listing::{Listing, PAUSED, PUBLISHED, REFRESHED},
    truthy,
};
use chase_sets_projection_runner::{Fact, Stamped, js};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

const CREATED: &str = "marketplace.listing.created";
/// The reason of every pause the clamp makes, and of no other.
const DARK: &str = "channel-inbound-dark";
/// `MARKETPLACE_CHANNEL_INBOUND_CLAMP_MAX_LISTINGS`.
const LISTINGS_MAX: usize = 1_000_000;
/// `isBoundedId`'s limit, in UTF-16 units.
const ID_MAX: usize = 512;

/// The ended sync run whose listings go back on sale.
#[derive(Clone, Copy, Debug)]
pub struct Run<'a> {
    pub account: &'a str,
    pub connection: &'a str,
    pub id: &'a str,
}

/// What a run does to a listing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Act {
    Pause,
    Release,
}

/// One act on a listing at one version. It is done once however often it is
/// asked for, because its events carry the ids and the metadata made here.
#[derive(Debug)]
struct Attempt {
    account: String,
    /// What the ids of its events start with, before `:<index>`.
    prefix: String,
    /// `listingAttemptMetadata`.
    metadata: Value,
    /// The fact that ends it.
    ends: &'static str,
}

/// What a listing's stream says of an attempt.
#[derive(Debug, PartialEq, Eq)]
enum Receipt {
    Missing,
    Kept,
    /// Its ids are there for another command, or without the fact that ends it.
    Refused,
}

/// `readInboundDarkPause`: what the whole stream of a listing says of its pause for a
/// channel whose orders cannot be seen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Pause {
    /// From which version it stands unbroken, if it does. Orders, refreshed requirements and
    /// any change to a sold-out listing move the version without ending it.
    since: Option<i64>,
    version: i64,
    sold_out: bool,
}

impl Pause {
    /// `standsFrom`: whether the pause made at `version` still stands.
    fn stands_from(&self, version: i64) -> bool {
        let stands = |since| (since..=self.version).contains(&version);
        self.since.is_some_and(stands)
    }
}

/// `isListingInboundDark`: off sale for the channel, or sold out and kept off sale for it
/// once it has units again.
fn is_dark(listing: &Listing) -> bool {
    match listing.sold_out() {
        true => listing.waits_for(DARK),
        false => listing.paused_for(DARK),
    }
}

impl Run<'_> {
    /// `validateInput`, with the listings the run was over.
    pub fn takes(&self, listings: &[String]) -> bool {
        let bounded = |id: &str| (1..=ID_MAX).contains(&js::length(id));
        let mut seen = HashSet::with_capacity(listings.len());
        (1..=LISTINGS_MAX).contains(&listings.len())
            && [self.account, self.connection, self.id]
                .into_iter()
                .all(bounded)
            && listings.iter().all(|id| bounded(id) && seen.insert(id))
    }

    /// `listingAttempt` for the key `channelInboundClampAttemptKey` gives the act.
    fn attempt(&self, act: Act, listing: &str, version: i64) -> Attempt {
        let (name, mutation, ends) = match act {
            Act::Pause => ("pause", "listing.pause", PAUSED),
            Act::Release => ("release", "listing.publish", PUBLISHED),
        };
        let clamp = "channel-inbound-clamp";
        let (account, connection, run) = (self.account, self.connection, self.id);
        let key = sha256(&json!([
            clamp, name, account, connection, run, listing, version
        ]));
        let key = format!("channel_clamp_{name}_{}", &key[..48]);
        // `canonicalMarketplaceRequest` puts members in key order, as these are.
        let target = json!({ "id": listing, "kind": "listing" });
        let request = match act {
            Act::Pause => json!({ "listingId": listing, "reason": DARK }),
            Act::Release => json!({ "listingId": listing }),
        };
        let fingerprint = sha256(&json!([account, mutation, target, key]));
        Attempt {
            account: account.to_owned(),
            prefix: format!("mla_{fingerprint}"),
            metadata: json!({
                "marketplaceAttempt": {
                    "schemaVersion": 1,
                    "mutationKind": mutation,
                    "attemptKeyFingerprint": fingerprint,
                    "requestHash": sha256(&request),
                },
            }),
            ends,
        }
    }

    /// `heldByClamp`: whether the pause made at `version` still stands.
    fn holds(&self, history: &[Fact], listing: &str, version: i64) -> Result<bool, Stop> {
        let pause = self.pause(history, listing)?;
        Ok(pause.is_some_and(|pause| pause.stands_from(version)))
    }

    /// None unless the stream is the listing's and the listing the account's.
    fn pause(&self, history: &[Fact], listing: &str) -> Result<Option<Pause>, Stop> {
        let [created, ..] = history else {
            return Ok(None);
        };
        if created.kind != CREATED || created.payload["listingId"] != listing {
            return Ok(None);
        }
        let (mut since, mut was_sold_out) = (None, false);
        let own = self.followed(history, listing, |event, listing| {
            // What orders did, what a sold-out listing met, and the requirements that a refused
            // publication left carry the pause on.
            let carries =
                was_sold_out || event.kind == REFRESHED || truthy(&event.payload["quantityUse"]);
            was_sold_out = listing.sold_out();
            if !is_dark(listing) {
                since = None;
            } else if since.is_none() || !carries {
                since = Some(event.version);
            }
        });
        match own {
            Ok(own) => Ok(own.map(|own| Pause {
                since,
                version: last(history),
                sold_out: own.sold_out(),
            })),
            // A stream the incumbent cannot fold does not say so either.
            Err(Stop::Poison) => Ok(None),
            Err(stop) => Err(stop),
        }
    }

    /// `loadOwnedListingState`: none for a listing that is not there or is another
    /// account's.
    fn listing(&self, history: &[Fact], listing: &str) -> Result<Option<Listing>, Stop> {
        self.followed(history, listing, |_, _| ())
    }

    fn followed(
        &self,
        history: &[Fact],
        listing: &str,
        each: impl FnMut(&Fact, &Listing),
    ) -> Result<Option<Listing>, Stop> {
        let item = history
            .first()
            .map(|created| &created.payload["inventoryItemId"]);
        let item = item.and_then(Value::as_str).unwrap_or_default();
        let listing = Listing::fold_each(history, listing, item, each)?;
        Ok(listing.filter(|listing| listing.account == self.account))
    }
}

impl Attempt {
    /// `readListingAttemptReceipt`, for the events of the listing's stream whose
    /// ids are the attempt's.
    fn receipt(&self, stamped: &[Stamped]) -> Receipt {
        let expected = &self.metadata["marketplaceAttempt"];
        let matches = |event: &Stamped| {
            let attempt = &event.metadata["marketplaceAttempt"];
            event.account == self.account
                && ["mutationKind", "attemptKeyFingerprint", "requestHash"]
                    .iter()
                    .all(|member| attempt[member] == expected[member])
        };
        let ends = |event: &Stamped| event.kind == self.ends;
        match stamped {
            [] => Receipt::Missing,
            _ if stamped.iter().all(matches) && stamped.iter().any(ends) => Receipt::Kept,
            _ => Receipt::Refused,
        }
    }

    /// Whether the event at this version of a stream is the attempt's.
    fn made(&self, history: &[Fact], version: i64) -> bool {
        let event = history.iter().find(|event| event.version == version);
        event
            .and_then(|event| event.id.strip_prefix(self.prefix.as_str()))
            .is_some_and(|rest| rest.starts_with(':'))
    }
}

/// The hash of the evidence requirements a listing has on record.
fn required(history: &[Fact]) -> Option<&str> {
    let records = |event: &&Fact| [CREATED, REFRESHED].contains(&event.kind.as_str());
    let recorded = history.iter().rfind(records)?;
    recorded.payload["evidenceRequirements"]["requirementHash"].as_str()
}

/// The version a complete stream is at.
fn last(history: &[Fact]) -> i64 {
    history.last().map_or(0, |event| event.version)
}

fn sha256(value: &Value) -> String {
    Sha256::digest(js::stringify(value).as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
