//! What a seller is told in a review of labels: why an order gets none, why another one cannot be bought, and
//! what buying one more means. The text tables, `words` and `anotherNotes` of `postage.ts`.

use crate::label_words::{Reason, reason};
use serde_json::{Value, json};

pub static LABELED: Reason = reason(
    "labeled",
    "Order {order} already has a label.",
    "Find its label in Shipments.",
);
pub static BUSY: Reason = reason(
    "busy",
    "A label for order {order} is already being bought.",
    "Wait for that purchase to finish, then review again.",
);
pub static PACKAGE: Reason = reason(
    "package",
    "Order {order} does not have a complete package plan.",
    "Review the order's shipping details.",
);
pub static SHIP_FROM: Reason = reason(
    "ship-from",
    "Order {order} has no single ship-from address.",
    "Check the ship-from address of its storage locations in Inventory.",
);
pub static INSURANCE: Reason = reason(
    "insurance",
    "Order {order} needs insurance but has no insured value.",
    "Review the order's shipping details.",
);
pub static RATE: Reason = reason(
    "rate",
    "We couldn't get a USPS rate for order {order}.",
    "Check the address and package size, then review again.",
);
pub static ADDRESS: Reason = reason(
    "address",
    "We couldn't get the address for order {order} from {channel}.",
    "Review again in a moment.",
);
pub static ADDRESS_CHANGED: Reason = reason(
    "address-changed",
    "The address for order {order} changed on {channel} after it was corrected here.",
    "Open the order's address and choose which one to ship to.",
);
pub static ADDRESS_EXPIRED: Reason = reason(
    "address-expired",
    "The corrected address for order {order} has been deleted. We keep a buyer's address for 90 days.",
    "Open the order's address and enter it again, or ship to the address from {channel}.",
);
pub static ON_HOLD: Reason = reason(
    "on-hold",
    "Order {order} is no longer ready to ship on {channel}.",
    "Check the order on {channel}.",
);
pub static CHANNEL_LABEL: Reason = reason(
    "channel-label",
    "Order {order} needs a label from {channel}.",
    "Buy its label on {channel}.",
);
/// In place of what to do about an address, for an order that has a label: it cannot be chosen before that.
const VOID_FOR_ADDRESS: &str =
    "To choose its address, void the label it has first, then buy a new one.";

/// Why another label is not offered. Each is named as the digest of its review names it.
pub static NO_LABEL: Reason = reason(
    "none",
    "Order {order} has no label yet.",
    "Buy its first label from your orders ready to ship.",
);
pub static UNFINISHED: Reason = reason(
    "busy",
    "A label for order {order} was started and isn't finished.",
    "Open that purchase and finish it, or try again in a few minutes.",
);
pub static VOIDING: Reason = reason(
    "voiding",
    "We have not heard back about voiding a label for order {order}.",
    "Wait for the carrier's answer, then try again.",
);
pub static SHARED: Reason = reason(
    "shared",
    "Order {order} shares its package and label with other orders.",
    "To change its label, void the label and buy a new one for its orders.",
);
pub static SEVERAL: Reason = reason(
    "several",
    "Order {order} has more than one label, so a new one can't replace just one of them.",
    "Void the label you don't need, or buy this one as a label for another box.",
);
/// For an order that is offered no second box.
const VOID_ONE: &str = "Void the label you don't need, then try again.";
pub static SHIPPED: Reason = reason(
    "shipped",
    "Order {order} is already marked shipped.",
    "Another label can only be bought before the order is marked shipped.",
);
pub static EBAY_BOX: Reason = reason(
    "ebay-second-box",
    "A second box can't be bought here for an eBay order.",
    "A second tracking number sent to eBay would replace the first. Buy the second box's label on eBay.",
);

/// Why nothing of a review can be bought.
pub static NOT_LIVE: Reason = reason(
    "test-only",
    "Buying real postage here is not turned on yet.",
    "Buy these labels outside Chase Sets for now.",
);
pub static NOTHING: Reason = reason(
    "nothing",
    "None of the selected orders can get a label here.",
    "Select orders that are ready to ship.",
);
/// The rates, or what they are asked with, cannot be read now.
pub const NO_RATES: &str = "We couldn't get USPS rates right now.";
pub const TRY_AGAIN: &str = "Try again in a moment.";

/// A confirmation of a review that is not what it was.
pub const REVIEW_CHANGED: &str = "Rates or orders changed since you reviewed. Nothing was bought.";
pub const REVIEW_AGAIN: &str = "Review the new total, then buy.";
/// Of more orders than one confirmation can hold.
pub const TOO_MANY: &str = "Buy labels for at most 500 orders at a time.";
pub const SELECT_FEWER: &str = "Select fewer orders.";

