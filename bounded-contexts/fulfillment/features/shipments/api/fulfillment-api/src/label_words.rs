//! How the labels of channel orders stand, and the words for it: `packageState`, `named`, `notes` and the
//! text tables of `postage.ts`.

use crate::channel_labels::{Purchase, Void};
use chase_sets_fulfillment_postage_operation_runner::operation::{
    APPLIED, FAILED, INVOKING, RESERVED, SUCCEEDED,
};
use serde_json::{Value, json};

/// Why a package has no label, with what its seller is told and what to do about it.
#[derive(Debug, PartialEq)]
pub struct Reason {
    pub name: &'static str,
    pub message: &'static str,
    pub action: &'static str,
}

pub const fn reason(name: &'static str, message: &'static str, action: &'static str) -> Reason {
    Reason {
        name,
        message,
        action,
    }
}

pub static RATE_CHANGED: Reason = reason(
    "rate-changed",
    "The rate for order {order} changed, so its label was not bought.",
    "Review the new total.",
);
pub static UNCOVERED: Reason = reason(
    "funding-insufficient",
    "Your wallet did not cover order {order}.",
    "Review it again when your wallet covers it.",
);
static UNFUNDED: Reason = reason(
    "funding-unavailable",
    "Wallet funding was not available for order {order}, so its label was not bought.",
    "Review again in a moment.",
);
static NO_SERVICE: Reason = reason(
    "service-unavailable",
    "USPS does not offer this service for order {order}.",
    "Review the order's shipping details.",
);
static ELSEWHERE: Reason = reason(
    "elsewhere",
    "Order {order} is being labeled somewhere else.",
    "Check Shipments before buying again.",
);
static NOT_PURCHASED: Reason = reason(
    "not-purchased",
    "Order {order}'s label was not bought, and you were not charged.",
    "Review again to buy it.",
);
pub static UNAVAILABLE: Reason = reason(
    "unavailable",
    "Order {order} is no longer ready to ship, so its label was not bought.",
    "Refresh the ready orders.",
);
static CHANGED: Reason = reason(
    "changed",
    "Order {order} changed after you reviewed it, so its label was not bought.",
    "Review again to buy it.",
);
static TEST_ONLY: Reason = reason(
    "test-only",
    "Order {order} was not bought because real labels are not turned on here.",
    "Nothing was charged.",
);
static UNINSURED: Reason = reason(
    "uninsured",
    "Order {order}'s label came without the insurance you reviewed, so we gave it back. You were not charged.",
    "Review again to buy a new label.",
);
static VOIDED: Reason = reason(
    "voided",
    "Order {order}'s label was voided.",
    "Choose the order again to buy a new label.",
);
pub static EXPIRED: Reason = reason(
    "expired",
    "Order {order}'s label was not bought, and you were not charged. Its price was more than 15 minutes old.",
    "Review the price again to buy it.",
);
static DROPPED: Reason = reason(
    "dropped",
    "This purchase was dropped, so order {order}'s label was not bought. You were not charged.",
    "Review it again if you still need another label.",
);

/// What each reason a purchase was closed for means to its seller. Any other is that it was not bought.
static CLOSED: [(&str, &Reason); 13] = [
    ("rate-changed", &RATE_CHANGED),
    ("funding-insufficient", &UNCOVERED),
    ("funding-unavailable", &UNFUNDED),
    ("service-unavailable", &NO_SERVICE),
    ("active-target-conflict", &ELSEWHERE),
    ("order-unavailable", &UNAVAILABLE),
    ("order-changed", &CHANGED),
    ("test-only", &TEST_ONLY),
    ("label-voided", &VOIDED),
    ("review-expired", &EXPIRED),
    ("seller-dropped", &DROPPED),
    ("label-uninsured", &UNINSURED),
    ("provider-not-purchased", &NOT_PURCHASED),
];

/// What a seller can rely on for one package.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Stands {
    Waiting,
    Buying,
    Bought,
    /// Nobody knows whether it was bought.
    Checking,
    NotBought(&'static Reason),
}

