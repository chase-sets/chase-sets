//! One Channel Listing Link: `link.ts` over the events `codecs.ts` admits, and
//! what a composition adds to its stream.
use crate::Stop;
use crate::compose::{Composed, LISTING_REASONS, REASONS};
use crate::shape::{
    Fields, TEXT, bounded, canonical, check, closed, count, digest, member, optional, record,
    string, text,
};
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};

const STREAM: &str = "channels.channel-listing-";
const ENDED: &str = "channels.channel-listing.existing-ended";
const MANAGED: &str = "channels.channel-listing.existing-managed";
pub const DESIRED: &str = "channels.channel-listing.desired-state-changed";
pub const BLOCKED: &str = "channels.channel-listing.publication-blocked";
const RECORDED: &str = "channels.channel-listing.publication-recorded";
pub const DELIST: &str = "delist";
const INTENTS: [&str; 3] = ["publish", "update", DELIST];

/// `linkStreamId`.
pub fn stream(channel_listing: &str) -> String {
    format!("{STREAM}{channel_listing}")
}

/// A price in minor units.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Price {
    pub amount: i64,
    pub currency: String,
}

impl Price {
    fn read(value: Option<&Value>) -> Result<Self, Stop> {
        let price = record(value)?;
        closed(price, &["amountMinor", "currency"])?;
        Ok(Self {
            amount: count(price, "amountMinor")?,
            currency: text(price, "currency", TEXT)?.into(),
        })
    }

    pub fn json(&self) -> Value {
        json!({ "amountMinor": self.amount, "currency": self.currency })
    }
}

/// One `desired-state-changed` event.
#[derive(Debug, Clone, PartialEq)]
pub struct Desired {
    pub connection: String,
    pub channel_listing: String,
    pub listing: String,
    pub revision: i64,
    pub sequence: i64,
    pub hash: String,
    pub intent: &'static str,
    /// The draft, or the delist directive.
    pub content: Value,
    price: Price,
    quantity: i64,
}

impl Desired {
    /// The event as the codec decodes it.
    pub fn read(payload: &Value) -> Result<Self, Stop> {
        let data = record(Some(payload))?;
        let intent = member(data, "intent", &INTENTS)?;
        let name = if intent == DELIST { DELIST } else { "draft" };
        let keys = [
            "intent",
            "connectionId",
            "channelListingId",
            "listingId",
            "listingRevision",
            "desiredStateSequence",
            "desiredStateHash",
            name,
        ];
        closed(data, &keys)?;
        let content = record(data.get(name))?;
        let (price, quantity) = if intent == DELIST {
            directive(content)?
        } else {
            draft(content)?
        };
        Ok(Self {
            connection: text(data, "connectionId", TEXT)?.into(),
            channel_listing: text(data, "channelListingId", TEXT)?.into(),
            listing: text(data, "listingId", TEXT)?.into(),
            revision: count(data, "listingRevision")?,
            sequence: count(data, "desiredStateSequence")?,
            hash: digest(data, "desiredStateHash")?.into(),
            intent,
            content: data[name].clone(),
            price,
            quantity,
        })
    }
}

/// The draft's price and quantity.
fn draft(data: &Fields) -> Result<(Price, i64), Stop> {
    let keys = [
        "channelListingId",
        "listingRevision",
        "title",
        "description",
        "categoryKey",
        "conditionKey",
        "price",
        "quantity",
        "attributes",
    ];
    closed(data, &keys)?;
    text(data, "channelListingId", TEXT)?;
    count(data, "listingRevision")?;
    for key in ["title", "description", "categoryKey", "conditionKey"] {
        string(data, key)?;
    }
    let attributes = data["attributes"].as_array().ok_or(Stop::Poison)?;
    for attribute in attributes {
        let attribute = record(Some(attribute))?;
        closed(attribute, &["key", "value"])?;
        text(attribute, "key", TEXT)?;
        string(attribute, "value")?;
    }
    Ok((Price::read(data.get("price"))?, count(data, "quantity")?))
}

/// `assertChannelListingDelistDirective`: the last published price and quantity.
fn directive(data: &Fields) -> Result<(Price, i64), Stop> {
    let keys = [
        "channelListingId",
        "listingRevision",
        "lastPublishedPrice",
        "lastPublishedQuantity",
        "delistReasons",
    ];
    closed(data, &keys)?;
    text(data, "channelListingId", TEXT)?;
    count(data, "listingRevision")?;
    reasons(data, "delistReasons")?;
    let price = Price::read(data.get("lastPublishedPrice"))?;
    Ok((price, count(data, "lastPublishedQuantity")?))
}

fn reasons(data: &Fields, key: &str) -> Result<Vec<&'static str>, Stop> {
    let known = |reason: &Value| {
        let found = REASONS.iter().find(|known| reason == **known);
        found.copied().ok_or(Stop::Poison)
    };
    let listed = data.get(key).and_then(Value::as_array);
    listed.ok_or(Stop::Poison)?.iter().map(known).collect()
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum State {
    #[default]
    Blocked,
    Pending,
    Published,
    Delisted,
    Failed,
}