const SERVICE_UNUSED: &str =
    "We couldn't use the service you chose for order {order}. It ships with the one shown here.";

const NEW_AFTER_SEVERAL: &str =
    "This is a new purchase. Order {order} already has {count} labels, and they stay bought.";
const NEW_REPLACEMENT: &str =
    "This is a new purchase. The label order {order} already has stays bought until you void it.";
const NEW_BOX: &str = "This is a new purchase. The label order {order} already has stays bought.";
const SAME_ADDRESS: &str = "It goes to the order's address. To change that address, void the order's label first, then buy a new one.";
const BOX_CONTENTS: &str = "We don't know which cards go in this box, so its label has no insurance and its packing slip lists no cards.";
const BOX_WEIGHT: &str =
    "The price is for the weight of the whole order. Enter this box's weight to see its own price.";
const LETTER: &str = "This label is for a letter, which has no tracking number. {channel} is told the order shipped when you mark it shipped.";
const TRACKING_REPLACEMENT: &str =
    "{channel} gets only the new label's tracking number, when you mark it shipped.";
const TRACKING_BOX: &str = "We add each box's tracking number to the order on {channel} when you mark that box shipped. If {channel} doesn't show a number, that box says so.";
const MESSAGE_REPLACEMENT: &str = "The buyer gets at most one shipping message.";
const MESSAGE_BOX: &str =
    "The buyer gets at most one shipping message, for the first box you mark shipped.";

/// An order and its channel, as the seller reads them in a sentence.
#[derive(Clone, Copy)]
pub struct Named<'a> {
    pub reference: &'a str,
    pub is_ebay: bool,
}

impl<'a> Named<'a> {
    pub fn of(record: &'a Value) -> Self {
        Self {
            reference: record["externalOrderReference"]
                .as_str()
                .unwrap_or_default(),
            is_ebay: record["providerKey"] == "ebay",
        }
    }

    pub fn says(self, text: &str) -> String {
        let channel = if self.is_ebay { "eBay" } else { "TCGplayer" };
        text.replace("{channel}", channel)
            .replace("{order}", self.reference)
    }

    /// `exclusion`: why it gets no label. `is_open` says that its address can be corrected, where that could
    /// change it.
    pub fn excluded(self, record: &str, why: &Reason, is_open: bool) -> Value {
        let mut told = json!({
            "recordId": record,
            "externalOrderReference": self.reference,
            "code": why.name,
            "reason": self.says(why.message),
            "nextAction": self.says(why.action),
        });
        if is_open {
            told["canCorrectAddress"] = true.into();
        }
        told
    }

    /// `addressHeld`: why it gets no further label while its address is not the one its seller chose.
    pub fn held(self, record: &str, why: &Reason) -> Value {
        let mut told = self.excluded(record, why, false);
        told["nextAction"] = self.says(VOID_FOR_ADDRESS).into();
        told
    }

    /// Why another label is not offered for it.
    pub fn no_other(self, why: &Reason) -> Value {
        // An order that is offered no second box is never told to buy this label as one.
        let action = if *why == SEVERAL && self.is_ebay {
            VOID_ONE
        } else {
            why.action
        };
        json!({
            "code": "another-unavailable",
            "reason": self.says(why.message),
            "nextAction": self.says(action),
        })
    }

    pub fn unused_service(self) -> String {
        self.says(SERVICE_UNUSED)
    }

    /// `anotherNotes`: what buying one more label means, which its seller is told before they confirm it.
    /// `count` is how many the order has.
    pub fn another(self, is_replacement: bool, is_letter: bool, count: usize) -> Vec<String> {
        let new = match is_replacement {
            true => NEW_REPLACEMENT,
            // An order with several labels is told how many, so one more is never mistaken for the last one.
            false if count > 1 => NEW_AFTER_SEVERAL,
            false => NEW_BOX,
        };
        let mut texts = vec![new, SAME_ADDRESS];
        if !is_replacement {
            texts.extend([BOX_CONTENTS, BOX_WEIGHT]);
        }
        texts.push(match (is_letter, is_replacement) {
            (true, _) => LETTER,
            (false, true) => TRACKING_REPLACEMENT,
            (false, false) => TRACKING_BOX,
        });
        if !self.is_ebay && !is_letter {
            texts.push(if is_replacement {
                MESSAGE_REPLACEMENT
            } else {
                MESSAGE_BOX
            });
        }
        let count = count.to_string();
        let texts = texts.into_iter();
        texts
            .map(|text| self.says(&text.replace("{count}", &count)))
            .collect()
    }
}

/// `blocker` of a review, in words that name no order.
pub fn blocker(why: &Reason) -> Value {
    json!({ "code": why.name, "reason": why.message, "nextAction": why.action })
}

