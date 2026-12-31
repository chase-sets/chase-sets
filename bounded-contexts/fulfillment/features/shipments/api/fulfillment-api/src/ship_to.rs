//! Where the order of a channel ships before its label is bought: `ship-to` and `ship-to/correct` of
//! `postage.ts`, with `domain/ship-to.ts` and `ship-to-corrections.ts`. A name or an address is in the answer
//! and the seller's own row only, never in an event, an error or a log.

use crate::{
    Row,
    channel_labels::{Labels, target},
    packages::{texts, uuid},
    pick_list::{CHOSEN, LABELED, UNSENT, histories, record, record_stream},
    pick_queue::is_hex,
    pick_session::REFRESH,
    pick_sources::{Kept, Sources, TCGPLAYER, addresses, request, safe, sales},
    recovery::{has_gap, hex, said},
    text,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Param, Session, Type, append_all, column, now,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use icu_normalizer::ComposingNormalizerBorrowed;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

/// `readShipToCorrections`
const CORRECTIONS: &str = "\
SELECT record_id, revision, basis, ship_to, attempt, corrected_by_user_id, corrected_at, original_received_at,
  original_received_at <= $3::text::timestamptz - interval '24 hours' AS is_old
FROM fulfillment_channel_ship_to_corrections
WHERE seller_account_id = $1
  AND record_id = ANY($2)";

/// `readLapsedShipToCorrections`: the orders whose last change gave an address that no row has any more.
const LAPSED: &str = "\
SELECT request.record_id
FROM unnest($1::text[]) AS request(record_id)
JOIN event_store_streams AS stream
  ON stream.stream_id = 'fulfillment.channel-ship-to-correction-' || request.record_id
JOIN event_store_events AS last
  ON last.stream_id = stream.stream_id
  AND last.stream_version = stream.current_version
WHERE last.event_type = 'fulfillment.channel-ship-to-correction.corrected'
  AND last.for_account_id = $2
  AND NOT EXISTS (
    SELECT 1 FROM fulfillment_channel_ship_to_corrections AS kept
    WHERE kept.record_id = request.record_id
  )";

/// `renewShipToCorrection`
const RENEW: &str = "\
UPDATE fulfillment_channel_ship_to_corrections
SET original_received_at = $4::text::timestamptz
WHERE record_id = $1
  AND seller_account_id = $2
  AND revision::text || ':' || attempt = $3
  AND ship_to IS NOT NULL
  AND original_received_at < $4::text::timestamptz";

/// One order's lock, which a purchase of its label takes too. It ends with the transaction.
const LOCK: &str = "\
SELECT pg_advisory_xact_lock(hashtextextended('fulfillment-channel-ship-to:' || $1::text, 0))";

/// The corrections of some orders, each by its stamp, once their locks are taken.
const STAMPS: &str = "\
SELECT record_id, revision::text || ':' || attempt
FROM fulfillment_channel_ship_to_corrections
WHERE record_id = ANY($1)";

const STANDING: &str = "\
SELECT seller_account_id, revision, attempt, ship_to::text
FROM fulfillment_channel_ship_to_corrections
WHERE record_id = $1
FOR UPDATE";

/// Whether a label of the order is bought, being bought or not yet known.
const HELD: &str = "\
SELECT 1
FROM fulfillment_postage_label_operations
WHERE subject_kind = 'channel-fulfillment-record'
  AND subject_id = $1
  AND operation_kind = 'purchase-usps-label'
  AND (target_key = $2 OR starts_with(target_key, $2 || ':another:'))
  AND status IN ('reserved', 'invoking', 'ambiguous', 'provider-succeeded', 'effect-applied')
LIMIT 1";

const SAVE: &str = "\
INSERT INTO fulfillment_channel_ship_to_corrections (
  record_id, tenant_id, seller_account_id, revision, basis, ship_to, attempt, corrected_by_user_id,
  corrected_at, original_received_at
)
VALUES (
  $1, $2, $3, $4, $5, $6::text::jsonb, $7, $8, $9::text::timestamptz, $10::text::timestamptz
)
ON CONFLICT (record_id) DO UPDATE SET
  revision = EXCLUDED.revision,
  basis = EXCLUDED.basis,
  ship_to = EXCLUDED.ship_to,
  attempt = EXCLUDED.attempt,
  corrected_by_user_id = EXCLUDED.corrected_by_user_id,
  corrected_at = EXCLUDED.corrected_at,
  original_received_at = EXCLUDED.original_received_at";

const CORRECTED: &str = "fulfillment.channel-ship-to-correction.corrected";
const REMOVED: &str = "fulfillment.channel-ship-to-correction.removed";

/// `usStateCodes`
const STATES: [&str; 62] = [
    "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS",
    "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY",
    "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV",
    "WI", "WY", "DC", "AS", "GU", "MP", "PR", "VI", "FM", "MH", "PW", "AA", "AE", "AP",
];

/// `shipToFields`, each with the longest it may be.
const FIELDS: [(&str, usize); 6] = [
    ("name", 80),
    ("line1", 80),
    ("line2", 80),
    ("city", 50),
    ("state", 2),
    ("postalCode", 10),
];
const LINE_2: usize = 2;
const STATE: usize = 4;
const POSTAL_CODE: usize = 5;

/// An address as a label prints it, without the buyer's phone number. It is no `Debug`, so that no log can
/// have it by mistake.
pub struct Address {
    /// In the order of `FIELDS`. One without a second line has it empty.
    parts: [String; 6],
    country: String,
}

