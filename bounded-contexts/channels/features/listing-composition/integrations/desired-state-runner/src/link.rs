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
pub const RECORDED: &str = "channels.channel-listing.publication-recorded";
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

    /// The currency of the price it names.
    pub fn currency(&self) -> &str {
        &self.price.currency
    }

    /// That price, in minor units.
    pub fn amount(&self) -> i64 {
        self.price.amount
    }

    /// How many the channel should offer.
    pub fn offered(&self) -> i64 {
        if self.intent == DELIST {
            0
        } else {
            self.quantity
        }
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

/// The last published price that a stored delist directive names, in minor units with its currency. None for what
/// is no such directive.
pub fn withdrawn(directed: &Value) -> Option<(i64, String)> {
    let (price, _) = directive(directed.as_object()?).ok()?;
    Some((price.amount, price.currency))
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

/// What an operation was sent for and what came of it, as its lane reports it.
#[derive(Debug, Clone, PartialEq)]
pub struct Report {
    pub operation: String,
    pub channel_listing: String,
    /// The desired state it was sent for.
    pub sequence: i64,
    pub revision: i64,
    pub hash: String,
    pub outcome: Value,
}

impl Report {
    /// The operation's binding.
    fn basis(&self) -> (&str, i64, i64, &str) {
        let Self {
            channel_listing,
            sequence,
            revision,
            hash,
            ..
        } = self;
        (channel_listing, *sequence, *revision, hash)
    }

    /// `reportKey`, which leaves the Channel Listing out. The incumbent compares
    /// the outcome as text, so one whose members are stored in another order is
    /// not the same there.
    fn same(&self, other: &Self) -> bool {
        let key = |report: &Self| (report.sequence, report.revision);
        key(self) == key(other)
            && self.operation == other.operation
            && self.hash == other.hash
            && self.outcome == other.outcome
    }
}

/// What a link does with a report.
#[derive(Debug, PartialEq)]
pub enum Verdict {
    /// It is not for what the link shows.
    Refused,
    /// The link has it already, or it changes nothing.
    Unchanged,
    /// The event that records it, and whether the listing is composed again.
    Records { event: Value, recompose: bool },
}

/// `ChannelListingAggregateState`, without its failure and drift.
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
    /// The outcomes recorded, oldest first.
    reports: Vec<Report>,
    /// The version at which it last stopped managing a listing the seller had.
    ended: i64,
    /// The stream's version.
    pub version: i64,
}

impl Link {
    /// The link's stream, or the refusal of an event the codec does not admit.
    pub fn load(history: &[Fact]) -> Result<Self, Stop> {
        let mut link = Self::default();
        for event in history {
            link.evolve(&event.kind, &event.payload)?;
        }
        Ok(link)
    }

    /// The link after one more event.
    pub fn evolve(&mut self, kind: &str, payload: &Value) -> Result<(), Stop> {
        self.version += 1;
        let data = record(Some(payload))?;
        match kind {
            ENDED | MANAGED => self.existing(data, kind == MANAGED),
            DESIRED => {
                let desired = Desired::read(payload)?;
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
            self.ended = self.version;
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
        text(data, "connectionId", TEXT)?;
        let report = Report {
            operation: text(data, "operationId", TEXT)?.into(),
            channel_listing: text(data, "channelListingId", TEXT)?.into(),
            sequence: count(data, "reportedDesiredStateSequence")?,
            revision: count(data, "reportedListingRevision")?,
            hash: digest(data, "reportedDesiredStateHash")?.into(),
            outcome: data["outcome"].clone(),
        };
        let sequence = report.sequence;
        let external = published(record(Some(&report.outcome))?)?;
        let adoptions = ["none", "identity-adopted", "identity-and-state-applied"];
        let adopted = member(data, "adoption", &adoptions)? == "identity-adopted";
        self.reports.push(report);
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

    /// The newest desired state, whether or not the link still manages the listing
    /// it was for.
    pub fn last_desired(&self) -> Option<&Desired> {
        self.last_sequence.and_then(|sequence| self.at(sequence))
    }

    /// Whether anything was asked of the channel since the link last stopped
    /// managing a listing the seller had.
    pub fn asked(&self) -> bool {
        self.last.is_some()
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

    /// `linkExistingChannelListing`: has the link manage the listing the seller
    /// already had on a channel without separate offers, or none, and returns
    /// the events that say so. `ids` are as `decide` has them and `item` is the
    /// Inventory Item.
    pub fn manage(
        &mut self,
        [connection, channel_listing, listing]: [&str; 3],
        item: &str,
        wanted: Option<&str>,
    ) -> Result<Vec<(&'static str, Value)>, Stop> {
        if self.external_listing.as_deref() == wanted {
            return Ok(Vec::new());
        }
        let row = |external: &str| {
            json!({
                "connectionId": connection,
                "channelListingId": channel_listing,
                "listingId": listing,
                "inventoryItemId": item,
                "externalListingId": external,
                "externalOfferId": null,
            })
        };
        let ended = self.external_listing.as_deref().map(|e| (ENDED, row(e)));
        let managed = wanted.map(|external| (MANAGED, row(external)));
        let events: Vec<_> = ended.into_iter().chain(managed).collect();
        for (kind, payload) in &events {
            self.evolve(kind, payload)?;
        }
        Ok(events)
    }

    /// `decideChannelListingPublicationOutcome`: what the link makes of a report
    /// about its connection's operation.
    pub fn outcome(&self, connection: &str, report: &Report) -> Result<Verdict, Stop> {
        let external = published(record(Some(&report.outcome))?)?;
        let Some([linked, channel_listing, _]) = &self.ids else {
            return Ok(Verdict::Refused);
        };
        let asked = |desired: &Desired| {
            let basis = (desired.sequence, desired.revision, desired.hash.as_str());
            basis == (report.sequence, report.revision, report.hash.as_str())
        };
        // An operation is for one desired state, whatever it reports.
        let mut latest = self.reports.iter().rev();
        let bound = latest.find(|earlier| earlier.operation == report.operation);
        if linked != connection
            || *channel_listing != report.channel_listing
            || !self.desired.iter().any(asked)
            || bound.is_some_and(|bound| bound.basis() != report.basis())
        {
            return Ok(Verdict::Refused);
        }
        // Sent for a listing the link no longer manages, it must not bring that
        // listing back.
        if self.reports.iter().any(|said| said.same(report)) || report.sequence <= self.ended {
            return Ok(Verdict::Unchanged);
        }
        let other = |own: &Option<String>, named: &Option<String>| {
            own.is_some() && named.is_some() && own != named
        };
        if let Some([listing, offer, _]) = &external
            && (other(&self.external_listing, listing) || other(&self.external_offer, offer))
        {
            return Ok(Verdict::Refused);
        }
        let current = self.last_sequence == Some(report.sequence);
        let adoption = match (external.is_some(), current) {
            (true, true) => "identity-and-state-applied",
            (true, false) => "identity-adopted",
            (false, true) => "none",
            (false, false) => return Ok(Verdict::Unchanged),
        };
        let event = json!({
            "connectionId": connection,
            "channelListingId": report.channel_listing,
            "operationId": report.operation,
            "reportedDesiredStateSequence": report.sequence,
            "reportedListingRevision": report.revision,
            "reportedDesiredStateHash": report.hash,
            "outcome": report.outcome,
            "adoption": adoption,
        });
        Ok(Verdict::Records {
            event,
            recompose: external.is_some(),
        })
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
            let current = self.last_desired().filter(|d| d.intent != DELIST);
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