impl Stands {
    /// `packageState`. Another label that began to close is not bought already, however long its money
    /// takes to come back.
    pub fn of(purchase: Option<&Purchase>, is_another: bool) -> Self {
        let Some(purchase) = purchase else {
            return Self::Waiting;
        };
        let is_closing = is_another && purchase.is(RESERVED) && purchase.why.is_some();
        match purchase.status.as_str() {
            APPLIED => Self::Bought,
            FAILED => Self::closed(purchase),
            RESERVED if is_closing => Self::closed(purchase),
            RESERVED | SUCCEEDED => Self::Buying,
            INVOKING if purchase.is_claimed => Self::Buying,
            _ => Self::Checking,
        }
    }

    fn closed(purchase: &Purchase) -> Self {
        let why = purchase.why.as_deref();
        let known = CLOSED.iter().find(|(name, _)| Some(*name) == why);
        Self::NotBought(known.map_or(&NOT_PURCHASED, |(_, reason)| *reason))
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Buying => "buying",
            Self::Bought => "bought",
            Self::Checking => "checking",
            Self::NotBought(_) => "not-bought",
        }
    }

    /// Whether its batch may still buy it by itself.
    pub fn is_open(self) -> bool {
        matches!(self, Self::Waiting | Self::Buying)
    }

    /// What is told of a package, and what its seller can do, by how the void of its label stands.
    pub fn words(self, void: Option<Void>, order: &str) -> (Option<String>, Option<String>) {
        let of = |text: &str| Some(text.replace("{order}", order));
        let voided = void.map(void_words);
        match self {
            Self::Checking => (of(CHECKING), of(CHECK)),
            Self::NotBought(why) => (of(voided.unwrap_or(why.message)), of(why.action)),
            _ => (voided.and_then(of), None),
        }
    }
}

const CHECKING: &str =
    "We're confirming whether order {order}'s label was bought. You have not been charged twice.";
const CHECK: &str = "Check the label.";

const ASKING: &str = "We have not heard back about voiding order {order}'s label. Do not use it. We will keep asking.";
const REFUSED: &str = "USPS did not take back order {order}'s label. You can still ship with it.";
const REFUNDING: &str = "Order {order}'s label was voided. Its postage goes back to your wallet once USPS approves the refund.";
const REFUNDED: &str = "Order {order}'s label was voided and its postage is back in your wallet.";
const NOT_REFUNDED: &str = "Order {order}'s label was voided, but USPS did not refund its postage.";
const TEST: &str = "Order {order}'s test label was voided. Nothing was charged.";

fn void_words(void: Void) -> &'static str {
    match void {
        Void::Asking => ASKING,
        Void::Refused => REFUSED,
        Void::Refunding => REFUNDING,
        Void::Refunded => REFUNDED,
        Void::NotRefunded => NOT_REFUNDED,
        Void::Test => TEST,
    }
}

/// How the seller reads a package: its first order, with any others it holds.
pub fn named(orders: &[(String, String)]) -> String {
    let mut references = orders.iter().map(|(_, reference)| reference.as_str());
    let first = references.next().unwrap_or_default();
    let others: Vec<&str> = references.collect();
    if others.is_empty() {
        return first.to_owned();
    }
    let others = others.join(", ");
    WITH_OTHERS
        .replace("{others}", &others)
        .replacen("{order}", first, 1)
}

const WITH_OTHERS: &str = "{order} (with {others})";

/// Why a package is no letter.
const PARCELS: [(&str, &str); 9] = [
    (
        "declared-value-requires-parcel",
        "Order {order} is worth too much for a letter, so it ships tracked.",
    ),
    (
        "value-unverified",
        "Order {order} cannot ship as a letter because its value could not be verified.",
    ),
    (
        "shipping-option-requires-parcel",
        "Order {order} ships as a parcel because the buyer chose faster shipping.",
    ),
    (
        "product-type-requires-parcel",
        "Order {order} ships as a parcel because of what it contains.",
    ),
    (
        "weighed-over-letter-limit",
        "Order {order} weighs too much for a letter, so it ships as a parcel.",
    ),
    (
        "channel-requires-tracking",
        "Order {order} is from eBay, so it ships tracked.",
    ),
    (
        "too-heavy-for-letter",
        "Order {order} ships as a parcel because it is too heavy for a letter.",
    ),
    (
        "too-thick-for-letter",
        "Order {order} ships as a parcel because it is too thick for a letter.",
    ),
    (
        MANY_CARDS,
        "Order {order} ships as a parcel because it has more cards than your letter limit.",
    ),
];
/// `letterCardsReason`
const MANY_CARDS: &str = "too-many-units-for-letter";
const PARCEL: &str = "Order {order} ships as a parcel.";
const CHOSEN: &str = "You chose how order {order} ships.";
const SIGNED: &str = "Order {order} needs a signature on delivery.";