impl Address {
    /// One that is stored.
    pub fn read(stored: &Value) -> Option<Self> {
        let mut parts: [String; 6] = Default::default();
        for (at, (name, _)) in FIELDS.iter().enumerate() {
            parts[at] = match &stored[*name] {
                Value::Null if at == LINE_2 => String::new(),
                part => part.as_str()?.to_owned(),
            };
        }
        let country = stored["country"].as_str()?.to_owned();
        Some(Self { parts, country })
    }

    /// `correctedShipTo`: the address a seller entered, or the parts of it that no label prints.
    pub fn entered(sent: &Value) -> Result<Self, Vec<&'static str>> {
        let mut parts: [String; 6] = Default::default();
        let mut wrong = Vec::new();
        for (at, (name, longest)) in FIELDS.into_iter().enumerate() {
            let line = match &sent[name] {
                Value::Null => Some(String::new()),
                Value::String(typed) => {
                    let typed = ComposingNormalizerBorrowed::new_nfc().normalize(typed);
                    Some(one_line(&typed))
                }
                _ => None,
            };
            let line = line.filter(|line| {
                js::length(line) <= longest
                    && !line.chars().any(char::is_control)
                    && (at == LINE_2 || !line.is_empty())
            });
            match line {
                Some(line) => parts[at] = line,
                None => wrong.push(at),
            }
        }
        parts[STATE] = parts[STATE].to_uppercase();
        let is_state = STATES.contains(&parts[STATE].as_str());
        let is_code = is_postal_code(&parts[POSTAL_CODE]);
        for (at, is_right) in [(STATE, is_state), (POSTAL_CODE, is_code)] {
            if !is_right && !wrong.contains(&at) {
                wrong.push(at);
            }
        }
        if wrong.is_empty() {
            let country = "US".to_owned();
            Ok(Self { parts, country })
        } else {
            Err(wrong.into_iter().map(|at| FIELDS[at].0).collect())
        }
    }

    /// `printed`, which is also how a correction is stored.
    pub fn told(&self) -> Value {
        let mut told = Map::new();
        for (at, (name, _)) in FIELDS.iter().enumerate() {
            if at != LINE_2 || !self.parts[at].is_empty() {
                told.insert((*name).to_owned(), self.parts[at].as_str().into());
            }
        }
        told.insert("country".into(), self.country.as_str().into());
        told.into()
    }

    /// `addressKey`: the same for every spelling that a label prints alike.
    fn key(&self) -> String {
        let parts = self.parts.iter().chain([&self.country]);
        let parts: Vec<String> = parts.map(|part| normalized(part)).collect();
        js::stringify(&json!(parts))
    }

    /// `shipToBasis`: names the marketplace's address without holding it.
    fn basis(&self) -> String {
        hex(format!("channel-ship-to-basis/v1\n{}", self.key()))
    }

    /// `sameShipTo`
    fn prints_as(&self, other: &Self) -> bool {
        self.key() == other.key()
    }

    /// `changedShipToFields`: the names of the parts that are not as they were.
    fn changed_from(&self, before: &Self) -> Vec<&'static str> {
        let parts = self.parts.iter().zip(&before.parts).zip(FIELDS);
        parts
            .filter(|((now, before), _)| normalized(now) != normalized(before))
            .map(|(_, (name, _))| name)
            .collect()
    }
}

/// Runs of white space as one space, and none at either end.
fn one_line(text: &str) -> String {
    let words = text.split(js::is_whitespace);
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    words.join(" ")
}

/// `printed`: a stored address without the buyer's phone number.
pub fn printed(address: &Value) -> Value {
    let mut told = Map::new();
    for name in [
        "name",
        "line1",
        "line2",
        "city",
        "state",
        "postalCode",
        "country",
    ] {
        let part = address.get(name);
        let part =
            part.filter(|part| name != "line2" || part.as_str().is_some_and(|it| !it.is_empty()));
        if let Some(part) = part {
            told.insert(name.into(), part.clone());
        }
    }
    told.into()
}

/// `complete`: whether an address has all a slip prints.
pub fn complete(address: &Value) -> bool {
    let has = |name: &str| {
        address[name]
            .as_str()
            .is_some_and(|part| !js::trim(part).is_empty())
    };
    ["name", "line1", "city", "state", "postalCode", "country"]
        .into_iter()
        .all(has)
}

/// `normalized`
pub fn normalized(part: &str) -> String {
    let part = ComposingNormalizerBorrowed::new_nfkc().normalize(part);
    one_line(&part).to_uppercase()
}

/// Five digits, or five and four.
fn is_postal_code(text: &str) -> bool {
    let digits =
        |text: &str, count| text.len() == count && text.bytes().all(|byte| byte.is_ascii_digit());
    match text.split_once('-') {
        Some((five, four)) => digits(five, 5) && digits(four, 4),
        None => digits(text, 5),
    }
}

/// `ShipToCorrection`
pub struct Correction {
    revision: i64,
    basis: String,
    /// None once the seller went back to the marketplace's.
    pub address: Option<Address>,
    attempt: String,
    by: String,
    at: String,
    /// When the marketplace's address was received that it stands beside.
    received: String,
    /// That was a day ago or longer.
    is_old: bool,
}

impl Correction {
    fn read(row: &Row) -> Result<Self, Failed> {
        let named = |column: &str| text(row, column).map(str::to_owned);
        let address = match row.get("ship_to").unwrap_or(&Value::Null) {
            Value::Null => None,
            stored => Some(Address::read(stored).ok_or_else(unread)?),
        };
        Ok(Self {
            revision: row.get("revision").and_then(safe).ok_or_else(unread)?,
            basis: named("basis")?,
            address,
            attempt: named("attempt")?,
            by: named("corrected_by_user_id")?,
            at: named("corrected_at")?,
            received: named("original_received_at")?,
            is_old: row.get("is_old") == Some(&Value::Bool(true)),
        })
    }

