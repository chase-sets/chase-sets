//! Why the job leaves something as it is, or cannot record what it learned.

/// For an operator in the incumbent's words, and for the log in a few letters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reason {
    pub words: &'static str,
    pub code: &'static str,
}

pub(crate) const fn reason(code: &'static str, words: &'static str) -> Reason {
    Reason { words, code }
}

// What `evolvePayment` and `decidePayment` refuse.
pub(crate) const NOT_CREATED: Reason =
    reason("payment-not-created", "Payment must be created first.");
pub(crate) const INCOMPLETE: Reason = reason(
    "payment-incomplete",
    "Payment creation is still in progress.",
);
pub(crate) const SECOND_ROOT: Reason = reason(
    "payment-history",
    "Payment creation history has a duplicate root.",
);
pub(crate) const ODD_ATTACHMENT: Reason =
    reason("payment-history", "Unexpected Payment attachment.");
pub(crate) const ODD_REJECTION: Reason = reason("payment-history", "Unexpected Payment rejection.");
pub(crate) const NOT_PENDING: Reason =
    reason("creation-not-pending", "Payment creation is not pending.");
pub(crate) const NOT_ATTACHED: Reason = reason(
    "payment-not-attached",
    "Payment provider session must be attached first.",
);
pub(crate) const CAPTURED_WHEN_CANCELLED: Reason = reason(
    "captured-after-cancel",
    "Cancelled payments cannot be captured.",
);
// What `assertCapturableAfterFailure` and `holdOrdersAgain` refuse.
pub(crate) const ALREADY_CAPTURED: Reason =
    reason("already-captured", "This payment was already captured.");
pub(crate) const NEVER_ACCEPTED: Reason = reason(
    "never-accepted",
    "The processor never accepted this payment.",
);
pub(crate) const CREDIT_RETURNED: Reason = reason(
    "credit-returned",
    "This payment was captured after it failed and its account balance was returned to the buyer.",
);
#[cfg(feature = "native-postgres")]
pub(crate) const PAID_OTHERWISE: Reason = reason(
    "paid-otherwise",
    "This payment was captured after it failed and its orders have another payment.",
);
pub(crate) const CAPTURED_WHEN_REFUNDED: Reason = reason(
    "captured-after-refund",
    "Refunded payments cannot be captured.",
);
pub(crate) const CAPTURED_WHEN_DISPUTED: Reason = reason(
    "captured-after-dispute",
    "Disputed payments cannot be captured.",
);
pub(crate) const FAILED_WHEN_CAPTURED: Reason =
    reason("failed-after-capture", "Captured payments cannot fail.");
pub(crate) const FAILED_WHEN_CANCELLED: Reason =
    reason("failed-after-cancel", "Cancelled payments cannot fail.");
pub(crate) const CANCELLED_WHEN_CAPTURED: Reason = reason(
    "cancelled-after-capture",
    "Captured payments cannot be cancelled.",
);
/// `applyProviderPaymentResult` on a failure that has no words of its own.
pub(crate) const UNREADABLE: Reason =
    reason("record-refused", "Payment reconciliation command failed.");

// What `providerResultMismatch` and then `amountMismatch` find.
pub(crate) const OTHER_PROCESSOR: Reason = reason(
    "processor-mismatch",
    "Provider returned a different processor name for the payment.",
);
pub(crate) const OTHER_REFERENCE: Reason = reason(
    "reference-mismatch",
    "Provider returned a different payment reference for the payment.",
);
pub(crate) const OTHER_PAYMENT: Reason = reason(
    "payment-mismatch",
    "Provider metadata points at a different Payments payment id.",
);
pub(crate) const CAPTURE_RETURNED: Reason = reason(
    "capture-returned",
    "Provider returned some or all of the captured money before the capture was recorded.",
);
pub(crate) const OTHER_CAPTURE: Reason = reason(
    "capture-mismatch",
    "Provider reports a different captured amount or currency for the payment.",
);
pub(crate) const OTHER_CANCELLATION: Reason = reason(
    "cancellation-mismatch",
    "Provider reports a different amount or currency for the cancelled payment.",
);

pub(crate) const STILL_PENDING: Reason = reason(
    "still-pending",
    "Provider payment is still pending after the reconciliation stale threshold.",
);

/// What `reconcileProviderOperation` says of every refund and detachment that a webhook
/// asked for and that is not over.
pub(crate) const EFFECT: &str = "Webhook provider operation is still pending and will be retried.";
pub(crate) const OTHER_REFUND: Reason = reason("refund-mismatch", EFFECT);
pub(crate) const NO_REFUND: Reason = reason("refund-not-requested", EFFECT);
pub(crate) const REFUND_ISSUED: Reason = reason("refund-issued", EFFECT);