/// What the last applied publication pushed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Pushed {
    pub price: Option<Price>,
    pub quantity: Option<i64>,
}

/// `ChannelListingAggregateState`, without what only an outcome's report reads.
#[derive(Debug, Default, PartialEq)]
pub struct Link {
    /// Its connection, Channel Listing and listing, None until it exists.
    pub ids: Option<[String; 3]>,
    pub external_listing: Option<String>,
    external_offer: Option<String>,
    provider_revision: Option<String>,
    last_sequence: Option<i64>,
    last: Option<(String, &'static str)>,
    pub pushed: Pushed,
    pub state: State,
    reasons: Vec<&'static str>,
    desired: Vec<Desired>,
    /// The stream's version.
    pub version: i64,
}

impl Link {
    /// The link's stream, or the refusal of an event the codec does not admit.
    pub fn load(history: &[Fact]) -> Result<Self, Stop> {
        let mut link = Self::default();
        for event in history {
            link.evolve(event)?;
            link.version += 1;
        }
        Ok(link)
    }

    fn evolve(&mut self, event: &Fact) -> Result<(), Stop> {
        let data = record(Some(&event.payload))?;
        match event.kind.as_str() {
            ENDED | MANAGED => self.existing(data, event.kind == MANAGED),
            DESIRED => {
                let desired = Desired::read(&event.payload)?;
                self.ids = Some([
                    desired.connection.clone(),
                    desired.channel_listing.clone(),
                    desired.listing.clone(),
                ]);
                self.last_sequence = Some(desired.sequence);
                self.last = Some((desired.hash.clone(), desired.intent));
                self.block(State::Pending, Vec::new());
                self.desired.push(desired);
                Ok(())
            }
            BLOCKED => {
                let keys = [
                    "connectionId",
                    "channelListingId",
                    "listingId",
                    "listingRevision",
                    "reasons",
                ];
                closed(data, &keys)?;
                let ids = identity(data, TEXT)?;
                count(data, "listingRevision")?;
                self.block(State::Blocked, reasons(data, "reasons")?);
                self.ids = Some(ids);
                Ok(())
            }
            RECORDED => self.recorded(data),
            _ => Err(Stop::Poison),
        }
    }

    fn block(&mut self, state: State, reasons: Vec<&'static str>) {
        self.state = state;
        self.reasons = reasons;
    }

    /// A listing the seller already had on the channel, linked or ended.
    fn existing(&mut self, data: &Fields, managed: bool) -> Result<(), Stop> {
        let ids = identity(data, 128)?;
        text(data, "inventoryItemId", 128)?;
        let keys = [
            "connectionId",
            "channelListingId",
            "listingId",
            "inventoryItemId",
            "externalListingId",
            "externalOfferId",
        ];
        // TCGplayer has no separate offers, so its rows name none.
        let offer = if data.get("externalOfferId") == Some(&Value::Null) {
            closed(data, &keys)?;
            text(data, "externalListingId", 512)?;
            None
        } else {
            closed(data, &[&keys[..], &["bindingId", "variation"]].concat())?;
            for key in ["bindingId", "externalListingId"] {
                text(data, key, 128)?;
            }
            digest(data, "variation")?;
            Some(text(data, "externalOfferId", 128)?.to_owned())
        };
        if managed {
            self.ids = Some(ids);
            self.external_listing = Some(string(data, "externalListingId")?.into());
            self.external_offer = offer;
        } else {
            self.external_listing = None;
            self.external_offer = None;
            self.provider_revision = None;
            self.last = None;
            self.pushed = Pushed::default();
        }
        self.block(State::Blocked, vec!["provider-scope-not-current"]);
        Ok(())
    }

    /// The outcome of an operation.
    fn recorded(&mut self, data: &Fields) -> Result<(), Stop> {
        let keys = [
            "connectionId",
            "channelListingId",
            "operationId",
            "reportedDesiredStateSequence",
            "reportedListingRevision",
            "reportedDesiredStateHash",
            "outcome",
            "adoption",
        ];
        closed(data, &keys)?;
        for key in ["connectionId", "channelListingId", "operationId"] {
            text(data, key, TEXT)?;
        }
        let sequence = count(data, "reportedDesiredStateSequence")?;
        count(data, "reportedListingRevision")?;
        digest(data, "reportedDesiredStateHash")?;
        let outcome = record(data.get("outcome"))?;
        let external = published(outcome)?;
        let adoptions = ["none", "identity-adopted", "identity-and-state-applied"];
        let adopted = member(data, "adoption", &adoptions)? == "identity-adopted";
        let Some([listing, offer, revision]) = external else {
            self.block(State::Failed, Vec::new());
            return Ok(());
        };
        if adopted {
            // An identity the link already has stays.
            self.external_listing = self.external_listing.take().or(listing);
            self.external_offer = self.external_offer.take().or(offer);
            self.provider_revision = self.provider_revision.take().or(revision);
            return Ok(());
        }
        let desired = self.at(sequence).ok_or(Stop::Poison)?;
        let state = if desired.intent == DELIST {
            self.pushed.quantity = Some(0);
            State::Delisted
        } else {
            self.pushed = Pushed {
                price: Some(desired.price.clone()),
                quantity: Some(desired.quantity),
            };
            State::Published
        };
        self.external_listing = listing;
        self.external_offer = offer.or(self.external_offer.take());
        self.provider_revision = revision.or(self.provider_revision.take());
        self.block(state, Vec::new());
        Ok(())
    }