    /// `shipToCorrectionStamp`: another one for every change.
    pub fn stamp(&self) -> String {
        format!("{}:{}", self.revision, self.attempt)
    }
}

/// What a correction is worth beside the address the marketplace gives now.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Worth {
    /// It is still the address that was corrected, so the order ships to the correction.
    Stands,
    /// It became the corrected one, so there is nothing left to choose.
    Settled,
    /// It is another one, so neither is used until the seller chooses.
    Outdated,
}

impl Worth {
    pub fn of(correction: &Correction, address: &Address, market: &Market) -> Self {
        if market.address.basis() == correction.basis {
            Self::Stands
        } else if market.address.prints_as(address) {
            Self::Settled
        } else {
            Self::Outdated
        }
    }
}

/// Which address the order's label is bought to: `state` of a `ChannelShipToView`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum State {
    Marketplace,
    Corrected,
    /// The marketplace gives another address than the one that was corrected, so the seller chooses.
    MarketplaceChanged,
    /// The correction was deleted when its time ran out, so the seller chooses again.
    CorrectionExpired,
}

impl State {
    fn name(self) -> &'static str {
        match self {
            Self::Marketplace => "marketplace",
            Self::Corrected => "corrected",
            Self::MarketplaceChanged => "marketplace-changed",
            Self::CorrectionExpired => "correction-expired",
        }
    }
}

/// `ShipToBlock`: why the address cannot be changed here now.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Block {
    Labeled,
    Busy,
    OnHold,
    ChannelAddress,
    ChannelLabel,
}

const HAS_LABEL: &str = "Order {order} already has a label, so its address can't be changed.";
const VOID_FIRST: &str = "Void the label first if the order should ship somewhere else.";
const BEING_BOUGHT: &str =
    "A label for order {order} is being bought, so its address can't be changed right now.";
const OPEN_BATCH: &str = "Open its batch under Buy labels to see where that purchase stands. You can change the address once no label is being bought.";
const NOT_READY: &str = "Order {order} is no longer ready to ship on {channel}.";
const CHECK_ORDER: &str = "Check the order on {channel}.";
const KEPT_THERE: &str =
    "{channel} keeps the address for order {order}, so it can't be changed here.";
const CHANGE_THERE: &str = "Change it on {channel}, then review your labels again.";
const LABEL_THERE: &str = "Order {order} gets its label from {channel}.";
const ADDRESS_THERE: &str = "Change its address on {channel}.";
const INVALID: &str = "That address is missing something, or has a part that can't be printed on a label. Nothing was saved.";
const CHECK_PARTS: &str = "Check the name, street, city, two-letter state and ZIP code.";
const STALE: &str =
    "This address was changed somewhere else while you had it open. Nothing was saved.";
const CHECK_SHOWN: &str = "Check the address shown now, then save again.";
const UNAVAILABLE: &str = "We couldn't read this order's address right now.";
const TRY_AGAIN: &str = "Try again in a moment.";

/// Each text here by the name `postage.ts` has for it, after `channelFulfillment.`.
#[cfg(test)]
pub const WORDS: [(&str, &str); 16] = [
    ("shipTo.labeled", HAS_LABEL),
    ("shipTo.labeledAction", VOID_FIRST),
    ("shipTo.busy", BEING_BOUGHT),
    ("shipTo.busyAction", OPEN_BATCH),
    ("postage.onHold", NOT_READY),
    ("postage.onHoldAction", CHECK_ORDER),
    ("shipTo.channelAddress", KEPT_THERE),
    ("shipTo.channelAddressAction", CHANGE_THERE),
    ("shipTo.channelLabel", LABEL_THERE),
    ("shipTo.channelLabelAction", ADDRESS_THERE),
    ("shipTo.invalid", INVALID),
    ("shipTo.invalidAction", CHECK_PARTS),
    ("shipTo.stale", STALE),
    ("shipTo.staleAction", CHECK_SHOWN),
    ("shipTo.unavailable", UNAVAILABLE),
    ("shipTo.unavailableAction", TRY_AGAIN),
];

impl Block {
    /// `blocked`
    fn told(self, order: &Value) -> Value {
        let (code, reason, action) = match self {
            Self::Labeled => ("labeled", HAS_LABEL, VOID_FIRST),
            Self::Busy => ("busy", BEING_BOUGHT, OPEN_BATCH),
            Self::OnHold => ("on-hold", NOT_READY, CHECK_ORDER),
            Self::ChannelAddress => ("channel-address", KEPT_THERE, CHANGE_THERE),
            Self::ChannelLabel => ("channel-label", LABEL_THERE, ADDRESS_THERE),
        };
        let channel = if order["providerKey"] == "ebay" {
            "eBay"
        } else {
            "TCGplayer"
        };
        let reference = order["externalOrderReference"].as_str().unwrap_or_default();
        let said = |text: &str| {
            text.replace("{channel}", channel)
                .replace("{order}", reference)
        };
        json!({ "code": code, "reason": said(reason), "nextAction": said(action) })
    }
}

/// Why a request is not answered with where its order ships.
enum Stop {
    /// No such order is still to be shipped by this seller.
    Gone,
    /// The marketplace's address or the correction cannot be read now.
    Unavailable,
    /// The channel has to be asked, which only the TypeScript API does.
    Relayed,
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(why: Failed) -> Self {
        Self::Failed(why)
    }
}

