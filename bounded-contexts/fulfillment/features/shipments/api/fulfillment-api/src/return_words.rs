//! What a seller is told of an order's return labels: the text tables of `return-label.ts`, and those of its
//! routes in `postage-route.ts`.

use crate::label_words::{Reason, reason};

// Why none can be bought now, each by the name its seller's page knows it by.
pub static NOT_SHIPPED: Reason = reason(
    "not-shipped",
    "Order {order} hasn't been marked shipped here, so there is nothing to return yet.",
    "Mark it shipped first.",
);
pub static PACKAGE: Reason = reason(
    "package",
    "We don't know the size and weight of order {order}'s package.",
    "Buy its return label outside Chase Sets.",
);
pub static SHIP_FROM: Reason = reason(
    "ship-from",
    "We don't have one complete address for returns of order {order}.",
    "Check the address of the storage location it shipped from.",
);
pub static EXISTS: Reason = reason(
    "exists",
    "Order {order} already has a return label.",
    "Use that label. To buy another, void it first.",
);
pub static BUSY: Reason = reason(
    "busy",
    "A return label for order {order} was started and isn't finished.",
    "Check it below, or try again in a minute.",
);
pub static VOIDING: Reason = reason(
    "voiding",
    "We have not heard back about voiding order {order}'s return label.",
    "Wait for the carrier's answer before you buy another.",
);

/// The wallet pays for less than it costs, as a review says it.
pub static SHORT: Reason = reason(
    "funding-insufficient",
    "Your wallet does not cover this label.",
    "Add funds, then review it again.",
);

// Why one that was confirmed was not bought, each by what its purchase was closed for.
pub static RATE_CHANGED: Reason = reason(
    "rate-changed",
    "The price went up after you reviewed it, so the return label was not bought.",
    "Review the price again to buy it.",
);
pub static UNCOVERED: Reason = reason(
    "funding-insufficient",
    "Your wallet did not cover the return label, so it was not bought.",
    "Add funds, then review it again.",
);
pub static UNFUNDED: Reason = reason(
    "funding-unavailable",
    "Your wallet could not be reached, so the return label was not bought.",
    "Try again in a moment.",
);
pub static NO_SERVICE: Reason = reason(
    "service-unavailable",
    "USPS does not offer this service from that address.",
    "Check the buyer's address.",
);
pub static CONFLICT: Reason = reason(
    "active-target-conflict",
    "Another return label was already being bought for order {order}, so this one was not bought.",
    "Check the order's return labels below.",
);
pub static NOT_LIVE: Reason = reason(
    "test-only",
    "Buying real postage here is not turned on yet.",
    "Buy this label outside Chase Sets for now.",
);
pub static EXPIRED: Reason = reason(
    "review-expired",
    "The return label was not bought, and you were not charged. Its price was more than 15 minutes old.",
    "Review the price again to buy it.",
);
/// Closed for anything else.
static NOT_PURCHASED: Reason = reason(
    "",
    "The return label was not bought, and you were not charged.",
    "Review the price again to buy it.",
);

/// `notBoughtText`
pub fn not_bought(why: Option<&str>) -> &'static Reason {
    let reasons = [
        &RATE_CHANGED,
        &UNCOVERED,
        &UNFUNDED,
        &NO_SERVICE,
        &CONFLICT,
        &NOT_LIVE,
        &EXPIRED,
    ];
    let mut reasons = reasons.into_iter();
    let known = reasons.find(|reason| Some(reason.name) == why);
    known.unwrap_or(&NOT_PURCHASED)
}

pub const NOTE_BUYING: &str = "This label is being bought.";
pub const NOTE_CHECKING: &str =
    "We don't know yet whether this label was bought. Checking never buys a second label.";
pub const NOTE_VOIDING: &str =
    "We have not heard back about voiding this label. Do not use it. We will keep asking.";
pub const NOTE_REFUSED: &str = "USPS did not refund this label, so its postage stays paid.";
pub const NOTE_REFUNDING: &str =
    "This label was voided. Its postage goes back to your wallet once USPS approves the refund.";
pub const NOTE_REFUNDED: &str = "This label was voided and its postage is back in your wallet.";
pub const NOTE_VOIDED: &str = "This test label was voided. Nothing was charged.";

/// What a seller should know before they confirm one.
pub const NOTES: [&str; 4] = [
    "You pay for this label from your wallet. If the buyer should pay for it, settle that with them on {channel}.",
    "Its tracking number is shown here and is not sent to {channel}.",
    "Send the label to the buyer yourself. We don't send it to them.",
    "It has no insurance.",
];

pub const MISSING: &str = "We couldn't find that order.";
pub const CHECK_NUMBER: &str = "Check the order number, then try again.";
pub const CHANGED: &str =
    "The price or an address changed after you reviewed it. Nothing was bought.";
pub const REVIEW_AGAIN: &str = "Review the price again to buy it.";
pub const INVALID: &str = "That address is missing something, or has a part that can't be printed on a label. Nothing was bought.";
pub const CHECK_PARTS: &str = "Check the name, street, city, two-letter state and ZIP code.";
pub const NOT_VOIDABLE: &str = "This return label can't be voided.";
pub const CHECK_STATE: &str = "Check how it stands below.";
pub const BLOCKED: &str =
    "A return label can't be bought for this order right now. Nothing was bought.";
pub const CHECK_LABELS: &str = "Check the order's return labels below.";

/// Each text here by the name `return-label.ts` has for it.
#[cfg(test)]
pub fn all() -> Vec<(&'static str, &'static str)> {
    let mut all = Vec::new();
    for (message, action, reason) in [
        ("notShipped", "notShippedAction", &NOT_SHIPPED),
        ("package", "packageAction", &PACKAGE),
        ("shipFrom", "shipFromAction", &SHIP_FROM),
        ("exists", "existsAction", &EXISTS),
        ("busy", "busyAction", &BUSY),
        ("voiding", "voidingAction", &VOIDING),
        ("fundingShort", "addFunds", &SHORT),
        ("rateChanged", "reviewAgain", &RATE_CHANGED),
        ("fundingInsufficient", "addFunds", &UNCOVERED),
        ("fundingFailed", "tryAgain", &UNFUNDED),
        ("serviceUnavailable", "checkAddress", &NO_SERVICE),
        ("conflict", "conflictAction", &CONFLICT),
        ("testOnly", "testOnlyAction", &NOT_LIVE),
        ("expired", "reviewAgain", &EXPIRED),
        ("notPurchased", "reviewAgain", &NOT_PURCHASED),
    ] {
        all.extend([(message, reason.message), (action, reason.action)]);
    }
    let notes = ["notePays", "noteTracking", "noteSend", "noteInsurance"];
    all.extend(notes.into_iter().zip(NOTES));
    all.extend([
        ("noteBuying", NOTE_BUYING),
        ("noteChecking", NOTE_CHECKING),
        ("noteVoiding", NOTE_VOIDING),
        ("noteRefused", NOTE_REFUSED),
        ("noteRefunding", NOTE_REFUNDING),
        ("noteRefunded", NOTE_REFUNDED),
        ("noteVoided", NOTE_VOIDED),
        ("missing", MISSING),
        ("missingAction", CHECK_NUMBER),
        ("changed", CHANGED),
        ("reviewAgain", REVIEW_AGAIN),
        ("addressInvalid", INVALID),
        ("addressInvalidAction", CHECK_PARTS),
        ("notVoidable", NOT_VOIDABLE),
        ("notVoidableAction", CHECK_STATE),
        ("blocked", BLOCKED),
        ("blockedAction", CHECK_LABELS),
    ]);
    all
}
