//! One package of a label batch, as a seller packs it and sends it off: `package-shipping.ts` and
//! `package-events.ts`. Its label is bought by the TypeScript.

use crate::pick_sources::safe;
use chase_sets_api_mounts::{Failed, rows::unread};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

pub const PACKED: &str = "fulfillment.channel-package.packed";
pub const DISPATCHED: &str = "fulfillment.channel-package.dispatched";
pub const WRITTEN_BACK: &str = "fulfillment.channel-package.write-back-recorded";
pub const RETRY_QUEUED: &str = "fulfillment.channel-package.write-back-retry-queued";

/// From this value on, TCGplayer wants an order to be tracked.
const LETTER_LIMIT: f64 = 5000.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const CARRIERS: [&str; 3] = ["USPS", "UPS", "FedEx"];

/// `PackageShippingErrorCode`, as far as somebody asks which one it was.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Why {
    Short,
    TestLabel,
    NoTracking,
    NoLabel,
    Other,
}

/// Why nothing was done to a package, and the words for it.
pub type Refused = (Why, &'static str);

pub const GONE: Refused = (
    Why::NoLabel,
    "The package's label was voided or is being replaced.",
);
const TWICE: Refused = (Why::Other, "A package cannot contain an order twice.");
const TWO_CHANNELS: Refused = (
    Why::Other,
    "All orders in a package must use one channel connection.",
);
const BAD_LABEL: Refused = (
    Why::Other,
    "A package label needs a reference and a non-negative order.",
);
const SENT: Refused = (Why::Other, "A dispatched package cannot be packed again.");
const EMPTY: Refused = (
    Why::Short,
    "A package must include lines before it can be packed.",
);
const LINE_CHANGED: Refused = (
    Why::Short,
    "A package line changed while it was being packed.",
);
const LINE_SHORT: Refused = (
    Why::Short,
    "A package line is short and the package was not packed.",
);
const INCOMPLETE: Refused = (
    Why::Short,
    "Every line in the package must be packed before completion.",
);
const UNPACKED: Refused = (
    Why::Short,
    "Every line in the package must be packed before dispatch.",
);
const UNLABELED: Refused = (
    Why::NoLabel,
    "A package needs an attached label before dispatch.",
);
const TEST: Refused = (Why::TestLabel, "Test labels never mark an order shipped.");
const UNTRACKED: Refused = (
    Why::NoTracking,
    "Every tracked order needs the package tracking identifier.",
);
const NOT_ITS_LABEL: Refused = (
    Why::Other,
    "The write-back result does not belong to this package label.",
);
const NO_RETRY: Refused = (Why::Other, "Tracking write-back retry is unavailable.");
const NOT_REJECTED: Refused = (
    Why::Other,
    "Only a proven rejected tracking write-back can be retried.",
);
const RETRY_UNTRACKED: Refused = (
    Why::NoTracking,
    "A tracking retry needs the existing label identifier and carrier.",
);
const RETRY_FAILED: Refused = (Why::Other, "tracking_retry_failed");

/// What became of a stored package: it was refused, or could not be read.
#[derive(Debug)]
pub enum Fault {
    Refused(Refused),
    Failed(Failed),
}

impl From<Refused> for Fault {
    fn from(why: Refused) -> Self {
        Self::Refused(why)
    }
}

impl From<Failed> for Fault {
    fn from(why: Failed) -> Self {
        Self::Failed(why)
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Line {
    id: String,
    quantity: i64,
    packed: i64,
}

impl Line {
    fn told(&self) -> Value {
        json!({ "lineId": self.id, "quantity": self.quantity, "packedQuantity": self.packed })
    }

    fn read(line: &Value) -> Option<Self> {
        Some(Self {
            id: line["lineId"].as_str()?.to_owned(),
            quantity: safe(&line["quantity"])?,
            packed: safe(&line["packedQuantity"])?,
        })
    }
}

/// What the channel of an order was told of a label, or could not be.
#[derive(Clone, Debug, PartialEq)]
struct WriteBack {
    kind: String,
    label: String,
    attempt: String,
    state: String,
}

/// An order in the package.
#[derive(Clone, Debug, PartialEq)]
struct Member {
    record: String,
    order: String,
    connection: String,
    provider: String,
    cents: Option<f64>,
    lines: Vec<Line>,
    history: Vec<WriteBack>,
}

impl Member {
    fn is_packed(&self) -> bool {
        !self.lines.is_empty() && self.lines.iter().all(|line| line.packed == line.quantity)
    }

    /// `isTrackedChannel`
    fn has_connector(&self) -> bool {
        ["tcgplayer", "ebay"].contains(&self.provider.as_str())
    }
}

/// A label as it was bought.
#[derive(Clone, Debug, PartialEq)]
pub struct Label {
    pub is_test: bool,
    pub reference: String,
    pub tracking: Option<String>,
    pub tracking_url: Option<String>,
    pub carrier: Option<String>,
}

impl Label {
    fn is_tracked(&self) -> bool {
        let tracking = self.tracking.as_deref().unwrap_or_default();
        !js::trim(tracking).is_empty()
    }
}

/// How a package is packed.
#[derive(Clone, Copy, Debug)]
pub enum Packing<'a> {
    /// `packAllChannelPackage`
    All,
    /// `packChannelPackageLines`, with how many of each named line are in the package.
    Counted(&'a Map<String, Value>),
    /// `packChannelPackage`
    Done,
}

/// When an event is recorded, and which one of its package's it is.
#[derive(Clone, Copy, Debug)]
pub struct Moment<'a> {
    pub at: &'a str,
    pub version: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Package {
    pub id: String,
    batch: String,
    /// The first order, which the label was bought for.
    purchase: String,
    seller: String,
    /// Nothing of a letter is ever told as tracking.
    is_letter: bool,
    members: Vec<Member>,
    label: Option<Label>,
    pub is_packed: bool,
    pub is_dispatched: bool,
}

/// What a package is made of when nothing was done to it yet.
pub struct Bought<'a> {
    pub id: &'a str,
    pub batch: &'a str,
    pub purchase: &'a str,
    pub seller: &'a str,
    pub is_letter: bool,
    pub label: Option<Label>,
}

impl Package {
    /// `boughtPackage`
    pub fn new(bought: Bought<'_>, records: &[Value]) -> Result<Self, Fault> {
        let mut members: Vec<Member> = Vec::with_capacity(records.len());
        for record in records {
            let of = |name: &str| record[name].as_str().map(str::to_owned).ok_or_else(unread);
            let lines = record["lines"].as_array().ok_or_else(unread)?;
            let member = Member {
                record: of("channelFulfillmentRecordId")?,
                order: of("externalOrderReference")?,
                connection: of("connectionId")?,
                provider: of("providerKey")?,
                cents: cents(record),
                lines: lines
                    .iter()
                    .map(|line| {
                        Some(Line {
                            id: line["saleKey"]["orderLineIdentity"].as_str()?.to_owned(),
                            quantity: safe(&line["quantity"])?,
                            packed: 0,
                        })
                    })
                    .collect::<Option<_>>()
                    .ok_or_else(unread)?,
                history: Vec::new(),
            };
            if members.iter().any(|other| other.record == member.record) {
                return Err(TWICE.into());
            }
            let first = members.first().unwrap_or(&member);
            if (&member.connection, &member.provider) != (&first.connection, &first.provider) {
                return Err(TWO_CHANNELS.into());
            }
            members.push(member);
        }
        let is_named = |label: &Label| !js::trim(&label.reference).is_empty();
        if !bought.label.as_ref().is_none_or(is_named) {
            return Err(BAD_LABEL.into());
        }
        Ok(Self {
            id: bought.id.to_owned(),
            batch: bought.batch.to_owned(),
            purchase: bought.purchase.to_owned(),
            seller: bought.seller.to_owned(),
            is_letter: bought.is_letter,
            members,
            label: bought.label,
            is_packed: false,
            is_dispatched: false,
        })
    }

    /// `applyPackageEventToDomain`
    pub fn apply(&mut self, kind: &str, data: &Value) -> Result<(), Fault> {
        let write_back = |told: &Value| {
            let of = |from: &Value, name: &str| from[name].as_str().map(str::to_owned);
            let read = || {
                Some(WriteBack {
                    kind: of(told, "kind")?,
                    label: of(data, "labelReference")?,
                    attempt: of(told, "attemptKey")?,
                    state: of(told, "state").unwrap_or_else(|| "queued".into()),
                })
            };
            read().ok_or_else(unread)
        };
        match kind {
            // Packing done under another label of this order says nothing about this package.
            PACKED if data["batchId"] == self.batch.as_str() => {
                let told = data["members"].as_array().ok_or_else(unread)?;
                let mut members = Vec::with_capacity(told.len());
                for packed in told {
                    let mut member = self.member(&packed["recordId"]).ok_or_else(unread)?.clone();
                    let lines = packed["lines"].as_array().ok_or_else(unread)?;
                    let lines: Option<_> = lines.iter().map(Line::read).collect();
                    member.lines = lines.ok_or_else(unread)?;
                    members.push(member);
                }
                self.is_packed = members
                    .iter()
                    .flat_map(|member| &member.lines)
                    .all(|line| line.packed == line.quantity);
                self.members = members;
            }
            DISPATCHED => {
                self.is_dispatched = true;
                let told = data["members"].as_array().ok_or_else(unread)?;
                for member in &mut self.members {
                    let is_it = |told: &&Value| told["recordId"] == member.record.as_str();
                    if let Some(told) = told.iter().find(is_it) {
                        let mut sent = write_back(told)?;
                        if sent.state == "pending" {
                            sent.state = "queued".into();
                        }
                        member.history.push(sent);
                    }
                }
            }
            RETRY_QUEUED => {
                let queued = write_back(data)?;
                let record = &data["recordId"];
                for member in &mut self.members {
                    if *record == member.record.as_str() {
                        member.history.push(queued.clone());
                    }
                }
            }
            WRITTEN_BACK => {
                let told = write_back(data)?;
                let own = self.label.as_ref().map(|label| &label.reference);
                if own != Some(&told.label) {
                    return Err(NOT_ITS_LABEL.into());
                }
                let record = &data["recordId"];
                let mut members = self.members.iter_mut();
                let member = members.find(|member| *record == member.record.as_str());
                let member = member.ok_or(NOT_ITS_LABEL)?;
                let asked = member.history.iter_mut().find(|asked| {
                    (&asked.kind, &asked.label, &asked.attempt)
                        == (&told.kind, &told.label, &told.attempt)
                });
                if let Some(asked) = asked {
                    asked.state = told.state;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn member(&self, record: &Value) -> Option<&Member> {
        let record = record.as_str()?;
        self.members.iter().find(|member| member.record == record)
    }

    /// What every event of a package says.
    fn event(&self, moment: Moment<'_>) -> Value {
        json!({
            "packageId": self.id,
            "batchId": self.batch,
            "purchaseRecordId": self.purchase,
            "sellerAccountId": self.seller,
            "occurredAt": moment.at,
            "packageVersion": moment.version,
        })
    }

    /// The package with its lines packed, and what is recorded of it: `packagePackedEvent`.
    pub fn pack(&self, how: Packing<'_>, moment: Moment<'_>) -> Result<(Self, Value), Refused> {
        if self.is_dispatched {
            return Err(SENT);
        }
        let mut next = self.clone();
        match how {
            Packing::All => {
                for member in &mut next.members {
                    if member.lines.is_empty() {
                        return Err(EMPTY);
                    }
                    for line in &mut member.lines {
                        if line.quantity < 1 || !(0..=line.quantity).contains(&line.packed) {
                            return Err(LINE_CHANGED);
                        }
                        if line.packed > 0 && line.packed < line.quantity {
                            return Err(LINE_SHORT);
                        }
                        line.packed = line.quantity;
                    }
                }
            }
            Packing::Counted(counts) => {
                for line in next.members.iter_mut().flat_map(|member| &mut member.lines) {
                    let counted = counts.get(&line.id).map(safe);
                    let packed = counted.unwrap_or(Some(line.packed));
                    let is_one = |packed: &i64| (line.packed..=line.quantity).contains(packed);
                    line.packed = packed.filter(is_one).ok_or(LINE_CHANGED)?;
                }
            }
            Packing::Done => {}
        }
        next.is_packed = next.members.iter().all(Member::is_packed);
        if matches!(how, Packing::Done) && !next.is_packed {
            return Err(INCOMPLETE);
        }
        let mut event = self.event(moment);
        event["mode"] = match how {
            Packing::All => "all",
            _ => "line",
        }
        .into();
        event["members"] = next
            .members
            .iter()
            .map(|member| {
                json!({
                    "recordId": member.record,
                    "externalOrderReference": member.order,
                    "lines": member.lines.iter().map(Line::told).collect::<Vec<_>>(),
                })
            })
            .collect();
        Ok((next, event))
    }

    /// What is recorded when a package that was not sent off yet leaves, with what each of its orders'
    /// channels is to be told: `packageDispatchedEvent`.
    pub fn dispatch(&self, attempt: &str, moment: Moment<'_>) -> Result<Value, Refused> {
        let label = self.label.as_ref().ok_or(UNLABELED)?;
        if label.is_test {
            return Err(TEST);
        }
        if !self.is_packed {
            return Err(UNPACKED);
        }
        if !self.is_letter && !label.is_tracked() {
            return Err(UNTRACKED);
        }
        let kind = if self.is_letter {
            "shipped-no-tracking"
        } else {
            "tracking"
        };
        let members = self.members.iter().map(|member| {
            let kept = if self.is_letter {
                untold(member)
            } else {
                untrackable(member, label)
            };
            let mut told = json!({
                "recordId": member.record,
                "externalOrderReference": member.order,
                "connectionId": member.connection,
                "providerKey": member.provider,
                "kind": kind,
                "attemptKey": format!("{attempt}:{}", member.record),
                "state": if kept.is_some() { "not-sent" } else { "pending" },
            });
            if let Some(reason) = kept {
                told["reason"] = reason.into();
            }
            told["lines"] = member
                .lines
                .iter()
                .map(|line| json!({ "lineId": line.id, "packedQuantity": line.packed }))
                .collect();
            told
        });
        let members: Vec<Value> = members.collect();
        let mut event = self.event(moment);
        event["labelReference"] = label.reference.as_str().into();
        event["trackingIdentifier"] = label.tracking.as_deref().into();
        event["publicTrackingUrl"] = label.tracking_url.as_deref().into();
        event["carrierName"] = label.carrier.as_deref().into();
        event["providerMode"] = "production".into();
        event["members"] = members.into();
        Ok(event)
    }

    /// What is recorded and what is told when the channel is to be asked once more, or none where this
    /// attempt did so before: `packageWriteBackRetryQueuedEvent`.
    pub fn retry(
        &self,
        record: &str,
        attempt: &str,
        moment: Moment<'_>,
    ) -> Result<Option<(Value, Value)>, Refused> {
        let mut members = self.members.iter();
        let member = members
            .find(|member| member.record == record)
            .filter(|_| self.is_dispatched)
            .ok_or(NO_RETRY)?;
        let label = self.label.as_ref().ok_or(NO_RETRY)?;
        let history = &member.history;
        if history.iter().any(|asked| asked.attempt == attempt) {
            return Ok(None);
        }
        let mut last = history.iter().rev();
        let last = last.find(|asked| asked.label == label.reference);
        let rejected = last
            .filter(|asked| asked.state == "rejected")
            .ok_or(NOT_REJECTED)?;
        let is_tracking = rejected.kind == "tracking";
        if is_tracking && (!label.is_tracked() || untrackable(member, label).is_some()) {
            return Err(RETRY_UNTRACKED);
        }
        if !member.has_connector() {
            return Err(RETRY_FAILED);
        }
        let mut told = json!({
            "recordId": member.record,
            "externalOrderReference": member.order,
            "labelReference": label.reference,
            "attemptKey": attempt,
            "kind": rejected.kind,
            "connectionId": member.connection,
            "providerKey": member.provider,
            "publicTrackingUrl": label.tracking_url,
        });
        if is_tracking {
            told["trackingIdentifier"] = label.tracking.as_deref().into();
            told["carrierName"] = label.carrier.as_deref().into();
        }
        let (mut event, mut intent) = (self.event(moment), told.clone());
        if let (Some(event), Value::Object(told)) = (event.as_object_mut(), told) {
            event.extend(told);
        }
        intent["packageId"] = self.id.as_str().into();
        intent["state"] = "pending".into();
        Ok(Some((event, intent)))
    }

    /// What is recorded of an order when its first package leaves: `recordDispatchedEvent`.
    pub fn left(&self, record: &str, at: &str) -> Value {
        let label = self.label.as_ref();
        json!({
            "channelFulfillmentRecordId": record,
            "sellerAccountId": self.seller,
            "packageId": self.id,
            "labelReference": label.map(|label| &label.reference),
            "trackingIdentifier": label.and_then(|label| label.tracking.as_ref()),
            "dispatchedAt": at,
        })
    }
}

/// Why a channel is not told that a letter was sent.
fn untold(member: &Member) -> Option<&'static str> {
    if member.provider != "tcgplayer" {
        return Some("connector-capability-unavailable");
    }
    match member.cents {
        None => Some("order-value-unavailable"),
        Some(cents) if cents >= LETTER_LIMIT => Some("letter-value-limit"),
        Some(_) => None,
    }
}

/// Why a channel is not given a tracking number.
fn untrackable(member: &Member, label: &Label) -> Option<&'static str> {
    if member.connection.is_empty() || !member.has_connector() {
        return Some("connector-capability-unavailable");
    }
    match label.carrier.as_deref().unwrap_or_default() {
        "" => Some("carrier-unavailable"),
        carrier if !CARRIERS.contains(&carrier) => Some("carrier-not-supported"),
        _ => None,
    }
}

/// `lineValueCents`: what the lines of an order cost, where that can be told.
fn cents(record: &Value) -> Option<f64> {
    let is_safe = |number: &f64| number.fract() == 0.0 && *number <= MAX_SAFE_INTEGER;
    let is_number = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let lines = record["lines"]
        .as_array()
        .filter(|lines| !lines.is_empty())?;
    if record["currencyCode"] != "USD" {
        return None;
    }
    let mut total = 0.0;
    for line in lines {
        let price = line["unitPriceAmount"].as_str()?;
        let (whole, part) = price.split_once('.').unwrap_or((price, "0"));
        if !is_number(whole) || !is_number(part) || part.len() > 2 {
            return None;
        }
        let part = format!("{part:0<2}").parse::<f64>().ok()?;
        let price = Some(whole.parse::<f64>().ok()? * 100.0 + part).filter(is_safe)?;
        let quantity = safe(&line["quantity"]).filter(|quantity| *quantity >= 0)?;
        total = Some(total + price * quantity as f64).filter(is_safe)?;
    }
    Some(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: Moment<'static> = Moment {
        at: "2026-12-29T10:00:00.000Z",
        version: 1,
    };

    fn record(order: &str, provider: &str, price: &str) -> Value {
        json!({
            "channelFulfillmentRecordId": format!("cfr_{order}"),
            "externalOrderReference": order,
            "connectionId": "con_1",
            "providerKey": provider,
            "currencyCode": "USD",
            "lines": [{
                "quantity": 2,
                "unitPriceAmount": price,
                "saleKey": { "orderLineIdentity": format!("{order}/0") },
            }],
        })
    }

    fn package(is_letter: bool, records: &[Value]) -> Result<Package, Fault> {
        let bought = Bought {
            id: "cfr_A",
            batch: "cpb_1",
            purchase: "cfr_A",
            seller: "acc_1",
            is_letter,
            label: Some(Label {
                is_test: false,
                reference: "label_1".into(),
                tracking: Some("9400".into()).filter(|_| !is_letter),
                tracking_url: None,
                carrier: Some("USPS".into()),
            }),
        };
        Package::new(bought, records)
    }

    fn sent(is_letter: bool, record: Value) -> Value {
        let (packed, _) = package(is_letter, &[record])
            .unwrap()
            .pack(Packing::All, AT)
            .unwrap();
        packed.dispatch("attempt", AT).unwrap()["members"][0].clone()
    }

    #[test]
    fn a_package_leaves_only_when_all_of_it_is_in() {
        let new = package(false, &[record("A", "tcgplayer", "1")]).unwrap();
        assert_eq!(new.dispatch("attempt", AT), Err(UNPACKED));
        assert_eq!(new.pack(Packing::Done, AT), Err(INCOMPLETE));
        let counts = |count: i64| Map::from_iter([("A/0".to_owned(), json!(count))]);
        let (part, event) = new.pack(Packing::Counted(&counts(1)), AT).unwrap();
        assert!(!part.is_packed);
        assert_eq!(event["mode"], "line");
        assert_eq!(event["members"][0]["lines"][0]["packedQuantity"], 1);
        assert_eq!(part.pack(Packing::All, AT), Err(LINE_SHORT));
        for count in [0, 3] {
            let counts = counts(count);
            let packed = part.pack(Packing::Counted(&counts), AT);
            assert_eq!(packed, Err(LINE_CHANGED), "{count}");
        }
        let (whole, event) = part.pack(Packing::Counted(&counts(2)), AT).unwrap();
        assert!(whole.is_packed);
        // What is stored of it is what is read of it.
        let mut read = new.clone();
        read.apply(PACKED, &event).unwrap();
        assert_eq!(read, whole);
        let event = whole.dispatch("attempt", AT).unwrap();
        read.apply(DISPATCHED, &event).unwrap();
        assert_eq!(read.pack(Packing::All, AT), Err(SENT));
    }

    #[test]
    fn what_another_label_packed_is_not_in_this_package() {
        let mut package = package(false, &[record("A", "tcgplayer", "1")]).unwrap();
        let before = package.clone();
        let other = json!({ "batchId": "cpb_2", "members": [] });
        package.apply(PACKED, &other).unwrap();
        assert_eq!(package, before);
    }

    #[test]
    fn a_channel_is_told_what_it_takes() {
        for (is_letter, provider, price, reason) in [
            (false, "tcgplayer", "900", None),
            (false, "ebay", "1", None),
            (
                false,
                "other",
                "1",
                Some("connector-capability-unavailable"),
            ),
            (true, "tcgplayer", "24.99", None),
            (true, "tcgplayer", "25", Some("letter-value-limit")),
            (true, "tcgplayer", "1.999", Some("order-value-unavailable")),
            (true, "ebay", "1", Some("connector-capability-unavailable")),
        ] {
            let told = sent(is_letter, record("A", provider, price));
            assert_eq!(told.get("reason"), reason.map(Value::from).as_ref());
            let state = if reason.is_some() {
                "not-sent"
            } else {
                "pending"
            };
            assert_eq!(told["state"], state);
            assert_eq!(told["attemptKey"], "attempt:cfr_A");
        }
    }

    #[test]
    fn only_what_a_channel_refused_is_told_again() {
        let (mut package, _) = package(false, &[record("A", "tcgplayer", "1")])
            .unwrap()
            .pack(Packing::All, AT)
            .unwrap();
        assert_eq!(package.retry("cfr_A", "again", AT), Err(NO_RETRY));
        let event = package.dispatch("attempt", AT).unwrap();
        package.apply(DISPATCHED, &event).unwrap();
        assert_eq!(package.retry("cfr_A", "again", AT), Err(NOT_REJECTED));
        assert_eq!(package.retry("cfr_B", "again", AT), Err(NO_RETRY));
        let mut refused = json!({
            "recordId": "cfr_A",
            "labelReference": "label_1",
            "attemptKey": "attempt:cfr_A",
            "kind": "tracking",
            "state": "rejected",
        });
        package.apply(WRITTEN_BACK, &refused).unwrap();
        let (event, intent) = package.retry("cfr_A", "again", AT).unwrap().unwrap();
        assert_eq!(event["trackingIdentifier"], "9400");
        assert_eq!(intent["state"], "pending");
        package.apply(RETRY_QUEUED, &event).unwrap();
        assert_eq!(package.retry("cfr_A", "again", AT), Ok(None));
        assert_eq!(package.retry("cfr_A", "more", AT), Err(NOT_REJECTED));
        refused["labelReference"] = "label_2".into();
        let foreign = package.apply(WRITTEN_BACK, &refused);
        assert!(matches!(foreign, Err(Fault::Refused(NOT_ITS_LABEL))));
    }

    #[test]
    fn a_package_has_orders_of_one_channel_each_once() {
        let (tcgplayer, ebay) = (record("A", "tcgplayer", "1"), record("B", "ebay", "1"));
        for (records, why) in [
            ([tcgplayer.clone(), tcgplayer.clone()], TWICE),
            ([tcgplayer, ebay], TWO_CHANNELS),
        ] {
            let Err(Fault::Refused(refused)) = package(false, &records) else {
                panic!("{}", why.1);
            };
            assert_eq!(refused, why);
        }
    }

    #[test]
    fn what_an_order_costs_is_told_in_cents_or_not_at_all() {
        for (price, total) in [
            ("1", Some(200.0)),
            ("0.5", Some(100.0)),
            ("0.05", Some(10.0)),
            ("1.", None),
            (".5", None),
            ("1.005", None),
            ("-1", None),
            ("", None),
            ("1e2", None),
            ("90071992547409.92", None),
        ] {
            assert_eq!(cents(&record("A", "tcgplayer", price)), total, "{price}");
        }
        let mut other = record("A", "tcgplayer", "1");
        other["currencyCode"] = "CAD".into();
        assert_eq!(cents(&other), None);
    }
}