impl Stop {
    fn told(self) -> Result<Answer, Failed> {
        let stale = crate::label_words::STALE;
        Ok(match self {
            Self::Gone => refused(
                StatusCode::CONFLICT,
                "selection_unavailable",
                stale,
                REFRESH,
            ),
            Self::Unavailable => {
                let status = StatusCode::SERVICE_UNAVAILABLE;
                refused(status, "address_unavailable", UNAVAILABLE, TRY_AGAIN).retry_after(5)
            }
            Self::Relayed => Answer::relayed(),
            Self::Failed(why) => return Err(why),
        })
    }
}

/// Whatever kept it from being read, the seller is told that it cannot be read now.
fn unavailable(why: Failed) -> Stop {
    tracing::warn!(error = %why, "Where an order ships could not be read.");
    Stop::Unavailable
}

/// `failure`
pub fn refused(status: StatusCode, code: &str, message: &str, action: &str) -> Answer {
    let mut answer = Answer::error(status, code, message);
    answer.body["error"]["nextAction"] = action.into();
    answer
}

/// The address the marketplace has for an order now.
pub struct Market {
    pub address: Address,
    /// When its read was received. None where the order's own record has it, for as long as the order.
    pub received: Option<String>,
}

/// `shipToOf`
struct Seen {
    order: Value,
    state: State,
    market: Option<Market>,
    correction: Option<Correction>,
    /// The marketplace's address became the corrected one, so there is nothing left to choose.
    is_settled: bool,
    block: Option<Block>,
}

impl Seen {
    /// One whose address is not kept here at all.
    fn elsewhere(order: Value) -> Self {
        let block = if order["label"] == "channel" {
            Block::ChannelLabel
        } else {
            Block::ChannelAddress
        };
        Self {
            order,
            state: State::Marketplace,
            market: None,
            correction: None,
            is_settled: false,
            block: Some(block),
        }
    }

    /// `ChannelShipToView`
    fn view(&self) -> Value {
        let (market, correction) = (self.market.as_ref(), self.correction.as_ref());
        let mut view = json!({
            "recordId": self.order["channelFulfillmentRecordId"],
            "externalOrderReference": self.order["externalOrderReference"],
            "providerKey": self.order["providerKey"],
            "state": self.state.name(),
            "marketplace": market.map(|market| market.address.told()),
        });
        // It is shown only beside the address it corrects, and not where the two are one.
        let shown = correction.filter(|_| market.is_some() && !self.is_settled);
        if let Some((correction, address)) = shown.and_then(|it| Some((it, it.address.as_ref()?))) {
            view["correction"] = json!({
                "shipTo": address.told(),
                "correctedAt": correction.at,
                "correctedByUserId": correction.by,
            });
        }
        view["revision"] = correction
            .map_or(0, |correction| correction.revision)
            .into();
        view["basis"] = market.map(|market| market.address.basis()).into();
        view["canCorrect"] = self.block.is_none().into();
        if let Some(block) = self.block {
            view["blocked"] = block.told(&self.order);
        }
        view
    }

    /// Why it cannot be changed now is the order's own state, in the words the read has for it.
    fn locked(&self) -> Answer {
        let view = self.view();
        let of = |name: &str, other| view["blocked"][name].as_str().unwrap_or(other);
        let (message, action) = (of("reason", STALE), of("nextAction", CHECK_SHOWN));
        let mut answer = refused(StatusCode::CONFLICT, "address_locked", message, action);
        answer.body["shipTo"] = view;
        answer
    }

    fn stale(&self) -> Answer {
        let mut answer = refused(StatusCode::CONFLICT, "address_stale", STALE, CHECK_SHOWN);
        answer.body["shipTo"] = self.view();
        answer
    }
}

/// A change a seller asks for: `ShipToChange`.
struct Change<'a> {
    record: &'a str,
    attempt: &'a str,
    /// The revision the seller saw.
    revision: i64,
    /// The marketplace's address the seller saw.
    basis: &'a str,
    /// None goes back to the marketplace's address.
    address: Option<Address>,
}

/// How a change ended: `outcome` of a `ShipToCorrectionOutcome`.
enum Outcome {
    Saved,
    Busy,
    Stale,
}

/// What is known of the corrections of some orders.
pub struct Corrections {
    pub kept: HashMap<String, Correction>,
    /// Their last change gave an address that is deleted, so the seller chooses again.
    pub lapsed: HashSet<String>,
}

/// Where the orders of one seller ship, for a request of theirs.
pub struct ShipTo<'a> {
    pub sources: &'a Sources,
    pub labels: Labels<'a>,
}