    /// The first desired state with this sequence.
    fn at(&self, sequence: i64) -> Option<&Desired> {
        self.desired.iter().find(|d| d.sequence == sequence)
    }

    /// `validateLink`: what a composition asks of a link that exists.
    pub fn bounds(&self, connection: &str) -> Result<(), Stop> {
        let Some(ids) = &self.ids else {
            return Ok(());
        };
        for id in ids {
            bounded(id, 128)?;
        }
        check(ids[0] == connection)?;
        let external = [
            &self.external_listing,
            &self.external_offer,
            &self.provider_revision,
        ];
        for id in external.into_iter().flatten() {
            bounded(id, 512)?;
        }
        if let Some(price) = &self.pushed.price {
            bounded(&price.currency, 3)?;
        }
        Ok(())
    }

    /// `decideChannelListingComposition`: the event that records what was
    /// composed, None when the link says it already. `ids` are the
    /// connection's, the Channel Listing's and the listing's.
    pub fn decide(
        &self,
        [connection, channel_listing, listing]: [&str; 3],
        revision: i64,
        composed: Composed,
    ) -> Option<(&'static str, Value)> {
        let exists = self.ids.is_some();
        let mut data = json!({
            "connectionId": connection,
            "channelListingId": channel_listing,
            "listingId": listing,
            "listingRevision": revision,
        });
        let (intent, content, hash) = match composed {
            Composed::Blocked(reasons) => {
                let listing_only = !reasons.is_empty()
                    && reasons
                        .iter()
                        .all(|reason| LISTING_REASONS.contains(reason));
                let said = match self.state {
                    State::Delisted => listing_only,
                    State::Blocked => self.reasons == reasons,
                    _ => false,
                };
                if exists && said {
                    return None;
                }
                data["reasons"] = json!(reasons);
                return Some((BLOCKED, data));
            }
            Composed::Desired {
                intent,
                content,
                hash,
            } => (intent, content, hash),
        };
        let same = self
            .last
            .as_ref()
            .is_some_and(|l| *l == (hash.clone(), intent));
        if exists && same && matches!(self.state, State::Pending | State::Failed) {
            return None;
        }
        if exists && self.state == State::Published && intent != DELIST {
            let current = self.last_sequence.and_then(|sequence| self.at(sequence));
            let current = current.filter(|desired| desired.intent != DELIST);
            if current.is_some_and(|d| canonical(&d.content) == canonical(&content)) {
                return None;
            }
        }
        data["desiredStateSequence"] = (self.version + 1).into();
        data["desiredStateHash"] = hash.into();
        data["intent"] = intent.into();
        data[if intent == DELIST { DELIST } else { "draft" }] = content;
        Some((DESIRED, data))
    }
}

fn identity(data: &Fields, max: usize) -> Result<[String; 3], Stop> {
    Ok([
        text(data, "connectionId", max)?.into(),
        text(data, "channelListingId", max)?.into(),
        text(data, "listingId", max)?.into(),
    ])
}

/// `assertChannelPublicationOutcomePayload`: the external listing, offer and
/// revision of a success, None of a refused or unknown outcome.
fn published(outcome: &Fields) -> Result<Option<[Option<String>; 3]>, Stop> {
    match string(outcome, "kind")? {
        "succeeded" => {
            let keys = [
                "kind",
                "externalListingId",
                "externalOfferId",
                "providerRevision",
            ];
            check(outcome.keys().all(|key| keys.contains(&key.as_str())))?;
            let listing = text(outcome, "externalListingId", TEXT)?;
            let offer = optional(outcome, "externalOfferId")?;
            let revision = optional(outcome, "providerRevision")?;
            let own = |text: &str| text.to_owned();
            Ok(Some([
                Some(own(listing)),
                offer.map(own),
                revision.map(own),
            ]))
        }
        "rejected" => {
            closed(outcome, &["kind", "code"])?;
            let codes = [
                "validation",
                "authorization",
                "rate-limited",
                "provider-unavailable",
                "conflict",
                "not-found",
            ];
            member(outcome, "code", &codes)?;
            Ok(None)
        }
        "outcome-unknown" => {
            closed(outcome, &["kind"])?;
            Ok(None)
        }
        _ => Err(Stop::Poison),
    }
}