/// What a seller is told of how a package ships.
pub struct Ships<'a> {
    pub order: &'a str,
    pub reasons: Vec<&'a str>,
    pub is_chosen: bool,
    pub is_signed: bool,
}

impl Ships<'_> {
    /// `notes`, each once.
    pub fn notes(&self) -> Vec<String> {
        let parcels = self.reasons.iter().filter_map(|reason| {
            // Any other reason holds however many cards the seller puts in a letter, so only it is said.
            let is_said = *reason != MANY_CARDS || self.reasons.len() == 1;
            let known = PARCELS.iter().find(|(name, _)| name == reason);
            is_said.then_some(known.map_or(PARCEL, |(_, text)| *text))
        });
        let chosen = self.is_chosen.then_some(CHOSEN);
        let mut texts: Vec<&str> = Vec::new();
        for text in chosen
            .into_iter()
            .chain(parcels)
            .chain(self.is_signed.then_some(SIGNED))
        {
            if !texts.contains(&text) {
                texts.push(text);
            }
        }
        let texts = texts.into_iter();
        texts
            .map(|text| text.replace("{order}", self.order))
            .collect()
    }
}

const COVERED: &str = "Your wallet covered {bought} of {total} labels.";
const REVIEW_REST: &str = "Review the rest when your wallet covers them.";
const RATE_MOVED: &str = "The rate changed for 1 package, so it was not bought.";
const RATES_MOVED: &str = "Rates changed for {count} packages, so they were not bought.";
const REVIEW_TOTAL: &str = "Review the new total.";
const ONE_UNKNOWN: &str =
    "1 label purchase could not be confirmed. You have not been charged twice.";
const SOME_UNKNOWN: &str =
    "{count} label purchases could not be confirmed. You have not been charged twice.";
const CHECK_EACH: &str = "Check each one below. Checking never buys a second label.";
const BEGUN: &str = "This label was already being bought, so it was not dropped.";
const LOOK_BELOW: &str =
    "Check below how it stands. If it was bought and you don't need it, void it.";
pub const NOT_VOIDABLE: &str = "This label can no longer be voided.";
pub const GO_BACK: &str = "Go back to the batch to see how the package stands.";
pub const STALE: &str = "One or more selected orders are no longer ready for labels.";

fn notice(code: &str, message: String, action: &str) -> Value {
    json!({ "code": code, "message": message, "nextAction": action })
}

fn counted(count: usize, one: &str, many: &str) -> String {
    match count {
        1 => one.to_owned(),
        _ => many.replace("{count}", &count.to_string()),
    }
}

/// The wallet covered fewer labels than there are. `short` is what the others cost.
pub fn uncovered(bought: usize, total: usize, short: i64) -> Value {
    let message = COVERED
        .replace("{bought}", &bought.to_string())
        .replace("{total}", &total.to_string());
    let mut told = notice(UNCOVERED.name, message, REVIEW_REST);
    told["amountCents"] = short.into();
    told
}

pub fn rates_changed(count: usize) -> Value {
    let message = counted(count, RATE_MOVED, RATES_MOVED);
    notice(RATE_CHANGED.name, message, REVIEW_TOTAL)
}

pub fn unconfirmed(count: usize) -> Value {
    let message = counted(count, ONE_UNKNOWN, SOME_UNKNOWN);
    notice("checking", message, CHECK_EACH)
}

/// A label that was to be dropped, and was being bought already.
pub fn not_dropped() -> Value {
    notice("drop-refused", BEGUN.into(), LOOK_BELOW)
}