impl ShipTo<'_> {
    fn seller(&self) -> &str {
        &self.labels.context.for_account_id
    }

    /// `readReadyChannelRecords` of one order, with whether it has a label. None where it is not the
    /// seller's, was sent off, or its channel does not have every line of it to be shipped.
    async fn order(&self, id: &str) -> Result<Option<(Value, bool)>, Failed> {
        let (db, seller) = (self.labels.db, self.seller());
        let chosen = all(db, CHOSEN, &[Bind::Text(seller), Bind::Texts(&[id])]).await?;
        let Some(chosen) = chosen.first() else {
            return Ok(None);
        };
        let stream = record_stream(id);
        let mut histories = histories(db, std::slice::from_ref(&stream)).await?;
        let events = histories.remove(&stream).unwrap_or_default();
        if has_gap(&events) {
            return Err(unread());
        }
        let tenant = chosen.get("tenant_id").unwrap_or(&Value::Null);
        let Some(order) = record(seller, tenant, id, &events, &UNSENT) else {
            return Ok(None);
        };
        let is_label = |event: &Row| said(event, "event_type") == Ok(LABELED);
        let is_labeled = events.iter().any(is_label);
        let lines = order["lines"].as_array().ok_or_else(unread)?.iter();
        let lines = lines.map(|line| request(&order, line)).collect();
        let sold = sales(&self.sources.channels, seller, lines).await?;
        let is_ready = sold.iter().all(Option::is_some);
        Ok(is_ready.then_some((order, is_labeled)))
    }

    /// `given` of `addressed`.
    async fn market(&self, order: &Value) -> Result<Option<Market>, Stop> {
        if !order["shipTo"].is_null() {
            let address = Address::read(&order["shipTo"]).ok_or_else(unread)?;
            let received = None;
            return Ok(Some(Market { address, received }));
        }
        let of = |name: &str| order[name].as_str().ok_or_else(unread);
        let (connection, reference) = (of("connectionId")?, of("externalOrderReference")?);
        let channels = &self.sources.channels;
        let kept = addresses(channels, self.seller(), connection, &[reference]).await;
        let kept = kept.map_err(unavailable)?.ok_or(Stop::Relayed)?.pop();
        let Some(Kept { address, received }) = kept.flatten() else {
            return Ok(None);
        };
        let address = Address::read(&address).ok_or_else(unread);
        Ok(Some(Market {
            address: address.map_err(unavailable)?,
            received: Some(received),
        }))
    }

    /// The corrections on record of these orders, and those that had one which is deleted.
    pub async fn corrections(&self, records: &[&str]) -> Result<Corrections, Failed> {
        let (db, seller, at) = (self.labels.db, self.seller(), now());
        let mut kept = HashMap::new();
        if !records.is_empty() {
            let binds = [Bind::Text(seller), Bind::Texts(records), Bind::Text(&at)];
            for row in &all(db, CORRECTIONS, &binds).await? {
                kept.insert(text(row, "record_id")?.to_owned(), Correction::read(row)?);
            }
        }
        let rowless = records.iter().copied();
        let rowless: Vec<&str> = rowless.filter(|id| !kept.contains_key(*id)).collect();
        let mut lapsed = HashSet::new();
        if !rowless.is_empty() {
            for row in &all(db, LAPSED, &[Bind::Texts(&rowless), Bind::Text(seller)]).await? {
                lapsed.insert(text(row, "record_id")?.to_owned());
            }
        }
        Ok(Corrections { kept, lapsed })
    }

    async fn see(&self, id: &str) -> Result<Seen, Stop> {
        let Some((order, is_labeled)) = self.order(id).await? else {
            return Err(Stop::Gone);
        };
        if !is_correctable(&order) {
            return Ok(Seen::elsewhere(order));
        }
        let market = self.market(&order).await?;
        let mut corrections = self.corrections(&[id]).await.map_err(unavailable)?;
        let correction = corrections.kept.remove(id);
        let chosen = correction.as_ref();
        let chosen = chosen.and_then(|it| Some((it, it.address.as_ref()?)));
        let (mut state, mut is_settled) = (State::Marketplace, false);
        if corrections.lapsed.contains(id) {
            state = State::CorrectionExpired;
        } else if let Some(((correction, address), market)) = chosen.zip(market.as_ref()) {
            let worth = Worth::of(correction, address, market);
            match worth {
                Worth::Stands => state = State::Corrected,
                Worth::Settled => is_settled = true,
                Worth::Outdated => state = State::MarketplaceChanged,
            }
            if worth != Worth::Outdated {
                self.renew(id, correction, market).await;
            }
        }
        let held = self.labels.holding(&[id]).await?;
        let block = match held.get(id) {
            Some(true) => Some(Block::Labeled),
            _ if is_labeled => Some(Block::Labeled),
            Some(false) => Some(Block::Busy),
            None => market.is_none().then_some(Block::OnHold),
        };
        Ok(Seen {
            order,
            state,
            market,
            correction,
            is_settled,
            block,
        })
    }

    /// `renew`: keeps a correction as long as the marketplace's latest read of the address it stands
    /// beside, and no longer. Where that does not work it is deleted on time, and the seller chooses again.
    pub async fn renew(&self, id: &str, correction: &Correction, market: &Market) {
        let received = market.received.as_ref();
        // Both are written alike, so the later one is also the later text.
        let received = received.filter(|at| correction.is_old && **at > correction.received);
        let Some(received) = received else {
            return;
        };
        let stamp = correction.stamp();
        let seller = self.seller();
        let binds: [Param<'_>; 4] = [
            (&id, Type::TEXT),
            (&seller, Type::TEXT),
            (&stamp, Type::TEXT),
            (received, Type::TEXT),
        ];
        let renewed = async {
            let mut session = self.labels.db.session().await?;
            session.execute(RENEW, &binds).await
        };
        if let Err(error) = renewed.await {
            tracing::warn!(%error, "A corrected address could not be kept longer.");
        }
    }

    /// `shipToCorrectionsUnchanged`: whether the correction of each of these orders is still the one it was
    /// planned with, or none where its stamp is empty. It is asked under the orders' locks, which are taken
    /// in one order, so that two that ask never wait for each other.
    pub async fn are_unchanged(&self, mut stamps: Vec<(&str, &str)>) -> Result<bool, Failed> {
        if stamps.is_empty() {
            return Ok(true);
        }
        stamps.sort_unstable();
        let records: Vec<&str> = stamps.iter().map(|(record, _)| *record).collect();
        let records = records.as_slice();
        let mut session = self.labels.db.session().await?;
        session.begin().await?;
        for record in records {
            session.query(LOCK, &[(record, Type::TEXT)]).await?;
        }
        let rows = session.query(STAMPS, &[texts(&records)]).await?;
        let mut now: HashMap<String, String> = HashMap::new();
        for row in &rows {
            now.insert(column(row, 0)?, column(row, 1)?);
        }
        session.commit().await?;
        Ok(stamps
            .into_iter()
            .all(|(record, stamp)| now.get(record).map_or("", String::as_str) == stamp))
    }

    /// `correctShipTo`
    async fn correct(&self, change: Change<'_>) -> Result<Answer, Stop> {
        let seen = self.see(change.record).await?;
        let market = seen.market.as_ref();
        // The marketplace's own address is no correction: it takes one back, or changes nothing.
        let is_new =
            |address: &Address| !market.is_some_and(|market| address.prints_as(&market.address));
        let address = change.address.filter(is_new);
        let correction = seen.correction.as_ref();
        if let Some(earlier) = correction.filter(|earlier| earlier.attempt == change.attempt) {
            let is_same = is_identical(earlier.address.as_ref(), address.as_ref());
            return Ok(if is_same {
                Answer::ok(seen.view())
            } else {
                seen.stale()
            });
        }
        let Some(market) = market.filter(|_| seen.block.is_none()) else {
            return Ok(seen.locked());
        };
        let basis = market.address.basis();
        if basis != change.basis {
            return Ok(seen.stale());
        }
        let is_marketplace =
            seen.is_settled || correction.is_none_or(|correction| correction.address.is_none());
        if address.is_none() && is_marketplace && seen.state != State::CorrectionExpired {
            return Ok(Answer::ok(seen.view()));
        }
        let at = now();
        let changed = address.as_ref();
        let save = Save {
            record: change.record,
            context: self.labels.context,
            target: &target(change.record, self.labels.mode),
            attempt: change.attempt,
            revision: change.revision,
            basis: &basis,
            changed: changed.map(|address| address.changed_from(&market.address)),
            address,
            at: &at,
            received: market.received.as_deref().unwrap_or(&at),
        };
        let outcome = self.save(&save).await?;
        let after = self.see(change.record).await?;
        Ok(match outcome {
            Outcome::Saved => Answer::ok(after.view()),
            Outcome::Busy => after.locked(),
            Outcome::Stale => after.stale(),
        })
    }

    async fn save(&self, save: &Save<'_>) -> Result<Outcome, Failed> {
        let mut session = self.labels.db.session().await?;
        session.begin().await?;
        match save.make(&mut session).await {
            Ok(outcome) => {
                session.commit().await?;
                Ok(outcome)
            }
            Err(why) => {
                // A connection that cannot roll back is closed, which does.
                let _ = session.rollback().await;
                Err(why)
            }
        }
    }
}