/// Each text here by the name `postage.ts` has for it, after `channelFulfillment.postage.`.
#[cfg(test)]
pub fn all() -> Vec<(String, &'static str)> {
    use crate::label_words::camel;

    let mut texts: Vec<(String, &'static str)> = [
        ("anotherAddressAction", VOID_FOR_ADDRESS),
        ("anotherSeveralVoidAction", VOID_ONE),
        ("ratesUnavailable", NO_RATES),
        ("ratesUnavailableAction", TRY_AGAIN),
        ("reviewChanged", REVIEW_CHANGED),
        ("reviewChangedAction", REVIEW_AGAIN),
        ("tooMany", TOO_MANY),
        ("tooManyAction", SELECT_FEWER),
        ("noteServiceUnused", SERVICE_UNUSED),
        ("anotherNewSeveral", NEW_AFTER_SEVERAL),
        ("anotherNewReplacement", NEW_REPLACEMENT),
        ("anotherNewBox", NEW_BOX),
        ("anotherSameAddress", SAME_ADDRESS),
        ("anotherBoxContents", BOX_CONTENTS),
        ("anotherBoxWeight", BOX_WEIGHT),
        ("anotherLetter", LETTER),
        ("anotherTrackingReplacement", TRACKING_REPLACEMENT),
        ("anotherTrackingBox", TRACKING_BOX),
        ("anotherMessageReplacement", MESSAGE_REPLACEMENT),
        ("anotherMessageBox", MESSAGE_BOX),
        ("channelEbay", "eBay"),
        ("channelTcgplayer", "TCGplayer"),
    ]
    .map(|(name, text)| (name.to_owned(), text))
    .into();
    let excluded = [
        &LABELED,
        &BUSY,
        &PACKAGE,
        &SHIP_FROM,
        &INSURANCE,
        &RATE,
        &ADDRESS,
        &ADDRESS_CHANGED,
        &ADDRESS_EXPIRED,
        &ON_HOLD,
        &CHANNEL_LABEL,
        &NOTHING,
    ];
    let excluded = excluded.map(|why| (camel(why.name), why));
    let others = [
        ("None", &NO_LABEL),
        ("Busy", &UNFINISHED),
        ("Voiding", &VOIDING),
        ("Shared", &SHARED),
        ("Several", &SEVERAL),
        ("Shipped", &SHIPPED),
        ("EbayBox", &EBAY_BOX),
    ];
    let others = others.map(|(name, why)| (format!("another{name}"), why));
    let live = [("liveUnavailable".to_owned(), &NOT_LIVE)];
    for (name, why) in excluded.into_iter().chain(others).chain(live) {
        texts.push((name.clone(), why.message));
        texts.push((name + "Action", why.action));
    }
    texts
}

#[cfg(test)]
mod tests {
    use super::*;

    const EBAY: Named<'_> = Named {
        reference: "E-1",
        is_ebay: true,
    };
    const CARDS: Named<'_> = Named {
        reference: "A-1",
        is_ebay: false,
    };

    #[test]
    fn an_order_is_told_why_it_gets_no_label() {
        let told = CARDS.excluded("cfr_1", &ADDRESS_CHANGED, true);
        assert_eq!(
            told["reason"],
            "The address for order A-1 changed on TCGplayer after it was corrected here."
        );
        assert_eq!(told["canCorrectAddress"], true);
        let held = CARDS.held("cfr_1", &ADDRESS_CHANGED);
        assert_eq!(held["reason"], told["reason"]);
        assert_eq!(held["nextAction"], VOID_FOR_ADDRESS);
        assert!(held.get("canCorrectAddress").is_none());
        // Only an order that may have a second box is told of one.
        assert_eq!(EBAY.no_other(&SEVERAL)["nextAction"], VOID_ONE);
        assert_eq!(CARDS.no_other(&SEVERAL)["nextAction"], SEVERAL.action);
    }

    #[test]
    fn another_label_is_told_by_what_it_is_for() {
        let count = |named: Named<'_>, is_replacement, is_letter| {
            named.another(is_replacement, is_letter, 1).len()
        };
        for (named, is_replacement, is_letter, lines) in [
            (CARDS, true, false, 4),
            (CARDS, true, true, 3),
            (CARDS, false, false, 6),
            (CARDS, false, true, 5),
            // Nobody but TCGplayer's buyers gets a message from here.
            (EBAY, true, false, 3),
            (EBAY, true, true, 3),
        ] {
            assert_eq!(count(named, is_replacement, is_letter), lines);
        }
        let several = CARDS.another(false, false, 2);
        assert_eq!(
            several[0],
            "This is a new purchase. Order A-1 already has 2 labels, and they stay bought."
        );
        assert!(EBAY.another(true, false, 1)[2].starts_with("eBay gets only"));
    }
}