/// Each text here by the name `postage.ts` has for it, after `channelFulfillment.postage.`.
#[cfg(test)]
pub fn all() -> Vec<(String, &'static str)> {
    let mut texts: Vec<(String, &'static str)> = [
        ("checking", CHECKING),
        ("checkingAction", CHECK),
        ("voidAsking", ASKING),
        ("voidRefused", REFUSED),
        ("voidRefunding", REFUNDING),
        ("voidRefunded", REFUNDED),
        ("voidNotRefunded", NOT_REFUNDED),
        ("voidTest", TEST),
        ("withOrders", WITH_OTHERS),
        ("noteParcel", PARCEL),
        ("noteChosen", CHOSEN),
        ("noteSignature", SIGNED),
        ("covers", COVERED),
        ("coversAction", REVIEW_REST),
        ("ratesChangedOne", RATE_MOVED),
        ("ratesChangedMany", RATES_MOVED),
        ("ratesChangedAction", REVIEW_TOTAL),
        ("checkingOne", ONE_UNKNOWN),
        ("checkingMany", SOME_UNKNOWN),
        ("checkingNoticeAction", CHECK_EACH),
        ("dropRefused", BEGUN),
        ("dropRefusedAction", LOOK_BELOW),
        ("notVoidable", NOT_VOIDABLE),
        ("notVoidableAction", GO_BACK),
        ("stale", STALE),
        ("sheetUnavailable", crate::label_sheets::UNAVAILABLE.0),
        ("sheetUnavailableAction", crate::label_sheets::UNAVAILABLE.1),
        ("sheetEmpty", crate::label_sheets::EMPTY.0),
        ("sheetEmptyAction", crate::label_sheets::EMPTY.1),
    ]
    .map(|(name, text)| (name.to_owned(), text))
    .into();
    let notes = [
        "Value",
        "ValueUnverified",
        "Faster",
        "Product",
        "Weighed",
        "Tracked",
        "Heavy",
        "Thick",
        "Cards",
    ];
    let notes = notes.into_iter().zip(PARCELS);
    texts.extend(notes.map(|(name, (_, text))| (format!("note{name}"), text)));
    for (_, reason) in CLOSED {
        let name = match reason.name {
            "funding-unavailable" => "fundingFailed".to_owned(),
            name => camel(name),
        };
        texts.push((name.clone(), reason.message));
        texts.push((name + "Action", reason.action));
    }
    texts
}

#[cfg(test)]
pub fn camel(name: &str) -> String {
    let mut words = name.split('-');
    let first = words.next().unwrap_or_default().to_owned();
    words.fold(first, |name, word| {
        name + &word[..1].to_uppercase() + &word[1..]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seller_is_told_why_each_purchase_closed_here() {
        for why in crate::label_purchase::CLOSED {
            assert!(CLOSED.iter().any(|(name, _)| *name == why), "{why}");
        }
    }

    #[test]
    fn a_package_is_told_with_every_order_it_holds() {
        let orders = ["A-1", "A-2", "A-3"].map(|order| (String::new(), order.to_owned()));
        assert_eq!(named(&orders[..1]), "A-1");
        assert_eq!(named(&orders), "A-1 (with A-2, A-3)");
    }

    #[test]
    fn the_notes_say_why_a_package_is_no_letter() {
        let notes = |reasons: &[&'static str], is_chosen, is_signed| {
            Ships {
                order: "A-1",
                reasons: reasons.to_vec(),
                is_chosen,
                is_signed,
            }
            .notes()
        };
        assert!(notes(&[], false, false).is_empty());
        let many = "Order A-1 ships as a parcel because it has more cards than your letter limit.";
        assert_eq!(notes(&[MANY_CARDS], false, false), [many]);
        assert_eq!(
            notes(
                &[MANY_CARDS, "odd", "other", "too-thick-for-letter"],
                true,
                true
            ),
            [
                "You chose how order A-1 ships.",
                "Order A-1 ships as a parcel.",
                "Order A-1 ships as a parcel because it is too thick for a letter.",
                "Order A-1 needs a signature on delivery.",
            ]
        );
    }
}