/// `identicalShipTo`: the same address part for part, or none both times.
fn is_identical(left: Option<&Address>, right: Option<&Address>) -> bool {
    left.map(|address| &address.parts) == right.map(|address| &address.parts)
}

/// `shipToCorrectable`: whether an order's address may be corrected here.
pub fn is_correctable(order: &Value) -> bool {
    order["providerKey"] == TCGPLAYER && order["label"] != "channel"
}

/// `shipToCorrectionStream`
fn correction_stream(record: &str) -> String {
    format!("fulfillment.channel-ship-to-correction-{record}")
}

/// `ShipToCorrectionChange`
struct Save<'a> {
    record: &'a str,
    context: &'a Context,
    target: &'a str,
    attempt: &'a str,
    revision: i64,
    basis: &'a str,
    address: Option<Address>,
    /// The parts of the address that are not the marketplace's, by name.
    changed: Option<Vec<&'static str>>,
    at: &'a str,
    received: &'a str,
}

impl Save<'_> {
    /// `changeShipToCorrection`, in the transaction this session has open. No change is saved while a
    /// purchase holds the order's label, so that no address changes under one.
    async fn make(&self, session: &mut Session) -> Result<Outcome, Failed> {
        let seller = &self.context.for_account_id;
        let record: [Param<'_>; 1] = [(&self.record, Type::TEXT)];
        session.query(LOCK, &record).await?;
        let standing = session.query(STANDING, &record).await?;
        let mut revision = 0;
        if let Some(row) = standing.first() {
            let (owner, attempt): (String, String) = (column(row, 0)?, column(row, 2)?);
            // A record is one seller's. Another's correction is never read, changed or replaced.
            if owner != *seller {
                return Ok(Outcome::Stale);
            }
            if attempt == self.attempt {
                let stored: Option<String> = column(row, 3)?;
                let stored = stored.map(|stored| {
                    let stored: Option<Value> = serde_json::from_str(&stored).ok();
                    stored.as_ref().and_then(Address::read).ok_or_else(unread)
                });
                let stored = stored.transpose()?;
                let is_same = is_identical(stored.as_ref(), self.address.as_ref());
                return Ok(if is_same {
                    Outcome::Saved
                } else {
                    Outcome::Stale
                });
            }
            revision = column::<i32>(row, 1)?;
        }
        if i64::from(revision) != self.revision {
            return Ok(Outcome::Stale);
        }
        let held: [Param<'_>; 2] = [(&self.record, Type::TEXT), (&self.target, Type::TEXT)];
        if !session.query(HELD, &held).await?.is_empty() {
            return Ok(Outcome::Busy);
        }
        let revision = revision.checked_add(1).ok_or_else(unread)?;
        let address = self.address.as_ref();
        let address = address.map(|address| address.told().to_string());
        let binds: [Param<'_>; 10] = [
            (&self.record, Type::TEXT),
            (&self.context.tenant_id, Type::TEXT),
            (seller, Type::TEXT),
            (&revision, Type::INT4),
            (&self.basis, Type::TEXT),
            (&address, Type::TEXT),
            (&self.attempt, Type::TEXT),
            (&self.context.performed_by_user_id, Type::TEXT),
            (&self.at, Type::TEXT),
            (&self.received, Type::TEXT),
        ];
        session.execute(SAVE, &binds).await?;
        let append = Append {
            stream: &correction_stream(self.record),
            expected: Expected::Any,
            context: self.context,
            events: &[self.event(revision)],
        };
        append_all(session, &[append]).await?;
        Ok(Outcome::Saved)
    }

    /// `shipToCorrectionEvent`: the lasting record of a change, without a name, an address or its hash.
    fn event(&self, revision: i32) -> NewEvent {
        let mut payload = json!({
            "channelFulfillmentRecordId": self.record,
            "revision": revision,
            "attempt": self.attempt,
        });
        let kind = match &self.changed {
            Some(changed) => {
                payload["changed"] = json!(changed);
                CORRECTED
            }
            None => REMOVED,
        };
        NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        }
    }
}

/// The fields of a request, where it has these and no others.
pub fn fields<'a>(body: Option<&'a Value>, names: &[&str]) -> Option<&'a Map<String, Value>> {
    let fields = body?.as_object()?;
    let is_all = fields.len() == names.len() && names.iter().all(|name| fields.contains_key(*name));
    is_all.then_some(fields)
}

/// 32 bytes, as a digest writes them.
fn is_digest(text: &str) -> bool {
    text.len() == 64 && is_hex(text)
}

pub fn record_of(fields: &Map<String, Value>) -> Option<&str> {
    let id = fields.get("recordId")?.as_str()?;
    id.strip_prefix("cfr_").is_some_and(is_digest).then_some(id)
}

/// Why a request changes nothing before anything is read.
#[derive(Debug, PartialEq)]
enum Wrong {
    Request,
    /// These parts of its address.
    Address(Vec<&'static str>),
}

impl<'a> Change<'a> {
    fn read(body: Option<&'a Value>) -> Result<Self, Wrong> {
        let names = ["recordId", "attempt", "revision", "basis", "shipTo"];
        let known = || {
            let fields = fields(body, &names)?;
            let basis = fields.get("basis")?.as_str();
            let change = Self {
                record: record_of(fields)?,
                attempt: uuid(fields, "attempt")?,
                revision: safe(fields.get("revision")?).filter(|revision| *revision >= 0)?,
                basis: basis.filter(|basis| is_digest(basis))?,
                address: None,
            };
            Some((change, fields.get("shipTo")?))
        };
        let (change, sent) = known().ok_or(Wrong::Request)?;
        let address = match sent {
            Value::Null => None,
            sent => Some(Address::entered(sent).map_err(Wrong::Address)?),
        };
        Ok(Self { address, ..change })
    }
}

/// `ship-to` answers where one order ships, and `ship-to/correct` changes it, for a caller who may. Without
/// an account at the carrier there is no `ship_to`, and nothing is read.
pub async fn make(
    ship_to: Option<&ShipTo<'_>>,
    body: Body,
    is_change: bool,
) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some(ship_to) = ship_to else {
        return Ok(Answer::relayed());
    };
    if is_change && body.is_none() {
        // Half of a surrogate pair in a part of the address is told by that part's name.
        return Ok(Answer::relayed());
    }
    let bad = StatusCode::BAD_REQUEST;
    let answered = if is_change {
        match Change::read(body.as_ref()) {
            Ok(change) => ship_to.correct(change).await,
            Err(Wrong::Request) => return Ok(Answer::refused(bad, "validation_failed", None)),
            Err(Wrong::Address(parts)) => {
                let mut answer = refused(bad, "address_invalid", INVALID, CHECK_PARTS);
                answer.body["invalid"] = json!(parts);
                return Ok(answer);
            }
        }
    } else {
        let id = fields(body.as_ref(), &["recordId"]).and_then(record_of);
        let Some(id) = id else {
            return Ok(Answer::refused(bad, "validation_failed", None));
        };
        ship_to.see(id).await.map(|seen| Answer::ok(seen.view()))
    };
    answered.or_else(Stop::told)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [&str; 5] = ["name", "line1", "city", "state", "postalCode"];

    fn address(more: Value) -> Address {
        let mut stored = json!({
            "name": "Ada Buyer",
            "line1": "1 Main St",
            "city": "Austin",
            "state": "TX",
            "postalCode": "78701",
            "country": "US",
        });
        let more = more.as_object().unwrap().clone();
        stored.as_object_mut().unwrap().extend(more);
        Address::read(&stored).unwrap()
    }

    #[test]
    fn an_address_is_kept_as_it_was_typed_on_one_line() {
        let typed = json!({
            "name": "  Ada\t\nBuyer ",
            "line1": "1 Main St",
            "line2": null,
            "city": "Austin",
            "state": "tx",
            "postalCode": "78701-1234",
            "phone": "never kept",
        });
        let kept = json!({
            "name": "Ada Buyer",
            "line1": "1 Main St",
            "city": "Austin",
            "state": "TX",
            "postalCode": "78701-1234",
            "country": "US",
        });
        let entered = Address::entered(&typed).unwrap();
        assert_eq!(entered.told().to_string(), kept.to_string());
    }

    #[test]
    fn what_no_label_prints_is_named() {
        let long = "a".repeat(81);
        for (typed, wrong) in [
            (json!(1), &ALL[..]),
            (json!(["name"]), &ALL),
            (
                json!({ "name": long, "line1": 7, "line2": "\u{7}", "city": " ", "state": "ZZ" }),
                &["name", "line1", "line2", "city", "postalCode", "state"],
            ),
            // That it is no state is known only after every part was looked at.
            (
                json!({ "name": "A", "line1": "1", "city": "", "state": "ZZ", "postalCode": "78701" }),
                &["city", "state"],
            ),
            (
                json!({ "name": "A", "line1": "1", "city": "B", "state": "TX", "postalCode": "787011234" }),
                &["postalCode"],
            ),
        ] {
            let told = Address::entered(&typed).err();
            assert_eq!(told.as_deref(), Some(wrong), "{typed}");
        }
        // Its length is JavaScript's: 40 of these are 80 long.
        for (count, is_right) in [(40, true), (41, false)] {
            let name = "\u{1f0a1}".repeat(count);
            let typed = json!({
                "name": name, "line1": "1", "city": "B", "state": "ae", "postalCode": "09001",
            });
            assert_eq!(Address::entered(&typed).is_ok(), is_right, "{count}");
        }
    }

    #[test]
    fn one_label_has_one_name_for_its_address() {
        let one = address(json!({}));
        let key = r#"["ADA BUYER","1 MAIN ST","","AUSTIN","TX","78701","US"]"#;
        assert_eq!(one.key(), key);
        let same = address(json!({ "name": "ada  \u{ff22}uyer", "line2": "" }));
        assert!(one.prints_as(&same) && one.basis() == same.basis());
        assert!(!is_identical(Some(&one), Some(&same)));
        assert!(is_identical(None, None) && !is_identical(Some(&one), None));
        let other = address(json!({ "line1": "2 Main St", "line2": "Apt 3" }));
        assert!(!one.prints_as(&other));
        assert_eq!(other.changed_from(&one), ["line1", "line2"]);
        assert!(same.changed_from(&one).is_empty());
    }

    #[test]
    fn a_change_names_all_it_was_made_from() {
        let record = format!("cfr_{}", "a1".repeat(32));
        let whole = json!({
            "recordId": record,
            "attempt": "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f",
            "revision": 0,
            "basis": "b2".repeat(32),
            "shipTo": null,
        });
        let change = Change::read(Some(&whole)).unwrap();
        assert_eq!((change.record, change.revision), (record.as_str(), 0));
        assert!(change.address.is_none());
        let why = |body: &Value| Change::read(Some(body)).err();
        for (name, value) in [
            ("recordId", json!("cfr_1")),
            ("attempt", json!("0A1B2C3D-0a1b-0a1b-0a1b-0a1b2c3d4e5f")),
            ("revision", json!(-1)),
            ("revision", json!(0.5)),
            ("revision", json!("0")),
            ("basis", json!("B2".repeat(32))),
            ("more", json!(1)),
        ] {
            let mut body = whole.clone();
            body[name] = value;
            assert_eq!(why(&body), Some(Wrong::Request), "{body}");
        }
        let mut body = whole.clone();
        body.as_object_mut().unwrap().remove("shipTo");
        assert_eq!(why(&body), Some(Wrong::Request));
        body["shipTo"] = json!("1 Main St");
        assert_eq!(why(&body), Some(Wrong::Address(ALL.to_vec())));
    }

    #[test]
    fn a_view_says_why_an_address_stays() {
        let seen = Seen::elsewhere(json!({
            "channelFulfillmentRecordId": "cfr_1",
            "externalOrderReference": "{channel}-1",
            "providerKey": "ebay",
            "label": "channel",
        }));
        let (reason, action) = (
            "Order {channel}-1 gets its label from eBay.",
            "Change its address on eBay.",
        );
        let view = json!({
            "recordId": "cfr_1",
            "externalOrderReference": "{channel}-1",
            "providerKey": "ebay",
            "state": "marketplace",
            "marketplace": null,
            "revision": 0,
            "basis": null,
            "canCorrect": false,
            "blocked": { "code": "channel-label", "reason": reason, "nextAction": action },
        });
        assert_eq!(seen.view().to_string(), view.to_string());
        let locked = json!({ "code": "address_locked", "message": reason, "nextAction": action });
        assert_eq!(seen.locked().body["error"], locked);
    }

    #[test]
    fn a_change_is_recorded_without_the_address() {
        let context = Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
            trace: None,
        };
        let mut save = Save {
            record: "cfr_1",
            context: &context,
            target: "purchase:cfr_1:test",
            attempt: "one",
            revision: 1,
            basis: "of it",
            address: Some(address(json!({}))),
            changed: Some(vec!["line1"]),
            at: "",
            received: "",
        };
        let event = save.event(2);
        let payload = r#"{"channelFulfillmentRecordId":"cfr_1","revision":2,"attempt":"one","changed":["line1"]}"#;
        assert_eq!(
            (event.kind, event.payload.to_string().as_str()),
            (CORRECTED, payload)
        );
        (save.address, save.changed) = (None, None);
        let event = save.event(3);
        assert!(event.kind == REMOVED && event.payload.get("changed").is_none());
    }
}
